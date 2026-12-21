import { afterEach, describe, expect, it } from "@jest/globals";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// The pod member's broker (images/bin/factory-brokerd): the one process that holds the gateway
// capability. These tests run the real program's server on a real unix socket against a fake broker.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const brokerd = require("../../../../images/bin/factory-brokerd") as {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brokerd-"));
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
    expect(r).toEqual({
      status: 200,
      body: "username=x-access-token\npassword=fake-token\n",
    });
    expect(p.seen).toHaveLength(1);
    expect(p.seen[0]).toMatchObject({
      method: "POST",
      url: "/broker/git-credential?repo=o/a",
    });
    expect(p.seen[0]!.headers).toMatchObject({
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
    expect(full.seen[0]!.headers).toMatchObject({
      "x-factory-expiry": proof,
      "cf-access-client-id": "acc-id.access",
      "cf-access-client-secret": "acc-secret-0123",
    });
    const bad = await pod({
      extra: `FACTORY_BROKER_EXPIRY='1.x"; header = "evil: 1'\nFACTORY_BROKER_ACCESS_ID='only-half'\n`,
    });
    await bad.ask("POST", "/git-credential?repo=o/a");
    expect(Object.keys(bad.seen[0]!.headers)).not.toContain("x-factory-expiry");
    expect(Object.keys(bad.seen[0]!.headers)).not.toContain(
      "cf-access-client-id",
    );
  });

  it("asks the sibling routes for an agent token and for an Actions token", async () => {
    const p = await pod({
      upstream: (url) => ({
        status: 200,
        body: JSON.stringify({ token: "t", url }),
      }),
    });
    expect((await p.ask("POST", "/agent-token?name=claude-2")).status).toBe(
      200,
    );
    expect(
      (await p.ask("POST", "/github-token?repo=o/b&scope=actions")).status,
    ).toBe(200);
    expect(p.seen.map((s) => s.url)).toEqual([
      "/broker/agent-token?name=claude-2",
      "/broker/github-token?repo=o/b&scope=actions",
    ]);
  });

  it("lists the pod's repositories, which is not a secret, and nothing else about the capability", async () => {
    const p = await pod();
    const r = await p.ask("GET", "/repos");
    expect(r).toEqual({ status: 200, body: "o/a\no/b\n" });
    expect(r.body).not.toContain(SECRET);
    expect(p.seen).toHaveLength(0);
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
      expect(await p.ask("POST", url)).toMatchObject({ status: 400 });
    }
    expect(p.seen).toHaveLength(0);
  });

  it("answers 404 for a route it does not have and 405 for the wrong method", async () => {
    const p = await pod();
    expect((await p.ask("POST", "/secret")).status).toBe(404);
    expect((await p.ask("GET", "/git-credential?repo=o/a")).status).toBe(405);
    expect((await p.ask("POST", "/repos")).status).toBe(405);
    expect(p.seen).toHaveLength(0);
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
    expect(p.seen[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(p.seen[0]!.headers["x-factory-repos"]).toBe("o/a,o/b");
  });
});

describe("factory-brokerd: the gateway's answers", () => {
  it("relays a refusal with its status and body", async () => {
    const p = await pod({
      upstream: () => ({ status: 403, body: "no push access" }),
    });
    expect(await p.ask("POST", "/git-credential?repo=o/a")).toEqual({
      status: 403,
      body: "no push access",
    });
  });

  it("answers 504 when the gateway cannot be reached, so a caller can tell offline from refused", async () => {
    const p = await pod({ upstream: () => "drop" });
    expect(await p.ask("POST", "/git-credential?repo=o/a")).toMatchObject({
      status: 504,
    });
  });

  it("opens the socket to every user of the pod and nothing else", async () => {
    const p = await pod();
    expect(fs.statSync(p.socket).mode & 0o777).toBe(0o666);
  });
});

describe("factory-brokerd: the capability file", () => {
  it("reads KEY='value' lines and ignores the rest", () => {
    expect(
      brokerd.readCapability(
        "FACTORY_BROKER_URL='https://x/git-credential'\nHOME='/root'\nFACTORY_BROKER_SECRET=bare\n",
      ),
    ).toEqual({ FACTORY_BROKER_URL: "https://x/git-credential" });
  });

  it("refuses a capability it could not send safely: no route, a bad list, a bad subject, a secret with a line break", () => {
    const ok = brokerd.readCapability(CAPABILITY().replace("__PORT__", "1"));
    expect(() => brokerd.brokerFrom(ok)).not.toThrow();
    const patches: Record<string, string>[] = [
      { FACTORY_BROKER_URL: "https://x/other" },
      { FACTORY_BROKER_REPOS: "o/a,,o/b" },
      { FACTORY_BROKER_REPOS: "" },
      { FACTORY_BROKER_SUBJECT: "a b" },
      { FACTORY_BROKER_SECRET: "x\ny" },
    ];
    for (const patch of patches) {
      expect(() => brokerd.brokerFrom({ ...ok, ...patch })).toThrow();
    }
  });
});
