// The token a gateway shows its peers, the settings that pin them and the table of routes a peer reaches
// (src/peers). This is a security boundary, so most of what is checked is what must be REFUSED, and why:
// the reason of each refusal is the word the log and the peer's counters carry.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import type { Json } from "@clankerlabs/common/testing";
import {
  peerProblems,
  parsePeerSettings,
  canProblem,
  DEFAULT_CAN,
} from "../src/peers/config.ts";
import {
  importIdentity,
  verifyRequest,
  verifyStatement,
  fromBase64url,
  safeEqual,
  MAX_LIFETIME_S,
} from "../src/peers/token.ts";
import { base64url } from "../src/shared/encoding.ts";
import { PEER_ROUTES, peerDecision } from "../src/peers/scope.ts";
import type { PeerIdentity } from "../src/peers/token.ts";
import type { ACTS, PeerKeys } from "../src/peers/token.ts";

const pem = () =>
  String(
    generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    }),
  );
const NOW = Date.parse("2026-12-10T10:00:00Z");

/** Two gateways, alpha (the verifier) and beta (the signer), each pinning the other. */
async function pair() {
  const alpha = await importIdentity("alpha", pem());
  const beta = await importIdentity("beta", pem());
  const peers = new Map([
    [
      "beta",
      {
        id: "beta",
        origin: "https://beta.example.dev",
        keys: [{ kid: beta.kid, x: beta.x }],
        vouch: [],
        link: true,
      },
    ],
  ]);
  return { alpha, beta, peers };
}
const request = (beta: PeerIdentity, claims = {}, o = {}) =>
  beta.sign({ aud: "alpha", act: "call", ...claims }, { now: NOW, ...o });
const verify = (
  token: string,
  { peers }: { peers: PeerKeys },
  { acts }: { acts?: (typeof ACTS)[number][] } = {},
  now = NOW,
) => verifyRequest(token, { peers, self: "alpha", now }, acts);
const answerOf = (
  token: string,
  { peers }: { peers: PeerKeys },
  issuer: string,
) => verifyStatement(token, { peers, self: "alpha", now: NOW }, issuer);
/** The token again with its claims changed and its signature kept: what a forger without the key can do. */
const retouch = (token: string, change: (claims: Json) => unknown) => {
  const [h, c, s] = token.split(".");
  const claims = JSON.parse(new TextDecoder().decode(fromBase64url(c!)!));
  return `${h}.${base64url(new TextEncoder().encode(JSON.stringify(change(claims))))}.${s}`;
};
/** A token signed by `identity` with the claims written exactly as given (for the claims no honest signer writes). */
async function forged(
  identity: PeerIdentity,
  header: { alg: string; kid: string } | { alg: string },
  claims:
    | {
        iss: string;
        aud: string;
        act: string;
        jti: string;
        iat: number;
        exp: number;
      }
    | object,
) {
  const key = await crypto.subtle.importKey(
    "pkcs8",
    Uint8Array.from(
      atob(
        pemOf
          .get(identity)!
          .replace(/-----[A-Z ]+-----/g, "")
          .replace(/\s+/g, ""),
      ),
      (ch) => ch.charCodeAt(0),
    ),
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  const h = base64url(new TextEncoder().encode(JSON.stringify(header)));
  const c = base64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign(
    { name: "Ed25519" },
    key,
    new TextEncoder().encode(`${h}.${c}`),
  );
  return `${h}.${c}.${base64url(new Uint8Array(sig))}`;
}
/** The key each identity here was made from, for what a forger would sign with. */
const pemOf = new WeakMap<PeerIdentity, string>();
async function withPem(id: string) {
  const p = pem();
  const identity = await importIdentity(id, p);
  pemOf.set(identity, p);
  return identity;
}

describe("a token", () => {
  test("a good request verifies, and says who sent it, for what and about whom", async () => {
    const { beta, peers } = await pair();
    const r = await verify(
      await request(beta, {
        sub: "alice",
        team: "beta-org/platform",
        board: "ops",
        label: "reviewer",
      }),
      { peers },
    );
    assert.equal(r.ok, true);
    assert.equal(r.peer, "beta");
    assert.deepEqual(
      [
        r.claims.iss,
        r.claims.aud,
        r.claims.act,
        r.claims.sub,
        r.claims.team,
        r.claims.board,
        r.claims.label,
      ],
      [
        "beta",
        "alpha",
        "call",
        "alice",
        "beta-org/platform",
        "ops",
        "reviewer",
      ],
    );
    assert.equal(r.claims.exp - r.claims.iat, 60);
  });

  test("the public key a peer pins is the one the identity signs with, and its kid is the first 12 characters", async () => {
    const { beta } = await pair();
    assert.match(beta.pin, /^ed25519:[A-Za-z0-9_-]{43}$/);
    assert.equal(beta.kid, beta.x.slice(0, 12));
    assert.equal(JSON.stringify(beta).includes("PRIVATE"), false);
  });

  test("a token for another audience is refused: one made for a peer is useless at a second", async () => {
    const { beta, peers } = await pair();
    const r = await verify(
      await beta.sign({ aud: "gamma", act: "call" }, { now: NOW }),
      { peers },
    );
    assert.deepEqual(
      [r.ok, (r as { reason?: string }).reason, r.peer],
      [false, "wrong_audience", "beta"],
    );
  });

  test("an expired token is refused with the verifier's clock, and a token from the future is clock_skew", async () => {
    const { beta, peers } = await pair();
    const t = await request(beta);
    const late = await verify(t, { peers }, {}, NOW + 61_000);
    assert.deepEqual(
      [
        (late as { reason?: string }).reason,
        (late as { now?: number | undefined }).now,
      ],
      ["expired", Math.floor((NOW + 61_000) / 1000)],
    );
    assert.equal(
      ((await verify(t, { peers }, {}, NOW + 60_000)) as { reason?: string })
        .reason,
      "expired",
      "the second the token ends it is over",
    );
    assert.equal((await verify(t, { peers }, {}, NOW + 59_000)).ok, true);
    const early = await verify(t, { peers }, {}, NOW - 61_000);
    assert.deepEqual(
      [
        (early as { reason?: string }).reason,
        (early as { now?: number | undefined }).now,
      ],
      ["clock_skew", Math.floor((NOW - 61_000) / 1000)],
    );
    assert.equal(
      (await verify(t, { peers }, {}, NOW - 59_000)).ok,
      true,
      "a clock a minute behind is inside the skew",
    );
  });

  test("a lifetime over the maximum for what the token is for is refused", async () => {
    const { beta, peers } = await pair();
    assert.equal(MAX_LIFETIME_S.call, 60);
    assert.equal(
      (
        (await verify(await request(beta, {}, { lifetimeS: 61 }), {
          peers,
        })) as { reason?: string }
      ).reason,
      "bad_lifetime",
    );
    assert.equal(
      (await verify(await request(beta, {}, { lifetimeS: 60 }), { peers })).ok,
      true,
    );
    assert.equal(
      (
        await verify(
          await request(beta, { act: "membership" }, { lifetimeS: 300 }),
          { peers },
          { acts: ["membership"] },
        )
      ).ok,
      true,
    );
    assert.equal(
      (
        (await verify(
          await request(beta, { act: "membership" }, { lifetimeS: 301 }),
          { peers },
          { acts: ["membership"] },
        )) as { reason?: string }
      ).reason,
      "bad_lifetime",
    );
    assert.equal(
      (
        (await verify(await request(beta, {}, { lifetimeS: 0 }), {
          peers,
        })) as { reason?: string }
      ).reason,
      "bad_lifetime",
      "a token that ends where it starts",
    );
  });

  test("a token signed by a key nobody pinned is refused, whatever name it carries", async () => {
    const { peers } = await pair();
    const stranger = await importIdentity("beta", pem());
    const r = await verify(await request(stranger), { peers });
    assert.deepEqual(
      [r.ok, (r as { reason?: string }).reason],
      [false, "unknown_key"],
      "it says it is beta, but beta's key is another one",
    );
    assert.equal(
      (
        (await verify(await request(await importIdentity("nobody", pem())), {
          peers,
        })) as { reason?: string }
      ).reason,
      "unknown_issuer",
    );
  });

  test("a signature that does not hold is refused: the claims cannot be edited after signing", async () => {
    const { beta, peers } = await pair();
    const t = await request(beta, {
      sub: "alice",
      team: "beta-org/platform",
      board: "ops",
    });
    assert.equal(
      (
        (await verify(
          retouch(t, (c: object) => ({ ...c, sub: "mallory" })),
          { peers },
        )) as { reason?: string }
      ).reason,
      "bad_signature",
    );
    assert.equal(
      (
        (await verify(
          retouch(t, (c: { exp: number }) => ({ ...c, exp: c.exp + 3600 })),
          { peers },
        )) as { reason?: string }
      ).reason,
      "bad_signature",
    );
    const [h, c, s] = t.split(".");
    const flipped = s!.slice(0, -2) + (s!.endsWith("AA") ? "BB" : "AA");
    assert.equal(
      ((await verify(`${h}.${c}.${flipped}`, { peers })) as { reason?: string })
        .reason,
      "bad_signature",
    );
    assert.equal(
      (
        (await verify(`${h}.${c}.${base64url(new Uint8Array(64))}`, {
          peers,
        })) as { reason?: string }
      ).reason,
      "bad_signature",
    );
  });

  test("a token is read strictly: its shape, its header, and every claim have one form", async () => {
    const { beta, peers } = await pair();
    const t = await request(beta, { sub: "alice", team: "beta-org/platform" });
    for (const bad of [
      "",
      "x",
      "a.b",
      "a.b.c.d",
      `${t}.`,
      `.${t}`,
      "!!.!!.!!",
      t.replace(/\./g, ".."),
    ])
      assert.equal(
        ((await verify(bad, { peers })) as { reason?: string }).reason,
        "malformed",
        JSON.stringify(bad),
      );
    assert.equal(
      ((await verify("a".repeat(5000), { peers })) as { reason?: string })
        .reason,
      "malformed",
    );
    const b = await withPem("beta");
    const peers2 = new Map([
      [
        "beta",
        {
          id: "beta",
          origin: "https://beta.example.dev",
          keys: [{ kid: b.kid, x: b.x }],
          vouch: [],
          link: true,
        },
      ],
    ]);
    const base = {
      iss: "beta",
      aud: "alpha",
      act: "call",
      jti: "abcdefghijklmnopqrstuv",
      iat: NOW / 1000,
      exp: NOW / 1000 + 60,
    };
    const head = { alg: "EdDSA", kid: b.kid };
    const good = await verify(await forged(b, head, base), { peers: peers2 });
    assert.equal(
      good.ok,
      true,
      "the hand-made good token verifies: the cases below differ from it in one thing",
    );
    const reason = async (
      h: { alg: string; kid?: string; jku?: string },
      c: object,
    ) =>
      (
        (await verify(await forged(b, h, c), { peers: peers2 })) as {
          reason?: string;
        }
      ).reason;
    assert.equal(await reason({ alg: "none", kid: b.kid }, base), "bad_header");
    assert.equal(
      await reason({ alg: "HS256", kid: b.kid }, base),
      "bad_header",
    );
    assert.equal(await reason({ alg: "EdDSA" }, base), "bad_header");
    assert.equal(
      await reason(
        { alg: "EdDSA", kid: b.kid, jku: "https://evil.example" },
        base,
      ),
      "bad_header",
      "a header names nothing else",
    );
    assert.equal(await reason(head, { ...base, extra: 1 }), "bad_claims");
    assert.equal(await reason(head, { ...base, act: "admin" }), "bad_claims");
    assert.equal(await reason(head, { ...base, act: undefined }), "bad_claims");
    assert.equal(await reason(head, { ...base, jti: "short" }), "bad_claims");
    assert.equal(await reason(head, { ...base, iat: "1" }), "bad_claims");
    assert.equal(await reason(head, { ...base, iat: 1.5 }), "bad_claims");
    assert.equal(await reason(head, { ...base, aud: ["alpha"] }), "bad_claims");
    assert.equal(
      await reason(head, { ...base, sub: "no spaces" }),
      "bad_claims",
    );
    assert.equal(
      await reason(head, { ...base, sub: "a".repeat(40) }),
      "bad_claims",
    );
    assert.equal(
      await reason(head, { ...base, team: "not-a-team" }),
      "bad_claims",
    );
    assert.equal(await reason(head, { ...base, board: "../x" }), "bad_claims");
    assert.equal(
      await reason(head, { ...base, label: "x" }),
      "bad_claims",
      "an agent label with no person",
    );
    assert.equal(
      await reason(head, { ...base, member: true }),
      "bad_claims",
      "a request carries no verdict",
    );
  });

  test("a token is for one thing: the route says which act it takes", async () => {
    const { beta, peers } = await pair();
    const t = await request(beta, { act: "deliver" });
    assert.equal(
      ((await verify(t, { peers }, { acts: ["call"] })) as { reason?: string })
        .reason,
      "wrong_act",
    );
    assert.equal(
      (await verify(t, { peers }, { acts: ["deliver", "follow"] })).ok,
      true,
    );
  });

  test("a request is never taken for a statement, nor a statement for a request", async () => {
    const { beta, peers } = await pair();
    const statement = await beta.sign(
      { aud: "alpha", sub: "alice", team: "beta-org/platform", member: true },
      { now: NOW, lifetimeS: 300 },
    );
    assert.equal((await answerOf(statement, { peers }, "beta")).ok, true);
    assert.equal(
      (
        (await verify(statement, { peers }, { acts: ["call"] })) as {
          reason?: string;
        }
      ).reason,
      "bad_claims",
      "a statement at a route that takes a request",
    );
    const req = await request(beta, {
      sub: "alice",
      team: "beta-org/platform",
    });
    assert.equal(
      ((await answerOf(req, { peers }, "beta")) as { reason?: string }).reason,
      "bad_claims",
      "a request where an answer was asked",
    );
    assert.equal(
      ((await answerOf(statement, { peers }, "gamma")) as { reason?: string })
        .reason,
      "unknown_issuer",
      "an answer from someone else than the peer asked",
    );
    const unknown = await beta.sign(
      {
        aud: "alpha",
        sub: "alice",
        team: "beta-org/platform",
        member: "unknown",
      },
      { now: NOW, lifetimeS: 300 },
    );
    assert.equal(
      ((await answerOf(unknown, { peers }, "beta")) as { claims: Json }).claims
        .member,
      "unknown",
    );
    const odd = await beta.sign(
      { aud: "alpha", sub: "alice", team: "beta-org/platform", member: "yes" },
      { now: NOW, lifetimeS: 300 },
    );
    assert.equal(
      ((await answerOf(odd, { peers }, "beta")) as { reason?: string }).reason,
      "bad_claims",
    );
    const long = await beta.sign(
      { aud: "alpha", sub: "alice", team: "beta-org/platform", member: true },
      { now: NOW, lifetimeS: 301 },
    );
    assert.equal(
      ((await answerOf(long, { peers }, "beta")) as { reason?: string }).reason,
      "bad_lifetime",
    );
  });

  test("two pinned keys: the kid picks, a key outside the pin is refused", async () => {
    const old = await importIdentity("beta", pem());
    const next = await importIdentity("beta", pem());
    const peers = new Map([
      [
        "beta",
        {
          id: "beta",
          origin: "https://beta.example.dev",
          keys: [
            { kid: old.kid, x: old.x },
            { kid: next.kid, x: next.x },
          ],
          vouch: [],
          link: true,
        },
      ],
    ]);
    assert.equal((await verify(await request(old), { peers })).ok, true);
    assert.equal((await verify(await request(next), { peers })).ok, true);
    const dropped = new Map([
      ["beta", { ...peers.get("beta")!, keys: [{ kid: next.kid, x: next.x }] }],
    ]);
    assert.equal(
      (
        (await verify(await request(old), { peers: dropped })) as {
          reason?: string;
        }
      ).reason,
      "unknown_key",
      "the old key, once the pin dropped it",
    );
  });

  test("safeEqual says equal only for equal text, of any length", () => {
    assert.equal(safeEqual("alpha", "alpha"), true);
    assert.equal(safeEqual("alpha", "alphb"), false);
    assert.equal(safeEqual("alpha", "alph"), false);
    assert.equal(safeEqual("", ""), true);
  });

  test("a key that is not an Ed25519 private key in PKCS#8 form is refused without echoing it", async () => {
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    }).privateKey.export({ type: "pkcs8", format: "pem" });
    for (const bad of ["", "not a key", String(rsa)]) {
      await assert.rejects(
        importIdentity("alpha", bad),
        (e: Error) =>
          !String(e.message).includes(bad.slice(30, 60) || "\u0000") &&
          /identity key/.test(e.message),
      );
    }
  });
});

describe("the settings", () => {
  const key = (n = 0) =>
    `ed25519:${"A".repeat(42)}${"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[n]}`;
  const base = (over = {}) => ({
    GATEWAY_IDENTITY_ID: "alpha",
    GATEWAY_PEERS: JSON.stringify([
      {
        id: "beta",
        origin: "https://beta.example.dev",
        key: key(1),
        vouch: ["Beta-Org/Platform"],
      },
    ]),
    GATEWAY_BOARD_PEERS: JSON.stringify({
      ops: [{ peer: "beta", team: "Beta-Org/Platform" }],
    }),
    ...over,
  });

  test("a good setting is read into maps: names in lower case, the default ceiling, link on", () => {
    const s = parsePeerSettings(base());
    assert.deepEqual(s.problems, []);
    assert.equal(s.id, "alpha");
    const beta = s.peers.get("beta");
    assert.deepEqual(
      [
        beta!.origin,
        beta!.vouch,
        beta!.link,
        beta!.keys.length,
        beta!.keys[0]!.kid.length,
      ],
      ["https://beta.example.dev", ["beta-org/platform"], true, 1, 12],
    );
    assert.deepEqual(s.boards.get("ops"), [
      { peer: "beta", team: "beta-org/platform", can: DEFAULT_CAN, link: true },
    ]);
  });

  test("link: an entry's own value wins over the peer's, which wins over the default", () => {
    const peers = JSON.stringify([
      {
        id: "beta",
        origin: "https://beta.example.dev",
        key: key(1),
        link: false,
      },
    ]);
    const s = parsePeerSettings(
      base({
        GATEWAY_PEERS: peers,
        GATEWAY_BOARD_PEERS: JSON.stringify({
          a: [{ peer: "beta", team: "o/t" }],
          b: [{ peer: "beta", team: "o/t", link: true }],
        }),
      }),
    );
    assert.deepEqual(
      [s.boards.get("a")![0]!.link, s.boards.get("b")![0]!.link],
      [false, true],
    );
  });

  test("a malformed entry is named and dropped, never half-read", () => {
    const cases = [
      [
        { GATEWAY_IDENTITY_ID: "Alpha" },
        /GATEWAY_IDENTITY_ID "Alpha" is not a gateway name/,
      ],
      [{ GATEWAY_PEERS: "nope" }, /GATEWAY_PEERS is not JSON/],
      [{ GATEWAY_PEERS: "{}" }, /not a JSON list/],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "http://beta.example.dev", key: key() },
          ]),
        },
        /origin is not an https address/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "https://beta.example.dev/path", key: key() },
          ]),
        },
        /more than an origin/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "https://u:p@beta.example.dev", key: key() },
          ]),
        },
        /holds a login/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "https://beta.example.dev" },
          ]),
        },
        /key is one/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            {
              id: "beta",
              origin: "https://beta.example.dev",
              key: "ed25519:short",
            },
          ]),
        },
        /43 base64url/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            {
              id: "beta",
              origin: "https://beta.example.dev",
              key: [key(1), key(2), key(3)],
            },
          ]),
        },
        /list of two/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "alpha", origin: "https://beta.example.dev", key: key() },
          ]),
        },
        /is this gateway itself/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "https://b.example.dev", key: key(1) },
            { id: "beta", origin: "https://c.example.dev", key: key(2) },
          ]),
        },
        /listed twice/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "https://b.example.dev", key: key(1) },
            { id: "gamma", origin: "https://b.example.dev", key: key(2) },
          ]),
        },
        /origin https:\/\/b.example.dev is listed twice/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            { id: "beta", origin: "https://b.example.dev", key: key(1) },
            { id: "gamma", origin: "https://c.example.dev", key: key(1) },
          ]),
        },
        /already the key of another peer/,
      ],
      [
        {
          GATEWAY_PEERS: JSON.stringify([
            {
              id: "beta",
              origin: "https://b.example.dev",
              key: key(1),
              vouch: ["nope"],
            },
          ]),
        },
        /vouch is a list of org\/team-slug/,
      ],
      [
        {
          GATEWAY_BOARD_PEERS: JSON.stringify({
            ops: [{ peer: "ghost", team: "o/t" }],
          }),
        },
        /names a peer GATEWAY_PEERS does not hold/,
      ],
      [
        {
          GATEWAY_BOARD_PEERS: JSON.stringify({
            ops: [{ peer: "beta", team: "o" }],
          }),
        },
        /team is org\/team-slug/,
      ],
      [
        {
          GATEWAY_BOARD_PEERS: JSON.stringify({
            ops: [{ peer: "beta", team: "o/t", can: "*=manage" }],
          }),
        },
        /"manage" is not a permission/,
      ],
      [
        {
          GATEWAY_BOARD_PEERS: JSON.stringify({
            ops: [{ peer: "beta", team: "o/t", can: "*=all" }],
          }),
        },
        /"all" is not a permission/,
      ],
      [
        {
          GATEWAY_BOARD_PEERS: JSON.stringify({
            ops: [
              { peer: "beta", team: "o/t" },
              { peer: "beta", team: "O/T" },
            ],
          }),
        },
        /is listed twice/,
      ],
      [
        {
          GATEWAY_BOARD_PEERS: JSON.stringify({
            Ops: [{ peer: "beta", team: "o/t" }],
          }),
        },
        /"Ops" is not a board name/,
      ],
      [
        { GATEWAY_BOARD_PEERS: JSON.stringify({ ops: [] }) },
        /a list of 1 to 50 entries/,
      ],
    ] as [object, RegExp][];
    for (const [over, re] of cases) {
      const problems = peerProblems(base(over));
      assert.ok(
        problems.some((p) => re.test(p)),
        `${re}: ${JSON.stringify(problems)}`,
      );
    }
    const dropped = parsePeerSettings(
      base({
        GATEWAY_BOARD_PEERS: JSON.stringify({
          ops: [{ peer: "beta", team: "o/t", can: "*=manage" }],
        }),
      }),
    );
    assert.equal(
      dropped.boards.has("ops"),
      false,
      "an entry that asks for manage grants nothing",
    );
  });

  test("http is for this machine only", () => {
    for (const origin of ["http://127.0.0.1:8787", "http://localhost:8787"]) {
      assert.deepEqual(
        peerProblems(
          base({
            GATEWAY_PEERS: JSON.stringify([
              { id: "beta", origin, key: key(1) },
            ]),
            GATEWAY_BOARD_PEERS: "",
          }),
        ),
        [],
        origin,
      );
    }
    for (const origin of [
      "http://127.evil.example",
      "http://10.0.0.5:80",
      "http://beta.example.dev",
    ]) {
      assert.match(
        peerProblems(
          base({
            GATEWAY_PEERS: JSON.stringify([
              { id: "beta", origin, key: key(1) },
            ]),
          }),
        )[0]!,
        /not an https address/,
        origin,
      );
    }
  });

  test("the ceiling form: channels and read, post, react, label; manage, all and sync never", () => {
    assert.equal(canProblem("*=read,post,react,label"), null);
    assert.equal(canProblem("dev/=read,post;*=read"), null);
    for (const bad of [
      "",
      "*",
      "*=",
      "*=manage",
      "*=read,manage",
      "*=sync",
      "*=all",
      "=read",
      "*=read;;x",
    ])
      assert.notEqual(canProblem(bad), null, bad);
  });

  test("no setting at all is no peers and no problem", () => {
    const s = parsePeerSettings({});
    assert.deepEqual(
      [s.problems, s.peers.size, s.boards.size, s.id],
      [[], 0, 0, ""],
    );
  });
});

describe("the table of routes", () => {
  test("each declared route answers its group, its act and, for a board, the board", () => {
    assert.deepEqual(peerDecision("GET", "/peers/v1/hello"), {
      declared: true,
      group: "hello",
      act: "call",
      needs: [],
      board: null,
      write: false,
      path: "/peers/v1/hello",
    });
    assert.equal(
      (peerDecision("POST", "/peers/v1/membership") as { act?: string }).act,
      "membership",
    );
    assert.equal(peerDecision("GET", "/peers/v1/summary").group, "summary");
    const board = peerDecision("POST", "/peers/v1/b/ops/threads");
    assert.deepEqual(
      [
        board.group,
        (board as { board?: string | null }).board,
        (board as { write?: boolean }).write,
        (board as { needs?: unknown }).needs,
      ],
      ["board", "ops", true, ["sub", "team", "board"]],
    );
    assert.equal(
      (peerDecision("GET", "/peers/v1/b/ops") as { board?: string | null })
        .board,
      "ops",
    );
    const spelled = peerDecision("GET", "/peers//v1//b/ops/");
    assert.deepEqual(
      [
        spelled.declared,
        (spelled as { board?: string | null }).board,
        (spelled as { path?: string }).path,
      ],
      [true, "ops", "/peers/v1/b/ops"],
      "slashes are collapsed to one spelling, as everywhere else",
    );
  });

  test("a route that no entry declares is refused: a later route is closed to peers until someone decides", () => {
    const undeclared = [
      ["GET", "/peers/v1"],
      ["GET", "/peers/v1/"],
      ["GET", "/peers/v1/unknown"],
      ["DELETE", "/peers/v1/hello"],
      ["GET", "/peers/v1/membership"],
      ["POST", "/peers/v1/summary"],
      ["GET", "/peers/v1/deliver"],
      ["GET", "/peers/v1/b"],
      ["GET", "/peers/v1/b/Ops/threads"],
      ["GET", "/peers/v1/b/ops/x/frontends"],
      ["POST", "/peers/v1/b/ops/x/frontends/new"],
      ["GET", "/peers/v1/b/ops/x"],
      ["OPTIONS", "/peers/v1/b/ops/threads"],
      ["GET", "/peers/v1/b/ops/../other/threads"],
      ["GET", "/peers/v1/b/ops/%2e%2e/other"],
      ["GET", "/peers/v1/b/ops/..%2fother"],
      ["GET", "/peers/v1/b/ops%2fx/threads"],
      ["GET", "/peers/v1/b/ops/a\\b"],
      ["GET", "/auth/whoami"],
      ["GET", "/b/ops/threads"],
      ["GET", "/broker"],
      ["POST", "/hooks/anything"],
      ["GET", "/w/team/state"],
      ["POST", "/b"],
      ["GET", "/peers"],
    ];
    for (const [m, p] of undeclared)
      assert.equal(peerDecision(m!, p!).declared, false, `${m} ${p}`);
    assert.equal(
      PEER_ROUTES.length,
      4,
      "adding a route is a decision: this count and the cases above change with it",
    );
  });
});
