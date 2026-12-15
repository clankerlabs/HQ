import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../../src/cli.js";
import { initRepo } from "../../src/init.js";
import type { SstRunner } from "../../src/infra/driver.js";
import { planDigest } from "../../src/infra/plan-digest.js";

/**
 * Apply what was reviewed: `infra diff` prints the digest of its steps and
 * `infra deploy --approve <digest>` applies only a plan that still has it. The
 * binary is a fake: which commands ran is what the tests read.
 */
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const URN = "urn:pulumi:staging::shop::cloudflare:index/r2Bucket:R2Bucket";

const STEPS = [
  {
    op: "create",
    type: "cloudflare:index/r2Bucket:R2Bucket",
    urn: `${URN}::assets`,
  },
  {
    op: "update",
    type: "cloudflare:index/workersScript:WorkersScript",
    urn: "urn:pulumi:staging::shop::cloudflare:index/workersScript:WorkersScript::api",
    diffs: ["bindings"],
  },
];
const DIGEST = planDigest(STEPS, { stage: "staging", app: "shop" });

function harness(steps: unknown[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reviewed-"));
  const r = initRepo({
    dir,
    name: "shop",
    zone: "acme.dev",
    account: ACCOUNT,
    ref: "a".repeat(40),
    profile: "static-site",
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  const calls: string[] = [];
  const runner: SstRunner = async (args) => {
    calls.push(args.join(" "));
    return {
      code: 0,
      stderr: "",
      stdout: args[0] === "diff" ? JSON.stringify(steps) : "",
    };
  };
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {
      REPLICATOR_STATE_TOKEN: "token-value",
      ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
      ORCHESTRATOR_WORKDIR: fs.mkdtempSync(path.join(os.tmpdir(), "wd-")),
    },
    infraRun: runner,
    // The outputs are published to the state account: an accepting fake of it.
    fetch: (async () =>
      new Response(JSON.stringify({ success: true, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch,
  };
  const cfg = path.join(dir, "orchestrator.config.ts");
  const verb = (...argv: string[]) =>
    run(["infra", ...argv, "--config", cfg, "--stage", "staging"], io);
  return { calls, out, err, verb };
}

describe("infra diff prints the digest of its plan", () => {
  it("as the last line, after the summary", async () => {
    const h = harness(STEPS);
    expect(await h.verb("diff")).toBe(0);
    expect(h.out.at(-2)).toBe("shop/staging: 2 step(s), policy ok");
    expect(h.out.at(-1)).toBe(`plan digest: ${DIGEST}`);
  });

  it("is the same on every run of the same plan", async () => {
    const a = harness(STEPS);
    const b = harness(STEPS);
    await a.verb("diff");
    await b.verb("diff");
    expect(a.out.at(-1)).toBe(b.out.at(-1));
  });

  it("is not printed when the policy refuses the diff", async () => {
    const h = harness([
      {
        op: "delete",
        type: "cloudflare:index/r2Bucket:R2Bucket",
        urn: `${URN}::assets`,
      },
    ]);
    expect(await h.verb("diff")).toBe(1);
    expect(h.out.join("\n")).not.toContain("plan digest");
  });
});

describe("infra deploy --approve", () => {
  it("applies nothing and exits 1 when the plan is not the approved one", async () => {
    const h = harness(STEPS);
    expect(await h.verb("deploy", "--approve", "0123456789abcdef")).toBe(1);
    expect(h.calls.filter((c) => c.startsWith("deploy"))).toEqual([]);
    const text = h.err.join("\n");
    expect(text).toContain(
      `error: the plan changed since it was approved (approved 0123456789abcdef, now ${DIGEST})`,
    );
    expect(text).toContain("create cloudflare:index/r2Bucket:R2Bucket assets");
  });

  it("applies the plan whose digest it was given", async () => {
    const h = harness(STEPS);
    expect(await h.verb("deploy", "--approve", DIGEST)).toBe(0);
    expect(h.calls.filter((c) => c.startsWith("deploy"))).toHaveLength(1);
  });

  it("applies as before without it", async () => {
    const h = harness(STEPS);
    expect(await h.verb("deploy")).toBe(0);
    expect(h.calls.filter((c) => c.startsWith("deploy"))).toHaveLength(1);
  });

  it("refuses a stale digest for an empty plan too", async () => {
    const h = harness([]);
    expect(await h.verb("deploy", "--approve", DIGEST)).toBe(1);
    expect(h.calls.filter((c) => c.startsWith("deploy"))).toEqual([]);
    expect(h.err.join("\n")).toContain("no steps");
  });

  it("is an option of deploy alone", async () => {
    for (const verb of ["diff", "remove", "drift"]) {
      const h = harness(STEPS);
      expect(await h.verb(verb, "--approve", DIGEST)).not.toBe(0);
      expect(h.calls).toEqual([]);
      expect(h.err.join("\n")).toContain("approve");
    }
  });
});
