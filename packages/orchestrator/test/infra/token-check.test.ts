import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../../src/cli.ts";
import { tokenCheck } from "../../src/infra/token-check.ts";
import { accountObjects } from "../../src/infra/state.ts";
import { cloudflareFake } from "./cloudflare-fake.ts";

/**
 * `orchestrator infra token-check`: the state token must be the one for the
 * account the repository's state is in, and no wider. The Cloudflare API is
 * faked; no run touches the network.
 */
const CONFIG = path.join(
  import.meta.dirname,
  "fixtures",
  "orchestrator.config.ts",
);
const A = "1234567890abcdef1234567890abcdef";
const B = "11111111111111111111111111111111";
const TOKEN = "state-token-value-123";
const BUCKETS = {
  [A]: [
    {
      key: "app/fixture-app/staging.json",
      last_modified: "2026-11-01T00:00:00Z",
    },
  ],
};

const check = (
  f: ReturnType<typeof cloudflareFake>,
  over: { declared?: string; runner?: string } = {},
) =>
  tokenCheck({
    app: "fixture-app",
    stage: "staging",
    declared: over.declared ?? A,
    runner: over.runner,
    token: TOKEN,
    objects: (accountId) => accountObjects(accountId, TOKEN, f.fetch),
    fetch: f.fetch,
  });

describe("tokenCheck", () => {
  it("passes for a token of exactly the declared account that reads its bucket", async () => {
    const r = await check(cloudflareFake({ accounts: [A], buckets: BUCKETS }), {
      runner: A,
    });
    assert.equal(r.ok, true);
    assert.equal(r.account, A);
    assert.deepEqual(
      r.checks.map((c) => [c.name, c.state]),
      [
        ["declared", "ok"],
        ["account", "ok"],
        ["bucket", "ok"],
      ],
    );
  });

  it("refuses a repository pointing at an account that is not the runner's token's, naming both and never the token", async () => {
    const f = cloudflareFake({ accounts: [A], buckets: BUCKETS });
    const r = await check(f, { declared: B, runner: A });
    assert.equal(r.ok, false);
    assert.equal(r.checks.length, 1);
    const text = JSON.stringify(r);
    assert.ok(text.includes(A), text);
    assert.ok(text.includes(B), text);
    assert.ok(text.includes("trust boundary"), text);
    assert.ok(!text.includes(TOKEN), text);
    // refused before anything was asked of Cloudflare
    assert.deepEqual(f.calls, []);
  });

  it("refuses a token that opens a different account, and reads no bucket with it", async () => {
    const f = cloudflareFake({ accounts: [B], buckets: BUCKETS });
    const r = await check(f);
    assert.equal(r.ok, false);
    assert.deepEqual(
      r.checks.map((c) => [c.name, c.state]),
      [
        ["declared", "ok"],
        ["account", "fail"],
      ],
    );
    assert.ok(r.checks[1]!.detail.includes(B));
    assert.ok(r.checks[1]!.detail.includes(A));
    assert.equal(
      f.calls.every((c) => !c.url.includes("/objects")),
      true,
    );
  });

  it("refuses a token wider than one account", async () => {
    const r = await check(
      cloudflareFake({ accounts: [A, B], buckets: BUCKETS }),
    );
    assert.equal(r.ok, false);
    assertParts(
      r.checks.find((c) => c.name === "account"),
      {
        state: "fail",
      },
    );
    assert.ok(
      r.checks
        .find((c) => c.name === "account")!
        .detail.includes("opens 2 accounts"),
    );
  });

  it("a token that cannot list accounts is a warning when it reads the bucket, a failure when it cannot", async () => {
    const warned = await check(
      cloudflareFake({ accounts: 403, buckets: BUCKETS }),
    );
    assert.equal(warned.ok, true);
    assert.deepEqual(
      warned.checks.map((c) => c.state),
      ["ok", "warn", "ok"],
    );
    const refused = await check(
      cloudflareFake({ accounts: [A], buckets: BUCKETS, forbidden: [A] }),
    );
    assert.equal(refused.ok, false);
    const bucket = refused.checks.find((c) => c.name === "bucket")!;
    assert.equal(bucket.state, "fail");
    assert.ok(bucket.detail.includes("HTTP 403"), bucket.detail);
    assert.ok(!JSON.stringify(refused).includes(TOKEN));
  });
});

describe("orchestrator infra token-check", () => {
  const env = {
    REPLICATOR_STATE_TOKEN: TOKEN,
    ORCHESTRATOR_WORKDIR: tempDir("wd-"),
  };
  const cli = async (
    f: ReturnType<typeof cloudflareFake>,
    over: Record<string, string | undefined> = {},
    extra: string[] = [],
  ) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      [
        "infra",
        "token-check",
        "--config",
        CONFIG,
        "--stage",
        "staging",
        ...extra,
      ],
      {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        env: { ...env, ...over },
        fetch: f.fetch,
      },
    );
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("exits 0 and says the token matches", async () => {
    const r = await cli(cloudflareFake({ accounts: [A], buckets: BUCKETS }), {
      ORCHESTRATOR_STATE_ACCOUNT: A,
    });
    assert.equal(r.code, 0);
    assert.ok(
      r.out.includes("fixture-app/staging: the state token matches"),
      r.out,
    );
    assert.ok(!r.out.includes(TOKEN), r.out);
  });

  it("exits 1 when the runner's account is not the config's, with the reason", async () => {
    const r = await cli(cloudflareFake({ accounts: [B], buckets: {} }), {
      ORCHESTRATOR_STATE_ACCOUNT: B,
    });
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("FAIL declared"), r.out);
    assert.ok(r.out.includes(`state.accountId is ${A}`), r.out);
    assert.ok(r.out.includes(B), r.out);
    assert.ok(!(r.out + r.err).includes(TOKEN));
  });

  it("exits 1 for a token of another account", async () => {
    const r = await cli(cloudflareFake({ accounts: [B], buckets: {} }));
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("FAIL account"), r.out);
  });

  it("--json prints the report; a missing token is a usage error; an unknown stage is refused", async () => {
    const f = cloudflareFake({ accounts: [A], buckets: BUCKETS });
    const j = JSON.parse((await cli(f, {}, ["--json"])).out) as {
      ok: boolean;
      account: string;
    };
    assertParts(j, { ok: true, account: A });
    const none = await cli(f, { REPLICATOR_STATE_TOKEN: undefined });
    assert.equal(none.code, 2);
    assert.ok(none.err.includes("REPLICATOR_STATE_TOKEN"), none.err);
    const errors: string[] = [];
    assert.equal(
      await run(
        ["infra", "token-check", "--config", CONFIG, "--stage", "nope"],
        {
          out: () => undefined,
          err: (s) => errors.push(s),
          env,
          fetch: f.fetch,
        },
      ),
      1,
    );
    assert.match(errors.join("\n"), /no stage `nope`/);
  });
});
