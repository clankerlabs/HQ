import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { createRequire } from "node:module";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

// The pod member's broker (images/bin/factory-brokerd): the one process that holds the gateway
// capability. These tests run the real program's server on a real unix socket against a fake broker.
const brokerd = createRequire(import.meta.filename)(
  "../../../../images/bin/factory-brokerd",
) as {
  readCapability(text: string): Record<string, string>;
  brokerFrom(cap: Record<string, string>): {
    repos: string[];
    headers: Record<string, string>;
    routes: Record<string, string>;
  };
  serve(broker: unknown, socket: string): http.Server;
};

interface Seen {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const SECRET = "ab12".repeat(16);
const CAPABILITY = (extra = "") =>
  `FACTORY_BROKER_URL='http://127.0.0.1:__PORT__/broker/git-credential'\n` +
  `FACTORY_BROKER_REPOS='o/a,o/b'\nFACTORY_BROKER_SUBJECT='github:42'\n` +
  `FACTORY_BROKER_SECRET='${SECRET}'\n${extra}`;

/** A fake gateway: records each request, answers `reply(url)`. */
async function fakeBroker(
  reply: (url: string) => { status: number; body: string } | "drop" = () => ({
    status: 200,
    body: "username=x-access-token\npassword=fake-token\n",
  }),
) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers });
    const r = reply(req.url ?? "");
    if (r === "drop") return req.socket.destroy();
    res.writeHead(r.status, { "content-type": "text/plain" });
    res.end(r.body);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  closers.push(
    () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  );
  const port = (server.address() as { port: number }).port;
  return { seen, port };
}

/** The broker of the pod, serving on a socket in a temp dir. */
async function pod(
  opts: { extra?: string; upstream?: Parameters<typeof fakeBroker>[0] } = {},
) {
  const up = await fakeBroker(opts.upstream);
  const dir = tempDir("brokerd-");
  const socket = path.join(dir, "broker.sock");
  const broker = brokerd.brokerFrom(
    brokerd.readCapability(
      CAPABILITY(opts.extra).replace("__PORT__", String(up.port)),
    ),
  );
  const server = brokerd.serve(broker, socket);
  await new Promise<void>((ok) => server.once("listening", ok));
  closers.push(
    () =>
      new Promise<void>((ok) => {
        server.closeAllConnections();
        server.close(() => ok());
      }),
  );
  const ask = (method: string, url: string) =>
    new Promise<{ status: number; body: string }>((ok, fail) => {
      const req = http.request(
        { socketPath: socket, method, path: url },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => ok({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", fail);
      req.end();
    });
  return { ask, seen: up.seen, socket };
}

describe("factory-brokerd: what it sends the gateway", () => {
  it("adds the capability to the git route and relays the broker's answer", async () => {
    const p = await pod();
    const r = await p.ask("POST", "/git-credential?repo=o/a");
    assert.deepEqual(r, {
      status: 200,
      body: "username=x-access-token\npassword=fake-token\n",
    });
    assert.equal(p.seen.length, 1);
    assertParts(p.seen[0], {
      method: "POST",
      url: "/broker/git-credential?repo=o/a",
    });
    assertParts(p.seen[0]!.headers, {
      authorization: `Bearer ${SECRET}`,
      "x-factory-subject": "github:42",
      "x-factory-repos": "o/a,o/b",
    });
  });

  it("sends the expiry proof and the Access token when they are well formed, and neither when they are not", async () => {
    const proof = `1900000000.${"ab12".repeat(16)}`;
    const full = await pod({
      extra: `FACTORY_BROKER_EXPIRY='${proof}'\nFACTORY_BROKER_ACCESS_ID='acc-id.access'\nFACTORY_BROKER_ACCESS_SECRET='acc-secret-0123'\n`,
    });
    await full.ask("POST", "/git-credential?repo=o/a");
    assertParts(full.seen[0]!.headers, {
      "x-factory-expiry": proof,
      "cf-access-client-id": "acc-id.access",
      "cf-access-client-secret": "acc-secret-0123",
    });
    const bad = await pod({
      extra: `FACTORY_BROKER_EXPIRY='1.x"; header = "evil: 1'\nFACTORY_BROKER_ACCESS_ID='only-half'\n`,
    });
    await bad.ask("POST", "/git-credential?repo=o/a");
    assert.ok(!Object.keys(bad.seen[0]!.headers).includes("x-factory-expiry"));
    assert.ok(
      !Object.keys(bad.seen[0]!.headers).includes("cf-access-client-id"),
    );
  });

  it("asks the sibling routes for an agent token and for an Actions token", async () => {
    const p = await pod({
      upstream: (url) => ({
        status: 200,
        body: JSON.stringify({ token: "t", url }),
      }),
    });
    assert.equal(
      (await p.ask("POST", "/agent-token?name=claude-2")).status,
      200,
    );
    assert.equal(
      (await p.ask("POST", "/github-token?repo=o/b&scope=actions")).status,
      200,
    );
    assert.deepEqual(
      p.seen.map((s) => s.url),
      [
        "/broker/agent-token?name=claude-2",
        "/broker/github-token?repo=o/b&scope=actions",
      ],
    );
  });

  it("lists the pod's repositories, which is not a secret, and nothing else about the capability", async () => {
    const p = await pod();
    const r = await p.ask("GET", "/repos");
    assert.deepEqual(r, { status: 200, body: "o/a\no/b\n" });
    assert.ok(!r.body.includes(SECRET), r.body);
    assert.equal(p.seen.length, 0);
  });
});

describe("factory-brokerd: what it refuses before the gateway hears of it", () => {
  it("refuses a repository the pod does not hold, a malformed one, and a scope other than actions", async () => {
    const p = await pod();
    for (const url of [
      "/git-credential?repo=o/zzz",
      "/git-credential?repo=o/a%26x=1",
      "/git-credential?repo=../etc",
      "/git-credential",
      "/github-token?repo=o/a",
      "/github-token?repo=o/a&scope=contents",
      "/agent-token?name=a%20b",
      "/agent-token?name=",
    ]) {
      assertParts(await p.ask("POST", url), { status: 400 });
    }
    assert.equal(p.seen.length, 0);
  });

  it("answers 404 for a route it does not have and 405 for the wrong method", async () => {
    const p = await pod();
    assert.equal((await p.ask("POST", "/secret")).status, 404);
    assert.equal((await p.ask("GET", "/git-credential?repo=o/a")).status, 405);
    assert.equal((await p.ask("POST", "/repos")).status, 405);
    assert.equal(p.seen.length, 0);
  });

  it("never lets a request choose a header: the capability's are the only ones sent", async () => {
    const p = await pod();
    await new Promise<void>((ok, fail) => {
      const req = http.request(
        {
          socketPath: p.socket,
          method: "POST",
          path: "/git-credential?repo=o/a",
          headers: {
            authorization: "Bearer attacker",
            "x-factory-repos": "evil/repo",
          },
        },
        (res) => {
          res.resume();
          res.on("end", ok);
        },
      );
      req.on("error", fail);
      req.end();
    });
    assert.equal(p.seen[0]!.headers.authorization, `Bearer ${SECRET}`);
    assert.equal(p.seen[0]!.headers["x-factory-repos"], "o/a,o/b");
  });
});

describe("factory-brokerd: the gateway's answers", () => {
  it("relays a refusal with its status and body", async () => {
    const p = await pod({
      upstream: () => ({ status: 403, body: "no push access" }),
    });
    assert.deepEqual(await p.ask("POST", "/git-credential?repo=o/a"), {
      status: 403,
      body: "no push access",
    });
  });

  it("answers 504 when the gateway cannot be reached, so a caller can tell offline from refused", async () => {
    const p = await pod({ upstream: () => "drop" });
    assertParts(await p.ask("POST", "/git-credential?repo=o/a"), {
      status: 504,
    });
  });

  it("opens the socket to every user of the pod and nothing else", async () => {
    const p = await pod();
    assert.equal(fs.statSync(p.socket).mode & 0o777, 0o666);
  });
});

describe("factory-brokerd: the capability file", () => {
  it("reads KEY='value' lines and ignores the rest", () => {
    assert.deepEqual(
      brokerd.readCapability(
        "FACTORY_BROKER_URL='https://x/git-credential'\nHOME='/root'\nFACTORY_BROKER_SECRET=bare\n",
      ),
      { FACTORY_BROKER_URL: "https://x/git-credential" },
    );
  });

  it("refuses a capability it could not send safely: no route, a bad list, a bad subject, a secret with a line break", () => {
    const ok = brokerd.readCapability(CAPABILITY().replace("__PORT__", "1"));
    assert.doesNotThrow(() => brokerd.brokerFrom(ok));
    const patches: Record<string, string>[] = [
      { FACTORY_BROKER_URL: "https://x/other" },
      { FACTORY_BROKER_REPOS: "o/a,,o/b" },
      { FACTORY_BROKER_REPOS: "" },
      { FACTORY_BROKER_SUBJECT: "a b" },
      { FACTORY_BROKER_SECRET: "x\ny" },
    ];
    for (const patch of patches) {
      assert.throws(() => brokerd.brokerFrom({ ...ok, ...patch }));
    }
  });
});
