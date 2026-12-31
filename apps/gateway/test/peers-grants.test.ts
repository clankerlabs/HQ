// A team of another gateway on a board of this one (`gateway.boardPeers`, src/peers). Two real gateways
// (test/peers-kit.ts): alpha holds the board `ops`, beta's platform team may use it.
//
// Two ways in, one rule. THROUGH A LINK a peer's call carries the person and the team it signed for a minute; DIRECTLY a person
// signs in to alpha with GitHub, alpha's gates refuse them and alpha asks beta whether they are in the team. Either way the
// person is `gateway:peer:beta:<login>`, never a login of alpha, under the ceiling of the entry, on that board and no other.
// The adversarial cases come first in each group: a team nobody listed, a board nobody listed, a person who left, a statement
// that was forged, a ceiling that must never include manage.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { sleep } from "@clankerlabs/common/testing";
import {
  asPeer,
  call,
  codeOf,
  gatewayPair,
  newIdentity,
  signIn,
  tokenOf,
} from "./peers-kit.ts";
import { askMembership } from "../src/peers/client.ts";
import { base64url } from "../src/shared/encoding.ts";

const TEAM = "beta-org/platform";
const claims = (extra = {}) => ({
  sub: "alice",
  team: TEAM,
  board: "ops",
  ...extra,
});

/** Alpha's board `ops` with one message from a member, made by octo. */
async function opsBoard(url: string, names = ["ops"]) {
  const octo = await tokenOf(url, "octo");
  for (const name of names)
    assert.equal(
      (await call(url, octo, "POST", "/b", { name })).status,
      201,
      name,
    );
  assert.equal(
    (
      await call(url, octo, "POST", "/b/ops/messages", {
        channel: "dev",
        text: "from acme",
      })
    ).status,
    201,
  );
  return octo;
}

describe("through a link", () => {
  test("a person of the listed team reads and posts as a person of the peer, under the entry's ceiling, and cannot manage", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      const octo = await opsBoard(url);
      const read = await asPeer(
        url,
        await p.token(claims()),
        "GET",
        "/peers/v1/b/ops/messages?channel=dev",
      );
      assert.equal(read.status, 200, read.text);
      assert.deepEqual(
        read.data.messages.map((m: { text: unknown }) => m.text),
        ["from acme"],
      );
      const post = await asPeer(
        url,
        await p.token(claims()),
        "POST",
        "/peers/v1/b/ops/messages",
        { channel: "dev", text: "from beta" },
      );
      assert.equal(post.status, 201, post.text);
      assert.equal(
        post.data.message.by.actor,
        "gateway:peer:beta:alice",
        "the author is the peer's person",
      );
      const seen = (await call(url, octo, "GET", "/b/ops/messages?channel=dev"))
        .data.messages;
      assert.deepEqual(
        seen.map((m: { text: unknown; by: { actor: unknown } }) => [
          m.text,
          m.by.actor,
        ]),
        [
          ["from acme", "gateway:user:octo"],
          ["from beta", "gateway:peer:beta:alice"],
        ],
      );
      const me = await asPeer(
        url,
        await p.token(claims()),
        "GET",
        "/peers/v1/b/ops/me",
      );
      assert.deepEqual(
        [me.data.principal, me.data.handle, me.data.kind, me.data.can],
        [
          "gateway:peer:beta:alice",
          "alice@beta",
          "person",
          { "*": ["read", "post", "react", "label"] },
        ],
      );
      // The ceiling never includes manage: the board's own routes for changing who gets in are refused.
      const lock = { principals: [{ kind: "everyone" }], can: { "*": [] } };
      assert.equal(
        (
          await asPeer(
            url,
            await p.token(claims()),
            "POST",
            "/peers/v1/b/ops/grants",
            lock,
          )
        ).status,
        403,
      );
      assert.equal(
        (
          await asPeer(
            url,
            await p.token(claims()),
            "GET",
            "/peers/v1/b/ops/grants",
          )
        ).status,
        403,
      );
      assert.equal(
        (await call(url, octo, "GET", "/b/ops/grants")).status,
        200,
        "and nothing was changed for the members",
      );
    } finally {
      await p.stop();
    }
  });

  test("a board nobody listed, a team nobody listed and a token that names another board get nothing", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      await opsBoard(url, ["ops", "lounge"]);
      const lounge = await asPeer(
        url,
        await p.token(claims({ board: "lounge" })),
        "GET",
        "/peers/v1/b/lounge/messages?channel=dev",
      );
      assert.deepEqual(
        [lounge.status, codeOf(lounge)],
        [403, "peer_board_not_listed"],
      );
      const team = await asPeer(
        url,
        await p.token(claims({ team: "beta-org/other" })),
        "GET",
        "/peers/v1/b/ops/messages?channel=dev",
      );
      assert.deepEqual(
        [team.status, codeOf(team)],
        [403, "peer_board_not_listed"],
      );
      const lie = await asPeer(
        url,
        await p.token(claims({ board: "ops" })),
        "GET",
        "/peers/v1/b/lounge/messages?channel=dev",
      );
      assert.deepEqual(
        [lie.status, codeOf(lie)],
        [403, "peer_wrong_board"],
        "a token for ops is not a token for lounge",
      );
      const bare = await asPeer(
        url,
        await p.token({ board: "ops" }),
        "GET",
        "/peers/v1/b/ops/messages?channel=dev",
      );
      assert.deepEqual(
        [bare.status, codeOf(bare)],
        [400, "peer_bad_claims"],
        "no person, no team",
      );
      const act = await asPeer(
        url,
        await p.token(claims({ act: "deliver" })),
        "GET",
        "/peers/v1/b/ops/messages?channel=dev",
      );
      assert.equal(codeOf(act), "peer_wrong_act");
      const gone = await asPeer(
        url,
        await p.token(claims({ board: "ghost" })),
        "GET",
        "/peers/v1/b/ghost/messages",
      );
      assert.equal(
        codeOf(gone),
        "peer_board_not_listed",
        "a name nobody listed does not say whether the board exists",
      );
    } finally {
      await p.stop();
    }
  });

  test("the entry's ceiling is what the peer's person may do, whatever the board's own grants say", async () => {
    const p = await gatewayPair({
      boardPeers: { ops: [{ peer: "beta", team: TEAM, can: "*=read" }] },
    });
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      assert.equal(
        (
          await asPeer(
            url,
            await p.token(claims()),
            "GET",
            "/peers/v1/b/ops/messages?channel=dev",
          )
        ).status,
        200,
      );
      const post = await asPeer(
        url,
        await p.token(claims()),
        "POST",
        "/peers/v1/b/ops/messages",
        { channel: "dev", text: "no" },
      );
      assert.equal(post.status, 403, post.text);
      // A peer cannot widen its own ceiling by sending the board's header.
      const wide = await asPeer(
        url,
        await p.token(claims()),
        "POST",
        "/peers/v1/b/ops/messages",
        { channel: "dev", text: "no" },
        { "x-board-can": "*=all", "x-board-profile": "someone" },
      );
      assert.equal(wide.status, 403, wide.text);
    } finally {
      await p.stop();
    }
  });

  test("a peer's person is never a login of this gateway: a grant for a login here does not reach the peer's person of that name", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      const octo = await opsBoard(url);
      // `secret` is closed to everyone but hubot, a person of THIS gateway.
      const close = {
        grants: [
          {
            principals: [{ kind: "user", userId: "octo" }],
            can: { secret: "all" },
          },
          {
            principals: [{ kind: "user", userId: "hubot" }],
            can: { secret: "all" },
          },
          { principals: [{ kind: "everyone" }], can: { secret: [] } },
        ],
      };
      const closed = await call(
        url,
        octo,
        "POST",
        "/b/ops/grants/batch",
        close,
      );
      assert.ok(closed.status < 300, closed.text);
      const hubot = await tokenOf(url, "hubot");
      assert.equal(
        (
          await call(url, hubot, "POST", "/b/ops/messages", {
            channel: "secret",
            text: "mine",
          })
        ).status,
        201,
        "hubot of this gateway holds the grant",
      );
      // beta says its person is hubot: they are `gateway:peer:beta:hubot`, and the grant is for `gateway:user:hubot`.
      const t = (extra = {}) => p.token(claims({ sub: "hubot", ...extra }));
      const me = await asPeer(url, await t(), "GET", "/peers/v1/b/ops/me");
      assert.equal(me.data.principal, "gateway:peer:beta:hubot");
      assert.notEqual(
        (
          await asPeer(url, await t(), "POST", "/peers/v1/b/ops/messages", {
            channel: "secret",
            text: "not yours",
          })
        ).status,
        201,
      );
      assert.notEqual(
        (
          await asPeer(
            url,
            await t(),
            "GET",
            "/peers/v1/b/ops/messages?channel=secret",
          )
        ).data?.messages?.length,
        1,
        "the secret is not read",
      );
      // And the owner of the board: a peer that names them is still a peer's person and cannot manage.
      const owner = await asPeer(
        url,
        await p.token(claims({ sub: "octo" })),
        "GET",
        "/peers/v1/b/ops/me",
      );
      assert.equal(owner.data.principal, "gateway:peer:beta:octo");
      assert.equal(owner.data.can["*"].includes("manage"), false);
      assert.equal(
        (
          await asPeer(
            url,
            await p.token(claims({ sub: "octo" })),
            "POST",
            "/peers/v1/b/ops/grants",
            { principals: [{ kind: "everyone" }], can: { "*": [] } },
          )
        ).status,
        403,
      );
    } finally {
      await p.stop();
    }
  });

  test("an agent of the peer's person writes as a profile of that person, and the peer cannot name another", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      const r = await asPeer(
        url,
        await p.token(claims({ label: "reviewer" })),
        "POST",
        "/peers/v1/b/ops/messages",
        { channel: "dev", text: "from an agent" },
      );
      assert.equal(r.status, 201, r.text);
      assert.equal(r.data.message.by.actor, "gateway:peer:beta:alice+reviewer");
      const forced = await asPeer(
        url,
        await p.token(claims({ label: "reviewer" })),
        "GET",
        "/peers/v1/b/ops/me",
        undefined,
        { "x-board-profile": "other" },
      );
      assert.equal(forced.data.profile, "reviewer");
    } finally {
      await p.stop();
    }
  });

  test("link: false takes the team as guests of this gateway only: through a link it is refused", async () => {
    const p = await gatewayPair({
      boardPeers: { ops: [{ peer: "beta", team: TEAM, link: false }] },
    });
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      const r = await asPeer(
        url,
        await p.token(claims()),
        "GET",
        "/peers/v1/b/ops/messages?channel=dev",
      );
      assert.deepEqual([r.status, codeOf(r)], [403, "peer_link_not_allowed"]);
    } finally {
      await p.stop();
    }
  });

  test("taking the entry out of the setting ends it at the next request", async () => {
    const p = await gatewayPair();
    try {
      await opsBoard(p.alphaUrl);
      const read = async () =>
        asPeer(
          p.alphaUrl,
          await p.token(claims()),
          "GET",
          "/peers/v1/b/ops/messages?channel=dev",
        );
      assert.equal((await read()).status, 200);
      await p.restartAlpha({
        GATEWAY_BOARD_PEERS: JSON.stringify({
          ops: [{ peer: "beta", team: "beta-org/other" }],
        }),
      });
      assert.equal(
        codeOf(await read()),
        "peer_board_not_listed",
        "the team is no longer the listed one",
      );
      await p.restartAlpha({
        GATEWAY_PEERS: "",
        GATEWAY_BOARD_PEERS: "",
        GATEWAY_IDENTITY_ID: "",
      });
      assert.equal(
        codeOf(await read()),
        "no_peers",
        "the peer is no longer one",
      );
    } finally {
      await p.stop();
    }
  });
});

describe("the statement of a team", () => {
  const key = async () => (await newIdentity("beta")).identity;
  const stub =
    (answer: { statement: string } | Record<string, unknown>) => async () =>
      new Response(JSON.stringify(answer), {
        status: 200,
        headers: { "content-type": "application/json" },
      });

  test("beta answers for the teams it vouches for, from its own App, and says who it answered and for whom", async () => {
    const p = await gatewayPair();
    try {
      const peers = new Map([
        [
          "beta",
          {
            id: "beta",
            origin: p.betaUrl,
            keys: [{ kid: p.betaId.identity.kid, x: p.betaId.identity.x }],
            vouch: [],
            link: true,
          },
        ],
      ]);
      const ask = (login: string, team: string) =>
        askMembership({
          identity: p.alphaId.identity,
          peer: peers.get("beta")!,
          peers,
          login,
          team,
        });
      assert.deepEqual(await ask("alice", TEAM), {
        answered: true,
        member: true,
      });
      assert.deepEqual(
        await ask("bob", TEAM),
        { answered: true, member: false },
        "in the organisation, not in the team",
      );
      assert.deepEqual(
        await ask("Alice", "Beta-Org/Platform"),
        { answered: true, member: true },
        "case is not a second person",
      );
      // A team beta does not vouch for to alpha is not answered, whatever it is.
      p.betaApp.teams!["beta-org/secret"] = ["alice"];
      const refused = await ask("alice", "beta-org/secret");
      assert.deepEqual(
        [
          refused.answered,
          (refused as { reason?: string }).reason,
          (refused as { detail?: string }).detail,
        ],
        [false, "refused", "peer_not_vouched"],
      );
      // A question that is not one.
      const odd = await ask("not a login", TEAM);
      assert.equal(odd.answered, false);
    } finally {
      await p.stop();
    }
  });

  test("a statement is believed only when the peer signed it for this gateway, about this person and this team", async () => {
    const p = await gatewayPair();
    try {
      const beta = p.betaId.identity;
      const peers = new Map([
        [
          "beta",
          {
            id: "beta",
            origin: "http://127.0.0.1:1",
            keys: [{ kid: beta.kid, x: beta.x }],
            vouch: [],
            link: true,
          },
        ],
      ]);
      const ask = (fetchImpl: () => Promise<Response>, login = "alice") =>
        askMembership({
          identity: p.alphaId.identity,
          peer: peers.get("beta")!,
          peers,
          login,
          team: TEAM,
          fetchImpl,
        });
      const answer = async (
        c: Record<string, unknown>,
        o?: { now: number } | { lifetimeS: number },
      ) => ({
        statement: await beta.sign(
          { aud: "alpha", sub: "alice", team: TEAM, member: true, ...c },
          { lifetimeS: 300, ...o },
        ),
      });
      assert.deepEqual(
        await ask(stub(await answer({}))),
        { answered: true, member: true },
        "the honest one",
      );
      const refusedWith = async (
        a: Record<string, unknown>,
        login?: string,
      ) => {
        const r = await ask(stub(a), login);
        assert.equal(r.answered, false);
        return r.reason + ":" + r.detail;
      };
      // Forged: signed by a key beta did not pin, under beta's name.
      const forger = await key();
      assert.equal(
        await refusedWith({
          statement: await forger.sign(
            { aud: "alpha", sub: "alice", team: TEAM, member: true },
            { lifetimeS: 300 },
          ),
        }),
        "bad_statement:unknown_key",
      );
      // Edited after signing.
      const [h, c, s] = (await answer({ member: false })).statement.split(".");
      const edited = `${h}.${base64url(new TextEncoder().encode(JSON.stringify({ ...JSON.parse(Buffer.from(c, "base64url")), member: true })))}.${s}`;
      assert.equal(
        await refusedWith({ statement: edited }),
        "bad_statement:bad_signature",
      );
      // For another gateway, for another person, for another team, ended, too long-lived, a request in place of a statement.
      assert.equal(
        await refusedWith(await answer({ aud: "gamma" })),
        "bad_statement:wrong_audience",
      );
      assert.equal(
        await refusedWith(await answer({ sub: "mallory" })),
        "bad_statement:answers another question",
      );
      assert.equal(
        await refusedWith(await answer({ team: "beta-org/other" })),
        "bad_statement:answers another question",
      );
      assert.equal(
        await refusedWith(await answer({}, { now: Date.now() - 400_000 })),
        "bad_statement:expired",
      );
      assert.equal(
        await refusedWith(await answer({}, { lifetimeS: 3600 })),
        "bad_statement:bad_lifetime",
      );
      assert.equal(
        await refusedWith({
          statement: await beta.sign({
            aud: "alpha",
            act: "call",
            sub: "alice",
            team: TEAM,
          }),
        }),
        "bad_statement:bad_claims",
      );
      assert.equal(await refusedWith({}), "bad_statement:malformed");
      // A peer that says nothing is not a yes; a peer that answers an error is not a yes.
      assert.equal(
        (await ask(async () => new Response("no", { status: 500 }))).answered,
        false,
      );
      assert.equal(
        (
          (await ask(async () => Promise.reject(new TypeError("down")))) as {
            reason?: string;
          }
        ).reason,
        "unreachable",
      );
      assert.equal(
        (
          (await ask(
            async () =>
              new Response("", {
                status: 302,
                headers: { location: "http://evil.example/" },
              }),
          )) as { reason?: string }
        ).reason,
        "redirect",
      );
      // `unknown` is an answer that says nothing: it is carried as it is for the caller to treat as "could not ask".
      assert.deepEqual(await ask(stub(await answer({ member: "unknown" }))), {
        answered: true,
        member: "unknown",
      });
    } finally {
      await p.stop();
    }
  });
});

describe("signing in directly", () => {
  test("a person of the team signs in to alpha as a guest of that board and reaches it as a person of the peer", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      await opsBoard(url, ["ops", "lounge"]);
      const r = await signIn(url, "alice");
      assert.equal(r.status, 201, r.text);
      assert.equal(r.data.guest, true);
      const alice = r.data.token;
      assert.deepEqual(
        (await call(url, alice, "GET", "/b")).data.boards.map(
          (b: { name: unknown }) => b.name,
        ),
        ["ops"],
        "the list is the board the team was given",
      );
      const read = await call(url, alice, "GET", "/b/ops/messages?channel=dev");
      assert.equal(read.status, 200, read.text);
      const post = await call(url, alice, "POST", "/b/ops/messages", {
        channel: "dev",
        text: "signed in directly",
      });
      assert.equal(post.status, 201, post.text);
      assert.equal(post.data.message.by.actor, "gateway:peer:beta:alice");
      assert.equal(
        (await call(url, alice, "GET", "/b/ops/me")).data.principal,
        "gateway:peer:beta:alice",
      );
      assert.equal(
        (await call(url, alice, "GET", "/b/ops/me")).data.can["*"].includes(
          "manage",
        ),
        false,
      );
      assert.equal(
        (
          await call(url, alice, "POST", "/b/ops/grants", {
            principals: [{ kind: "everyone" }],
            can: { "*": [] },
          })
        ).status,
        403,
      );
      // Nothing else: another board, the workspace, the pod gate, the broker, a token of its own, a peer's route.
      assert.equal(
        codeOf(await call(url, alice, "GET", "/b/lounge/messages?channel=dev")),
        "guest_scope",
      );
      for (const [m, path] of [
        ["GET", "/w/ops"],
        ["POST", "/auth/agent-token"],
        ["GET", "/auth/tokens"],
        ["POST", "/broker/agent-token"],
        ["GET", "/peers"],
        ["GET", "/peers/v1/hello"],
        ["POST", "/b"],
      ]) {
        const x = await call(
          url,
          alice,
          m!,
          path!,
          m === "POST" ? {} : undefined,
        );
        assert.equal(codeOf(x), "guest_scope", `${m} ${path}: ${x.text}`);
      }
      assert.deepEqual(
        (await call(url, alice, "GET", "/auth/whoami")).data.boards,
        ["ops"],
      );
      assert.equal(
        (await call(url, alice, "POST", "/auth/logout")).status,
        200,
      );
    } finally {
      await p.stop();
    }
  });

  test("a person who is in the peer's organisation but not the team, and a stranger, are refused as before", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      for (const login of ["bob", "stranger"]) {
        const r = await signIn(url, login);
        assert.equal(r.status, 403, `${login}: ${r.text}`);
        assert.equal(r.data.guest, undefined);
      }
    } finally {
      await p.stop();
    }
  });

  test("a person of alpha's own gates is a member and never a guest, whatever the peer says", async () => {
    const p = await gatewayPair({
      teams: { "beta-org/platform": ["alice", "octo"] },
    });
    try {
      const r = await signIn(p.alphaUrl, "octo");
      assert.equal(r.status, 201);
      assert.equal(r.data.guest, undefined);
    } finally {
      await p.stop();
    }
  });

  test("a login the setting names for the board stays a person of this gateway there, and a peer's team does not change it", async () => {
    const p = await gatewayPair({
      extraAlpha: { GATEWAY_BOARD_GUESTS: "ops=alice" },
    });
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      const alice = await tokenOf(url, "alice");
      assert.equal(
        (await call(url, alice, "GET", "/b/ops/me")).data.principal,
        "gateway:user:alice",
      );
    } finally {
      await p.stop();
    }
  });

  test("a guest who has left the team loses the board at the next recheck; one the peer cannot answer for keeps the last answer", async () => {
    const p = await gatewayPair({
      teams: { "beta-org/platform": ["alice", "carol"] },
    });
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      const alice = await tokenOf(url, "alice");
      const carol = await tokenOf(url, "carol");
      for (const t of [alice, carol])
        assert.equal(
          (await call(url, t, "GET", "/b/ops/messages?channel=dev")).status,
          200,
        );
      // carol leaves the team on GitHub; beta itself goes down for a while.
      p.betaApp.teams!["beta-org/platform"] = ["alice"];
      await sleep(11_000);
      const gone = await call(url, carol, "GET", "/b/ops/messages?channel=dev");
      assert.deepEqual(
        [gone.status, codeOf(gone)],
        [403, "guest_removed"],
        gone.text,
      );
      assert.equal(
        (await call(url, alice, "GET", "/b/ops/messages?channel=dev")).status,
        200,
        "alice is still in the team",
      );
      await sleep(11_000);
      await p.beta.stop();
      const still = await call(
        url,
        alice,
        "GET",
        "/b/ops/messages?channel=dev",
      );
      assert.equal(
        still.status,
        200,
        `beta cannot be asked: the last answer stands (${still.text})`,
      );
      assert.equal(
        codeOf(await call(url, carol, "GET", "/b/ops/messages?channel=dev")),
        "guest_removed",
        "and a no stays a no",
      );
      // Nobody new gets in while beta cannot say.
      assert.equal((await signIn(url, "bob")).status, 403);
      const octo = await tokenOf(url, "octo");
      const status = (await call(url, octo, "GET", "/peers")).data.peers[0]
        .seen;
      assert.ok(
        status["out:unreachable"]?.n >= 1 || status["out:timeout"]?.n >= 1,
        JSON.stringify(status),
      );
    } finally {
      await p.stop();
    }
  });

  test("taking the entry out ends the guest at the next request after the gateway runs with the new setting", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      await opsBoard(url);
      const alice = await tokenOf(url, "alice");
      assert.equal(
        (await call(url, alice, "GET", "/b/ops/messages?channel=dev")).status,
        200,
      );
      await p.restartAlpha({ GATEWAY_BOARD_PEERS: "" });
      const r = await call(
        p.alphaUrl,
        alice,
        "GET",
        "/b/ops/messages?channel=dev",
      );
      assert.deepEqual([r.status, codeOf(r)], [403, "guest_removed"], r.text);
    } finally {
      await p.stop();
    }
  });
});
