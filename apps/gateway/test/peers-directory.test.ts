// The directory of gateways (src/peers/directory.ts): a person's own boards in one answer, and what waits on them on each peer, asked
// in one round. Two real gateways (test/peers-kit.ts): alpha holds the board `ops` that beta's platform team may use, beta is
// where alice signs in. A peer that does not answer is a ROW that says why; it never fails the list, and a token goes to the
// origin of the peer it was made for and nowhere else.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import type { RequestListener } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Json } from "@clankerlabs/common/testing";
import {
  call,
  codeOf,
  gatewayPair,
  newIdentity,
  tokenOf,
} from "./peers-kit.ts";
import { verifyRequest } from "../src/peers/token.ts";
import { freePort } from "./helpers.ts";

const TEAM = "beta-org/platform";

/** Alpha's board `ops` with a thread that mentions alice and an ask, posted by octo. */
async function opsBoard(url: string) {
  const octo = await tokenOf(url, "octo");
  assert.equal(
    (await call(url, octo, "POST", "/b", { name: "ops" })).status,
    201,
  );
  const hello = await call(url, octo, "POST", "/b/ops/messages", {
    channel: "dev",
    text: "hello team",
  });
  assert.equal(hello.status, 201, hello.text);
  const ping = await call(url, octo, "POST", "/b/ops/messages", {
    channel: "dev",
    text: "@[alice@beta] can you look at this",
    labels: { ask: "review" },
  });
  assert.equal(ping.status, 201, ping.text);
  return octo;
}

/** The row of one peer in beta's answer. */
const rowOf = (r: { data: Json }, peer = "alpha") =>
  r.data.peers.find((p: { peer: unknown }) => p.peer === peer);

/** A server that records every request it gets and answers as `answer` says (default: nothing, held open). */
async function recorder(answer?: RequestListener) {
  const seen: {
    method: string | undefined;
    url: string | undefined;
    authorization: string | null;
  }[] = [];
  const port = await freePort();
  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization ?? null,
    });
    if (answer) answer(req, res);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  return {
    seen,
    origin: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("the summary of a person's own boards", () => {
  test("is one answer: each board with its newest position, the mentions of the person and the asks", async () => {
    const p = await gatewayPair();
    try {
      const octo = await opsBoard(p.alphaUrl);
      const r = await call(p.alphaUrl, octo, "GET", "/auth/summary");
      assert.equal(r.status, 200, r.text);
      assert.equal(typeof r.data.at, "number");
      const ops = r.data.boards.find((b: { name: string }) => b.name === "ops");
      assert.ok(ops, r.text);
      assert.equal(
        typeof ops.newest,
        "string",
        "the position of the newest event",
      );
      assert.equal(ops.asks, 1, "one ask is waiting");
      assert.equal(ops.mentions, 0, "octo is not mentioned");
      const again = await call(p.alphaUrl, octo, "GET", "/auth/summary");
      assert.equal(
        again.data.at,
        r.data.at,
        "an answer is held a few seconds, so a screen that asks twice is answered once",
      );
    } finally {
      await p.stop();
    }
  });

  test("lists only the boards the person may use, and nothing without a token", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      assert.equal(
        (await call(p.alphaUrl, null, "GET", "/auth/summary")).status,
        401,
      );
      assert.equal(
        (await call(p.alphaUrl, null, "GET", "/auth/gateways")).status,
        401,
      );
      assert.equal(
        (await call(p.alphaUrl, null, "GET", "/auth/summary/peers")).status,
        401,
      );
      // A peer's signed token is not a person's: these routes know the person's token only.
      const peer = await p.token({ sub: "alice", team: TEAM });
      for (const path of [
        "/auth/summary",
        "/auth/gateways",
        "/auth/summary/peers",
      ]) {
        const r = await call(p.alphaUrl, null, "GET", path, undefined, {
          authorization: `Peer ${peer}`,
        });
        assert.equal(r.status, 401, `${path}: ${r.text}`);
      }
      assert.equal(
        (
          await call(
            p.alphaUrl,
            await tokenOf(p.alphaUrl, "octo"),
            "POST",
            "/auth/summary",
            {},
          )
        ).status,
        405,
      );
    } finally {
      await p.stop();
    }
  });
});

describe("the list of gateways", () => {
  test("is this gateway and its peers, with names and origins and nothing of any key", async () => {
    const p = await gatewayPair();
    try {
      const r = await call(
        p.alphaUrl,
        await tokenOf(p.alphaUrl, "octo"),
        "GET",
        "/auth/gateways",
      );
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.id, "alpha");
      assert.deepEqual(
        r.data.gateways.map(
          (g: { id: unknown; home: unknown; origin: unknown }) => [
            g.id,
            g.home,
            g.origin,
          ],
        ),
        [
          ["alpha", true, p.alphaUrl],
          ["beta", false, p.betaUrl],
        ],
      );
      assert.ok(!/ed25519|BEGIN|"x"/.test(r.text), "no key is listed");
    } finally {
      await p.stop();
    }
  });
});

describe("the summary of a peer's boards", () => {
  test("shows the boards of the peer that list the person's team, with their counts", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      const alice = await tokenOf(p.betaUrl, "alice");
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.equal(r.status, 200, r.text);
      const row = rowOf(r);
      assert.equal(row!.status, "ok", r.text);
      assert.deepEqual(
        row!.boards.map((b: { name: unknown }) => b.name),
        ["ops"],
      );
      assert.equal(row!.boards[0].asks, 1);
      assert.equal(
        row!.boards[0].mentions,
        1,
        "alice is mentioned by her handle on the peer",
      );
      assert.equal(typeof row!.boards[0].newest, "string");
      // The person reads her own gateway's boards by the other route, so a peer is a row of its own, never mixed in.
      const own = await call(p.betaUrl, alice, "GET", "/auth/summary");
      assert.deepEqual(own.data.boards, []);
    } finally {
      await p.stop();
    }
  });

  test("a person of no team the peer lists gets no boards of it, and is told why", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      // bob is of beta-org but not of the platform team.
      const bob = await tokenOf(p.betaUrl, "bob");
      const r = await call(p.betaUrl, bob, "GET", "/auth/summary/peers");
      assert.equal(r.status, 200);
      assert.deepEqual([rowOf(r)!.status, rowOf(r)!.boards], ["no_teams", []]);
    } finally {
      await p.stop();
    }
  });

  test("a peer that stops answering is shown as stale with its last answer, its age and the reason; the list still answers", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      const alice = await tokenOf(p.betaUrl, "alice");
      const first = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.equal(rowOf(first)!.status, "ok", first.text);
      await p.alpha.stop();
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.equal(r.status, 200, "the list never fails for a peer");
      const row = rowOf(r);
      assert.equal(row!.status, "stale", r.text);
      assert.equal(row!.reason, "unreachable");
      assert.ok(Number.isInteger(row!.age_s) && row!.age_s >= 0);
      assert.deepEqual(
        row!.boards.map((b: { name: unknown }) => b.name),
        ["ops"],
        "what it last said, marked as old",
      );
      assert.equal(typeof row!.at, "number");
    } finally {
      await p.stop();
    }
  });

  test("a peer never heard from is unreachable with a reason, not a gap", async () => {
    const p = await gatewayPair();
    try {
      const alice = await tokenOf(p.betaUrl, "alice");
      await p.alpha.stop();
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.equal(r.status, 200);
      assert.deepEqual(
        [rowOf(r)!.status, rowOf(r)!.reason, rowOf(r)!.boards],
        ["unreachable", "unreachable", []],
      );
    } finally {
      await p.stop();
    }
  });

  test("a peer that refuses this gateway's token is a row that says refused, with the peer's own code", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      const alice = await tokenOf(p.betaUrl, "alice");
      // Alpha now pins another key for beta: what beta signs no longer verifies there.
      const other = await newIdentity("beta");
      await p.restartAlpha({
        GATEWAY_PEERS: JSON.stringify([
          { id: "beta", origin: p.betaUrl, key: other.identity.pin },
        ]),
      });
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.equal(r.status, 200);
      assert.deepEqual(
        [rowOf(r)!.status, rowOf(r)!.reason, rowOf(r)!.detail],
        ["refused", "refused", "peer_unknown_key"],
      );
    } finally {
      await p.stop();
    }
  });

  test("a peer entry with link off is not asked", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      await p.restartBeta({
        GATEWAY_PEERS: JSON.stringify([
          {
            id: "alpha",
            origin: p.alphaUrl,
            key: p.alphaId.identity.pin,
            vouch: [TEAM],
            link: false,
          },
        ]),
      });
      const alice = await tokenOf(p.betaUrl, "alice");
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.deepEqual(
        [rowOf(r)!.status, rowOf(r)!.reason],
        ["not_linked", "link_off"],
      );
    } finally {
      await p.stop();
    }
  });

  test("one peer that never answers costs the round three seconds, and the other peer's row is there", async () => {
    const p = await gatewayPair();
    const hung = await recorder();
    try {
      await opsBoard(p.alphaUrl);
      const gamma = await newIdentity("gamma");
      await p.restartBeta({
        GATEWAY_PEERS: JSON.stringify([
          {
            id: "alpha",
            origin: p.alphaUrl,
            key: p.alphaId.identity.pin,
            vouch: [TEAM],
          },
          {
            id: "gamma",
            origin: hung.origin,
            key: gamma.identity.pin,
            vouch: [TEAM],
          },
        ]),
      });
      const alice = await tokenOf(p.betaUrl, "alice");
      const started = Date.now();
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      const took = Date.now() - started;
      assert.equal(r.status, 200, r.text);
      assert.ok(
        took < 6000,
        `one round, not one peer after the other (${took} ms)`,
      );
      assert.equal(rowOf(r, "alpha")!.status, "ok");
      assert.deepEqual(
        [rowOf(r, "gamma")!.status, rowOf(r, "gamma")!.reason],
        ["unreachable", "timeout"],
      );
      assert.equal(hung.seen.length, 1, "asked once");
    } finally {
      await hung.close();
      await p.stop();
    }
  });
});

describe("ten gateways", () => {
  test("one round of ten, the one that is down is named, and each peer is sent a token made for it alone", async () => {
    const p = await gatewayPair();
    const refuse = (_req: IncomingMessage, res: ServerResponse) =>
      res.writeHead(401, { "content-type": "application/json" }).end(
        JSON.stringify({
          error: { code: "peer_unknown_key", message: "no" },
        }),
      );
    const peers = [];
    try {
      for (let i = 0; i < 10; i += 1) {
        const id = `peer${i}`;
        // Peer 9 never answers; the other nine refuse at once (all that is needed here is that each one was asked).
        peers.push({
          id,
          recorder: await recorder(i === 9 ? undefined : refuse),
          key: (await newIdentity(id)).identity.pin,
        });
      }
      await p.restartBeta({
        GATEWAY_PEERS: JSON.stringify(
          peers.map((x) => ({
            id: x.id,
            origin: x.recorder.origin,
            key: x.key,
            vouch: [TEAM],
          })),
        ),
      });
      const alice = await tokenOf(p.betaUrl, "alice");
      const started = Date.now();
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      const took = Date.now() - started;
      assert.equal(r.status, 200, r.text);
      assert.ok(
        took < 6000,
        `one round, not one peer after the other (${took} ms)`,
      );
      assert.equal(r.data.peers.length, 10);
      assert.deepEqual(
        [rowOf(r, "peer9")!.status, rowOf(r, "peer9")!.reason],
        ["unreachable", "timeout"],
        "the one that is down is named",
      );
      for (const x of peers.slice(0, 9))
        assert.deepEqual(
          [rowOf(r, x.id)!.status, rowOf(r, x.id)!.detail],
          ["refused", "peer_unknown_key"],
          x.id,
        );
      for (const x of peers) {
        assert.equal(x.recorder.seen.length, 1, `${x.id} was asked once`);
        const token = /^Peer (\S+)$/.exec(
          x.recorder.seen[0]!.authorization ?? "",
        )?.[1];
        assert.ok(token, `${x.id} was sent a Peer token`);
        const claims = JSON.parse(
          Buffer.from(token.split(".")[1], "base64url").toString(),
        );
        assert.equal(
          claims.aud,
          x.id,
          "a token names the one gateway it is for",
        );
        for (const y of peers)
          if (y !== x)
            assert.ok(
              !JSON.stringify(y.recorder.seen).includes(token),
              `${x.id}'s token did not reach ${y.id}`,
            );
      }
      assert.ok(
        !JSON.stringify(peers.map((x) => x.recorder.seen)).includes(alice),
        "the person's own token left no gateway",
      );
    } finally {
      await Promise.all(peers.map((x) => x.recorder.close()));
      await p.stop();
    }
  });
});

describe("where a token goes", () => {
  test("only to the origin of the peer it was made for, as that peer's audience, and a redirect is not followed", async () => {
    const p = await gatewayPair();
    const elsewhere = await recorder(
      (_req: IncomingMessage, res: ServerResponse) =>
        res.writeHead(200, { "content-type": "application/json" }).end("{}"),
    );
    const there = await recorder((_req: IncomingMessage, res: ServerResponse) =>
      res.writeHead(302, { location: `${elsewhere.origin}/stolen` }).end(),
    );
    try {
      await p.restartBeta({
        GATEWAY_PEERS: JSON.stringify([
          {
            id: "alpha",
            origin: there.origin,
            key: p.alphaId.identity.pin,
            vouch: [TEAM],
          },
        ]),
      });
      const alice = await tokenOf(p.betaUrl, "alice");
      const r = await call(p.betaUrl, alice, "GET", "/auth/summary/peers");
      assert.equal(r.status, 200);
      assert.deepEqual(
        [rowOf(r)!.status, rowOf(r)!.reason],
        ["unreachable", "redirect"],
      );
      assert.equal(
        elsewhere.seen.length,
        0,
        "the redirect was not followed: the token did not leave",
      );
      assert.equal(there.seen.length, 1);
      assert.equal(there.seen[0]!.url, "/peers/v1/summary");
      // What was sent is beta's signed token for alpha as audience, for this person and team, living a minute at most.
      const token = /^Peer (\S+)$/.exec(
        there.seen[0]!.authorization ?? "",
      )?.[1];
      assert.ok(token, "a Peer token was sent");
      const v = await verifyRequest(
        token,
        {
          peers: new Map([
            [
              "beta",
              {
                id: "beta",
                keys: [{ kid: p.betaId.identity.kid, x: p.betaId.identity.x }],
              },
            ],
          ]),
          self: "alpha",
        },
        ["call"],
      );
      assert.equal(v.ok, true, JSON.stringify(v));
      assert.deepEqual(
        [v.claims.iss, v.claims.aud, v.claims.sub, v.claims.team],
        ["beta", "alpha", "alice", TEAM],
      );
      assert.ok(v.claims.exp - v.claims.iat <= 60);
      // A person's own token never goes to a peer: the only credential in the request is the peer token.
      assert.ok(
        !JSON.stringify(there.seen).includes(alice),
        "alice's token did not leave her gateway",
      );
    } finally {
      await there.close();
      await elsewhere.close();
      await p.stop();
    }
  });
});

describe("a guest and a peer's person", () => {
  test("do not reach the directory of the gateway that admitted them as a guest", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      // alice signs in to alpha directly: alpha's gates refuse her, beta says she is in the team, so she is a guest of `ops`.
      const guest = await tokenOf(p.alphaUrl, "alice");
      for (const path of [
        "/auth/gateways",
        "/auth/summary",
        "/auth/summary/peers",
      ]) {
        const r = await call(p.alphaUrl, guest, "GET", path);
        assert.deepEqual(
          [r.status, codeOf(r)],
          [403, "guest_scope"],
          `${path}: ${r.text}`,
        );
      }
    } finally {
      await p.stop();
    }
  });

  test("the summary a peer reads of this gateway is the one for its person, under the entry's ceiling, and none of another team's", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      const ok = await call(
        p.alphaUrl,
        null,
        "GET",
        "/peers/v1/summary",
        undefined,
        {
          authorization: `Peer ${await p.token({ sub: "alice", team: TEAM })}`,
        },
      );
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(
        ok.data.boards.map((b: { name: unknown }) => b.name),
        ["ops"],
      );
      const other = await call(
        p.alphaUrl,
        null,
        "GET",
        "/peers/v1/summary",
        undefined,
        {
          authorization: `Peer ${await p.token({ sub: "alice", team: "beta-org/other" })}`,
        },
      );
      assert.equal(other.status, 200);
      assert.deepEqual(
        other.data.boards,
        [],
        "a team no board lists sees no board",
      );
    } finally {
      await p.stop();
    }
  });
});
