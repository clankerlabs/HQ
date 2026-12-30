import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../../src/cli.js";
import { tokenCheck } from "../../src/infra/token-check.js";
import { accountObjects } from "../../src/infra/state.js";
import { cloudflareFake } from "./cloudflare-fake.js";

/**
 * `orchestrator infra token-check`: the state token must be the one for the
 * account the repository's state is in, and no wider. The Cloudflare API is
 * faked; no run touches the network.
 */
const CONFIG = path.join(__dirname, "fixtures", "orchestrator.config.ts");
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
    expect(r.ok).toBe(true);
    expect(r.account).toBe(A);
    expect(r.checks.map((c) => [c.name, c.state])).toEqual([
      ["declared", "ok"],
      ["account", "ok"],
      ["bucket", "ok"],
    ]);
  });

  it("refuses a repository pointing at an account that is not the runner's token's, naming both and never the token", async () => {
    const f = cloudflareFake({ accounts: [A], buckets: BUCKETS });
    const r = await check(f, { declared: B, runner: A });
    expect(r.ok).toBe(false);
    expect(r.checks).toHaveLength(1);
    const text = JSON.stringify(r);
    expect(text).toContain(A);
    expect(text).toContain(B);
    expect(text).toContain("trust boundary");
    expect(text).not.toContain(TOKEN);
    // refused before anything was asked of Cloudflare
    expect(f.calls).toEqual([]);
  });

  it("refuses a token that opens a different account, and reads no bucket with it", async () => {
    const f = cloudflareFake({ accounts: [B], buckets: BUCKETS });
    const r = await check(f);
    expect(r.ok).toBe(false);
    expect(r.checks.map((c) => [c.name, c.state])).toEqual([
      ["declared", "ok"],
      ["account", "fail"],
    ]);
    expect(r.checks[1]!.detail).toContain(B);
    expect(r.checks[1]!.detail).toContain(A);
    expect(f.calls.every((c) => !c.url.includes("/objects"))).toBe(true);
  });

  it("refuses a token wider than one account", async () => {
    const r = await check(
      cloudflareFake({ accounts: [A, B], buckets: BUCKETS }),
    );
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.name === "account")).toMatchObject({
      state: "fail",
    });
    expect(r.checks.find((c) => c.name === "account")!.detail).toContain(
      "opens 2 accounts",
    );
  });

  it("a token that cannot list accounts is a warning when it reads the bucket, a failure when it cannot", async () => {
    const warned = await check(
      cloudflareFake({ accounts: 403, buckets: BUCKETS }),
    );
    expect(warned.ok).toBe(true);
    expect(warned.checks.map((c) => c.state)).toEqual(["ok", "warn", "ok"]);
    const refused = await check(
      cloudflareFake({ accounts: [A], buckets: BUCKETS, forbidden: [A] }),
    );
    expect(refused.ok).toBe(false);
    const bucket = refused.checks.find((c) => c.name === "bucket")!;
    expect(bucket.state).toBe("fail");
    expect(bucket.detail).toContain("HTTP 403");
    expect(JSON.stringify(refused)).not.toContain(TOKEN);
  });
});

describe("orchestrator infra token-check", () => {
  const env = {
    REPLICATOR_STATE_TOKEN: TOKEN,
    ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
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
    expect(r.code).toBe(0);
    expect(r.out).toContain("fixture-app/staging: the state token matches");
    expect(r.out).not.toContain(TOKEN);
  });

  it("exits 1 when the runner's account is not the config's, with the reason", async () => {
    const r = await cli(cloudflareFake({ accounts: [B], buckets: {} }), {
      ORCHESTRATOR_STATE_ACCOUNT: B,
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAIL declared");
    expect(r.out).toContain(`state.accountId is ${A}`);
    expect(r.out).toContain(B);
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it("exits 1 for a token of another account", async () => {
    const r = await cli(cloudflareFake({ accounts: [B], buckets: {} }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAIL account");
  });

  it("--json prints the report; a missing token is a usage error; an unknown stage is refused", async () => {
    const f = cloudflareFake({ accounts: [A], buckets: BUCKETS });
    const j = JSON.parse((await cli(f, {}, ["--json"])).out) as {
      ok: boolean;
      account: string;
    };
    expect(j).toMatchObject({ ok: true, account: A });
    const none = await cli(f, { REPLICATOR_STATE_TOKEN: undefined });
    expect(none.code).toBe(2);
    expect(none.err).toContain("REPLICATOR_STATE_TOKEN");
    const errors: string[] = [];
    expect(
      await run(
        ["infra", "token-check", "--config", CONFIG, "--stage", "nope"],
        {
          out: () => undefined,
          err: (s) => errors.push(s),
          env,
          fetch: f.fetch,
        },
      ),
    ).toBe(1);
    expect(errors.join("\n")).toMatch(/no stage `nope`/);
  });
});
