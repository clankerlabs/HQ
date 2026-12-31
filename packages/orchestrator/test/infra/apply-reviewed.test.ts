import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../../src/cli.ts";
import { initRepo } from "../../src/init/init.ts";
import { planDigest } from "../../src/infra/plan-digest.ts";
import { fakeInfra, previewed } from "../helpers/fake-infra.ts";

/**
 * Apply what was reviewed: `infra diff` prints the digest of its steps and
 * `infra deploy --approve <digest>` applies only a plan that still has it. The
 * program is a fake: which commands ran is what the tests read.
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

function harness(steps: Parameters<typeof previewed>[0]) {
  const dir = tempDir("reviewed-");
  const r = initRepo({
    dir,
    name: "shop",
    zone: "acme.dev",
    account: ACCOUNT,
    ref: "a".repeat(40),
    profile: "static-site",
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  const { io: infra, calls: ran } = fakeInfra({
    answer: (c) => (c.args[0] === "preview" ? previewed(steps) : undefined),
  });
  const calls = {
    all: () => ran.map((c) => c.args.join(" ")),
    applied: () => ran.filter((c) => c.args[0] === "up"),
  };
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {
      REPLICATOR_STATE_TOKEN: "token-value",
      ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT,
      ORCHESTRATOR_WORKDIR: tempDir("wd-"),
    },
    infra,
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
    assert.equal(await h.verb("diff"), 0);
    assert.equal(h.out.at(-2), "shop/staging: 2 step(s), policy ok");
    assert.equal(h.out.at(-1), `plan digest: ${DIGEST}`);
  });

  it("is the same on every run of the same plan", async () => {
    const a = harness(STEPS);
    const b = harness(STEPS);
    await a.verb("diff");
    await b.verb("diff");
    assert.equal(a.out.at(-1), b.out.at(-1));
  });

  it("is not printed when the policy refuses the diff", async () => {
    const h = harness([
      {
        op: "delete",
        type: "cloudflare:index/r2Bucket:R2Bucket",
        urn: `${URN}::assets`,
      },
    ]);
    assert.equal(await h.verb("diff"), 1);
    assert.ok(!h.out.join("\n").includes("plan digest"));
  });
});

describe("infra deploy --approve", () => {
  it("applies nothing and exits 1 when the plan is not the approved one", async () => {
    const h = harness(STEPS);
    assert.equal(await h.verb("deploy", "--approve", "0123456789abcdef"), 1);
    assert.deepEqual(h.calls.applied(), []);
    const text = h.err.join("\n");
    assert.ok(
      text.includes(
        `error: the plan changed since it was approved (approved 0123456789abcdef, now ${DIGEST})`,
      ),
      text,
    );
    assert.ok(
      text.includes("create cloudflare:index/r2Bucket:R2Bucket assets"),
      text,
    );
  });

  it("applies the plan whose digest it was given", async () => {
    const h = harness(STEPS);
    assert.equal(await h.verb("deploy", "--approve", DIGEST), 0);
    assert.equal(h.calls.applied().length, 1);
  });

  it("applies as before without it", async () => {
    const h = harness(STEPS);
    assert.equal(await h.verb("deploy"), 0);
    assert.equal(h.calls.applied().length, 1);
  });

  it("refuses a stale digest for an empty plan too", async () => {
    const h = harness([]);
    assert.equal(await h.verb("deploy", "--approve", DIGEST), 1);
    assert.deepEqual(h.calls.applied(), []);
    assert.ok(h.err.join("\n").includes("no steps"));
  });

  it("is an option of deploy alone", async () => {
    for (const verb of ["diff", "remove", "drift"]) {
      const h = harness(STEPS);
      assert.notEqual(await h.verb(verb, "--approve", DIGEST), 0);
      assert.deepEqual(h.calls.all(), []);
      assert.ok(h.err.join("\n").includes("approve"));
    }
  });
});
