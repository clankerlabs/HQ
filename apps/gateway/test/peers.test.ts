// Gateways that talk to each other: a gateway's name and key, the peers it pins, the one table of routes a peer's token
// reaches (src/peers). Two real gateways (test/peers-kit.ts). This is a security boundary, so most of
// what is checked is what a peer can NOT do: a token for another audience, one that ended, one replayed, one signed by a key
// nobody pinned, a route no table declares, a person's token at a peer route and a peer's at a person's.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  asPeer,
  call,
  codeOf,
  gatewayPair,
  newIdentity,
  tokenOf,
} from "./peers-kit.ts";
import { identityProblem, admissionProblem } from "../src/server/settings.ts";
import { gateProblem } from "../src/shared/gate.ts";
import type { PeerIdentity } from "../src/peers/token.ts";

const NOW = () => Date.now();

describe("a gateway's name", () => {
  test("is public: its id, its origin and its public key (and no secret), and a gateway with no identity has none", async () => {
    const p = await gatewayPair();
    try {
      const r = await call(
        p.alphaUrl,
        null,
        "GET",
        "/.well-known/hq-gateway.json",
      );
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.data, {
        v: 1,
        id: "alpha",
        origin: p.alphaUrl,
        keys: [
          {
            kid: p.alphaId.identity.kid,
            alg: "Ed25519",
            x: p.alphaId.identity.x,
          },
        ],
      });
      assert.equal(r.text.includes("PRIVATE"), false);
      assert.equal(
        r.text.includes(
          p.alphaId.pem
            .replace(/-----[A-Z ]+-----/g, "")
            .replace(/\s+/g, "")
            .slice(0, 40),
        ),
        false,
        "no part of the private key",
      );
      assert.equal(
        r.data.keys[0]!.x,
        p.alphaId.identity.pin.slice("ed25519:".length),
        "the key a peer pins is this one",
      );
    } finally {
      await p.stop();
    }
  });

  test("a gateway without peers answers 404 on every peer route", async () => {
    const p = await gatewayPair();
    try {
      await p.restartAlpha({
        GATEWAY_PEERS: "",
        GATEWAY_BOARD_PEERS: "",
        GATEWAY_IDENTITY_ID: "",
      });
      const url = p.alphaUrl;
      assert.equal(
        codeOf(await call(url, null, "GET", "/.well-known/hq-gateway.json")),
        "no_identity",
      );
      const t = await p.token();
      assert.equal(
        codeOf(await asPeer(url, t, "GET", "/peers/v1/hello")),
        "no_peers",
      );
    } finally {
      await p.stop();
    }
  });
});

describe("the status of the peers", () => {
  test("a person of the gateway sees the peers, what each may use and what it last did; nobody else does", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      assert.equal(
        (await call(url, null, "GET", "/peers")).status,
        401,
        "nobody signed in",
      );
      const octo = await tokenOf(url, "octo");
      const r = await call(url, octo, "GET", "/peers");
      assert.equal(r.status, 200, r.text);
      assert.equal(r.data.id, "alpha");
      assert.equal(r.data.identity.key, p.alphaId.identity.pin);
      assert.deepEqual(
        r.data.peers.map((x: { id: unknown }) => x.id),
        ["beta"],
      );
      const beta = r.data.peers[0];
      assert.deepEqual(beta.keys, [p.betaId.identity.kid]);
      assert.deepEqual(beta.boards, [
        {
          board: "ops",
          team: "beta-org/platform",
          can: "*=read,post,react,label",
          link: true,
        },
      ]);
      assert.equal(r.text.includes("PRIVATE"), false);
      // A peer's token is not a person's.
      const t = await p.token();
      assert.equal((await asPeer(url, t, "GET", "/peers")).status, 401);
    } finally {
      await p.stop();
    }
  });

  test("the counters say what peers did: a good call, and each reason a token was refused", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      assert.equal(
        (await asPeer(url, await p.token(), "GET", "/peers/v1/hello")).status,
        200,
      );
      assert.equal(
        (
          await asPeer(
            url,
            await p.token({ aud: "gamma" }),
            "GET",
            "/peers/v1/hello",
          )
        ).status,
        401,
      );
      assert.equal(
        (
          await asPeer(
            url,
            await p.token({}, { now: NOW() - 120_000 }),
            "GET",
            "/peers/v1/hello",
          )
        ).status,
        401,
      );
      const octo = await tokenOf(url, "octo");
      const seen = (await call(url, octo, "GET", "/peers")).data.peers[0].seen;
      assert.equal(seen["in:ok"].n, 1);
      assert.equal(seen["in:wrong_audience"].n, 1);
      assert.equal(seen["in:expired"].n, 1);
      assert.ok(seen["in:ok"].at > Date.now() - 60_000);
    } finally {
      await p.stop();
    }
  });
});

describe("a peer's token", () => {
  test("hello: a good token is answered with this gateway's name and clock", async () => {
    const p = await gatewayPair();
    try {
      const r = await asPeer(
        p.alphaUrl,
        await p.token(),
        "GET",
        "/peers/v1/hello",
      );
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(
        [r.data.ok, r.data.id, r.data.peer],
        [true, "alpha", "beta"],
      );
      assert.ok(Math.abs(r.data.now - Date.now() / 1000) < 5);
    } finally {
      await p.stop();
    }
  });

  test("is refused, each with its reason: another audience, ended, from the future, an unpinned key, a forged claim, noise", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      const hello = (t: string) => asPeer(url, t, "GET", "/peers/v1/hello");
      const reason = async (t: string) => {
        const r = await hello(t);
        assert.equal(r.status, 401, `${r.status} ${r.text}`);
        return [codeOf(r), r.data.reason];
      };
      // A token made for a third gateway is useless here (and a token made for here is useless at a third).
      assert.deepEqual(await reason(await p.token({ aud: "gamma" })), [
        "peer_wrong_audience",
        "wrong_audience",
      ]);
      // Ended: the answer carries this gateway's clock.
      const old = await hello(await p.token({}, { now: NOW() - 90_000 }));
      assert.deepEqual(
        [old.status, old.data.reason, typeof old.data.now],
        [401, "expired", "number"],
      );
      const early = await hello(await p.token({}, { now: NOW() + 120_000 }));
      assert.deepEqual(
        [early.status, early.data.reason, typeof early.data.now],
        [401, "clock_skew", "number"],
      );
      assert.deepEqual(await reason(await p.token({}, { lifetimeS: 3600 })), [
        "peer_bad_lifetime",
        "bad_lifetime",
      ]);
      // A key nobody pinned, under the name of one that is pinned.
      const stranger = await newIdentity("beta");
      assert.deepEqual(
        await reason(
          await stranger.identity.sign({ aud: "alpha", act: "call" }),
        ),
        ["peer_unknown_key", "unknown_key"],
      );
      assert.deepEqual(
        await reason(
          await (
            await newIdentity("gamma")
          ).identity.sign({ aud: "alpha", act: "call" }),
        ),
        ["peer_unknown_issuer", "unknown_issuer"],
      );
      // Claims edited after signing.
      const [h, c, s] = (await p.token({ sub: "alice" })).split(".");
      const edited = Buffer.from(
        JSON.stringify({
          ...JSON.parse(Buffer.from(c, "base64url")),
          sub: "octo",
        }),
      ).toString("base64url");
      assert.deepEqual(await reason(`${h}.${edited}.${s}`), [
        "peer_bad_signature",
        "bad_signature",
      ]);
      // This is not a token at all.
      for (const noise of ["x", "a.b.c", "....", "A".repeat(5000)])
        assert.equal((await hello(noise)).status, 401, noise.slice(0, 10));
      // A token for one act at a route of another.
      assert.deepEqual(await reason(await p.token({ act: "deliver" })), [
        "peer_wrong_act",
        "wrong_act",
      ]);
      assert.deepEqual(await reason(await p.token({ act: "membership" })), [
        "peer_wrong_act",
        "wrong_act",
      ]);
    } finally {
      await p.stop();
    }
  });

  test("a person's token is no peer's, and a peer's token opens nothing outside /peers/v1", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      const octo = await tokenOf(url, "octo");
      // A person's Bearer at a peer route.
      assert.equal(
        codeOf(await call(url, octo, "GET", "/peers/v1/hello")),
        "peer_auth",
      );
      assert.equal(
        codeOf(await call(url, null, "GET", "/peers/v1/hello")),
        "peer_auth",
      );
      // A peer's token at every kind of route that identifies a person: nothing answers as if a person had called.
      const t = await p.token({
        sub: "alice",
        team: "beta-org/platform",
        board: "ops",
      });
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "ops" })).status,
        201,
      );
      for (const [m, path] of [
        ["GET", "/b"],
        ["GET", "/b/ops/messages?channel=dev"],
        ["POST", "/b/ops/messages"],
        ["GET", "/auth/whoami"],
        ["GET", "/auth/tokens"],
        ["POST", "/auth/agent-token"],
        ["GET", "/w/ops"],
        ["GET", "/w/ops/summary"],
        ["POST", "/broker/agent-token"],
        ["GET", "/connect"],
        ["POST", "/hooks/x/y"],
        ["GET", "/x/frontend-sessions"],
        ["GET", "/b/ops/x/frontends"],
      ]) {
        const r = await asPeer(
          url,
          t,
          m!,
          path!,
          m === "POST" ? {} : undefined,
        );
        // Whatever each route says to a caller it does not know (some answer 503 before they look: connect holds no key here), none serves one.
        assert.ok(
          r.status >= 400,
          `${m} ${path} must not answer a peer's token: ${r.status} ${r.text}`,
        );
        assert.equal(r.text.includes("messages") && r.status < 400, false);
      }
    } finally {
      await p.stop();
    }
  });

  test("a membership question is a few hundred bytes: a larger body is refused before it is read", async () => {
    const p = await gatewayPair({ vouch: [] });
    try {
      // alpha vouches for nothing to beta here, so only the size can be what refuses this.
      const t = await p.betaId.identity.sign(
        { aud: "alpha", act: "membership" },
        { lifetimeS: 60 },
      );
      const big = await asPeer(p.alphaUrl, t, "POST", "/peers/v1/membership", {
        login: "alice",
        team: "beta-org/platform",
        pad: "x".repeat(10_000),
      });
      assert.deepEqual([big.status, codeOf(big)], [413, "too_large"]);
    } finally {
      await p.stop();
    }
  });

  test("only the declared routes answer, and a path that could be read two ways answers none", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      const t = await p.token({
        sub: "alice",
        team: "beta-org/platform",
        board: "ops",
      });
      for (const [m, path] of [
        ["GET", "/peers/v1"],
        ["GET", "/peers/v1/"],
        ["GET", "/peers/v1/unknown"],
        ["DELETE", "/peers/v1/hello"],
        ["GET", "/peers/v1/membership"],
        ["POST", "/peers/v1/summary"],
        ["GET", "/peers/v1/deliver"],
        ["GET", "/peers/v1/b"],
        ["GET", "/peers/v1/b/ops/x/frontends"],
        ["POST", "/peers/v1/b/ops/x/frontends"],
        ["GET", "/peers/v1/b/ops/%2e%2e/x"],
        ["GET", "/peers/v1/b/ops%2f..%2fother/messages"],
      ]) {
        const r = await asPeer(
          url,
          t,
          m!,
          path!,
          m === "POST" ? {} : undefined,
        );
        assert.equal(r.status, 403, `${m} ${path}: ${r.status} ${r.text}`);
        // The URL's own parser reads `%2e%2e` as `..` before this server sees the path: that names another board than the token's.
        assert.ok(
          ["peer_scope", "peer_wrong_board"].includes(codeOf(r)),
          `${m} ${path}: ${codeOf(r)}`,
        );
        if (!/%2e%2e/i.test(path!))
          assert.equal(codeOf(r), "peer_scope", `${m} ${path}`);
      }
      const octo = await tokenOf(url, "octo");
      assert.equal(
        (await call(url, octo, "GET", "/peers")).data.peers[0].seen[
          "in:route_not_declared"
        ].n >= 10,
        true,
        "each is counted",
      );
    } finally {
      await p.stop();
    }
  });

  test("a write is accepted once: the same token again is a replay, a read is not tracked", async () => {
    const p = await gatewayPair();
    try {
      const url = p.alphaUrl;
      const octo = await tokenOf(url, "octo");
      assert.equal(
        (await call(url, octo, "POST", "/b", { name: "ops" })).status,
        201,
      );
      const write = await p.token({
        sub: "alice",
        team: "beta-org/platform",
        board: "ops",
      });
      const first = await asPeer(
        url,
        write,
        "POST",
        "/peers/v1/b/ops/messages",
        { channel: "dev", text: "hello from beta" },
      );
      assert.equal(first.status, 201, first.text);
      const again = await asPeer(
        url,
        write,
        "POST",
        "/peers/v1/b/ops/messages",
        { channel: "dev", text: "hello from beta" },
      );
      assert.deepEqual(
        [again.status, codeOf(again), again.data.reason],
        [401, "peer_replayed", "replayed"],
      );
      assert.equal(
        (await call(url, octo, "GET", "/b/ops/messages?channel=dev")).data
          .messages.length,
        1,
        "posted once",
      );
      // The same token at a read, any number of times.
      const read = await p.token({
        sub: "alice",
        team: "beta-org/platform",
        board: "ops",
      });
      for (let i = 0; i < 3; i++)
        assert.equal(
          (
            await asPeer(
              url,
              read,
              "GET",
              "/peers/v1/b/ops/messages?channel=dev",
            )
          ).status,
          200,
        );
    } finally {
      await p.stop();
    }
  });

  test("the key a peer holds is not the key of another peer: a token under one name, signed by the other, is refused", async () => {
    const p = await gatewayPair();
    try {
      // Alpha pins beta and a second peer, gamma, whose key is its own.
      const gamma = await newIdentity("gamma");
      const peers = JSON.stringify([
        { id: "beta", origin: p.beta.url, key: p.betaId.identity.pin },
        {
          id: "gamma",
          origin: "https://gamma.example.dev",
          key: gamma.identity.pin,
        },
      ]);
      await p.restartAlpha({ GATEWAY_PEERS: peers });
      const url = p.alphaUrl;
      assert.equal(
        (
          await asPeer(
            url,
            await gamma.identity.sign({ aud: "alpha", act: "call" }),
            "GET",
            "/peers/v1/hello",
          )
        ).status,
        200,
      );
      // Gamma's token with beta's name on it (and the other way round): the signature is the other's.
      const swap = async (
        signer: { pem: string; identity: PeerIdentity },
        name: string,
      ) => {
        const [h, c, s] = (
          await signer.identity.sign({ aud: "alpha", act: "call" })
        ).split(".");
        const claims = {
          ...JSON.parse(Buffer.from(c, "base64url")),
          iss: name,
        };
        return `${h}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${s}`;
      };
      assert.equal(
        codeOf(
          await asPeer(
            url,
            await swap(gamma, "beta"),
            "GET",
            "/peers/v1/hello",
          ),
        ),
        "peer_unknown_key",
      );
      assert.equal(
        codeOf(
          await asPeer(
            url,
            await swap(p.betaId, "gamma"),
            "GET",
            "/peers/v1/hello",
          ),
        ),
        "peer_unknown_key",
      );
      // And a board that lists beta's team does not list gamma's: a valid token of gamma reaches nothing there.
      const octo = await tokenOf(url, "octo");
      await call(url, octo, "POST", "/b", { name: "ops" });
      const g = await gamma.identity.sign({
        aud: "alpha",
        act: "call",
        sub: "alice",
        team: "beta-org/platform",
        board: "ops",
      });
      assert.equal(
        codeOf(
          await asPeer(url, g, "GET", "/peers/v1/b/ops/messages?channel=dev"),
        ),
        "peer_board_not_listed",
      );
    } finally {
      await p.stop();
    }
  });

  test("two pinned keys while one is replaced: both are accepted, the one the pin dropped is not", async () => {
    const p = await gatewayPair();
    try {
      const next = await newIdentity("beta");
      await p.restartAlpha({
        GATEWAY_PEERS: JSON.stringify([
          {
            id: "beta",
            origin: p.beta.url,
            key: [p.betaId.identity.pin, next.identity.pin],
          },
        ]),
      });
      assert.equal(
        (await asPeer(p.alphaUrl, await p.token(), "GET", "/peers/v1/hello"))
          .status,
        200,
        "the old key",
      );
      assert.equal(
        (
          await asPeer(
            p.alphaUrl,
            await next.identity.sign({ aud: "alpha", act: "call" }),
            "GET",
            "/peers/v1/hello",
          )
        ).status,
        200,
        "the new key",
      );
      await p.restartAlpha({
        GATEWAY_PEERS: JSON.stringify([
          { id: "beta", origin: p.beta.url, key: next.identity.pin },
        ]),
      });
      assert.equal(
        codeOf(
          await asPeer(p.alphaUrl, await p.token(), "GET", "/peers/v1/hello"),
        ),
        "peer_unknown_key",
        "the old key, once dropped",
      );
      assert.equal(
        (
          await asPeer(
            p.alphaUrl,
            await next.identity.sign({ aud: "alpha", act: "call" }),
            "GET",
            "/peers/v1/hello",
          )
        ).status,
        200,
      );
    } finally {
      await p.stop();
    }
  });

  test("a refusal is logged with its reason and never with the token or the key", async () => {
    const p = await gatewayPair();
    try {
      const bad = await p.token({ aud: "gamma" });
      await asPeer(p.alphaUrl, bad, "GET", "/peers/v1/hello");
      await asPeer(
        p.alphaUrl,
        await p.token({
          sub: "alice",
          team: "beta-org/platform",
          board: "ops",
        }),
        "GET",
        "/peers/v1/nowhere",
      );
      const log = p.alpha.log;
      assert.match(
        log,
        /"event":"peer.refused","peer":"beta","reason":"wrong_audience"/,
      );
      assert.match(log, /"reason":"route_not_declared"/);
      for (const secret of [
        bad,
        bad.split(".")[2],
        p.alphaId.pem,
        p.alphaId.pem
          .replace(/-----[A-Z ]+-----/g, "")
          .replace(/\s+/g, "")
          .slice(10, 50),
        p.betaId.pem
          .replace(/-----[A-Z ]+-----/g, "")
          .replace(/\s+/g, "")
          .slice(10, 50),
      ]) {
        assert.equal(log.includes(secret!), false, "a secret is in the log");
        assert.equal(
          p.beta.log.includes(secret!),
          false,
          "a secret is in the log",
        );
      }
    } finally {
      await p.stop();
    }
  });
});

describe("the settings are checked before the server starts", () => {
  const key = (n: number) => `ed25519:${"A".repeat(42)}${"BCDEFGH"[n]}`;
  const good = {
    GATEWAY_GITHUB_ORG: "acme",
    GATEWAY_IDENTITY_ID: "alpha",
    GATEWAY_PEERS: JSON.stringify([
      { id: "beta", origin: "https://beta.example.dev", key: key(0) },
    ]),
  };

  test("a malformed peer is named, never dropped; peers need sign-in, a name and a key", async () => {
    assert.equal(gateProblem(good), null);
    assert.match(
      gateProblem({
        ...good,
        GATEWAY_PEERS: JSON.stringify([
          { id: "beta", origin: "http://beta.example.dev", key: key(0) },
        ]),
      })!,
      /GATEWAY_PEERS entry 1 \(beta\): origin is not an https address/,
    );
    assert.match(
      gateProblem({
        ...good,
        GATEWAY_BOARD_PEERS: JSON.stringify({
          ops: [{ peer: "beta", team: "x/y", can: "*=manage" }],
        }),
      })!,
      /"manage" is not a permission/,
    );
    assert.match(
      admissionProblem({ github: { GATEWAY_PEERS: good.GATEWAY_PEERS } })!,
      /need GitHub sign-in/,
    );
    const { pem } = await newIdentity("alpha");
    assert.equal(
      identityProblem({ github: good, secrets: { GATEWAY_IDENTITY_KEY: pem } }),
      null,
    );
    assert.match(
      identityProblem({ github: good, secrets: {} })!,
      /needs GATEWAY_IDENTITY_KEY/,
    );
    assert.match(
      identityProblem({
        github: { ...good, GATEWAY_IDENTITY_ID: "" },
        secrets: { GATEWAY_IDENTITY_KEY: pem },
      })!,
      /needs GATEWAY_IDENTITY_ID/,
    );
    assert.match(
      identityProblem({
        github: good,
        secrets: { GATEWAY_IDENTITY_KEY: "nope" },
      })!,
      /not a private key in PEM form/,
    );
    const { generateKeyPairSync } = await import("node:crypto");
    const rsa = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    }).privateKey.export({ type: "pkcs8", format: "pem" });
    assert.match(
      identityProblem({
        github: good,
        secrets: { GATEWAY_IDENTITY_KEY: String(rsa) },
      })!,
      /not an Ed25519 private key/,
    );
    assert.equal(
      identityProblem({ github: { GATEWAY_GITHUB_ORG: "acme" }, secrets: {} }),
      null,
      "no peers, nothing to check",
    );
    // The message never carries the key.
    assert.equal(
      String(
        identityProblem({
          github: good,
          secrets: { GATEWAY_IDENTITY_KEY: "secret-text-1234" },
        }),
      ).includes("secret-text-1234"),
      false,
    );
  });
});
