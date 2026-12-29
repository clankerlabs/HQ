import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../../src/cli.js";
import { initRepo } from "../../src/init.js";
import type { SstRunner } from "../../src/infra/driver.js";
import {
  infraDriftMachine,
  infraPlanMachine,
  infraRemoveMachine,
} from "../../src/infra/infra.machine.js";
import { expectTable } from "../../src/machine/machine-test.js";

const no = { refused: "no-transition" } as const;
const guard = { refused: "guard-refused" } as const;

describe("the infra plan machine", () => {
  const none = {
    secrets_held: no,
    secrets_missing: no,
    diff_read: no,
    report: no,
    approve: no,
    refuse_policy: no,
    refuse_plan: no,
    deploy: no,
    check_outputs: no,
    publish: no,
    finish: no,
  } as const;

  it("decides every pair", () => {
    const decided = expectTable(infraPlanMachine, {
      opened: {
        ...none,
        secrets_held: { to: "preflighted" },
        secrets_missing: { to: "refused" },
      },
      preflighted: { ...none, diff_read: { to: "planned" } },
      planned: {
        ...none,
        report: [
          { to: "reported", ctx: { violations: 0 } },
          { ...guard, ctx: { violations: 2 } },
          // A verdict nobody counted is not a clean one.
          { ...guard, ctx: {} },
        ],
        approve: [
          { to: "approved", ctx: { violations: 0, planMatches: true } },
          // A deploy never runs past the policy ...
          { ...guard, ctx: { violations: 1, planMatches: true } },
          // ... or past the plan a person reviewed.
          { ...guard, ctx: { violations: 0, planMatches: false } },
          { ...guard, ctx: { violations: 0 } },
        ],
        refuse_policy: [
          { to: "refused", ctx: { violations: 1 } },
          { ...guard, ctx: { violations: 0 } },
        ],
        refuse_plan: [
          { to: "refused", ctx: { violations: 0, planMatches: false } },
          { ...guard, ctx: { violations: 0, planMatches: true } },
          { ...guard, ctx: { violations: 3, planMatches: false } },
        ],
      },
      reported: none,
      // Nothing is applied before the plan is approved: `deploy` is only here.
      approved: { ...none, deploy: { to: "applied", effects: ["deploy"] } },
      applied: { ...none, check_outputs: { to: "checked" } },
      // Outputs are published only once they held no credential.
      checked: { ...none, publish: { to: "published", effects: ["publish"] } },
      published: { ...none, finish: { to: "finished" } },
      finished: none,
      refused: none,
    });
    expect(decided).toBe(10 * 11);
  });

  it("cannot reach a deploy, or a publish, any other way than through the policy and the check", () => {
    const into = (target: string): string[] =>
      infraPlanMachine.stateNames.filter((s) =>
        Object.values(infraPlanMachine.spec.states[s].on ?? {}).some((t) =>
          (Array.isArray(t) ? t : [t]).some((x) => x.to === target),
        ),
      );
    expect(into("applied")).toEqual(["approved"]);
    expect(into("published")).toEqual(["checked"]);
    expect(into("approved")).toEqual(["planned"]);
  });
});

describe("the infra remove machine", () => {
  const none = {
    authorize: no,
    refuse: no,
    refresh: no,
    release: no,
    empty: no,
    remove: no,
    verify: no,
    forget: no,
  } as const;
  const confirmed = { confirmed: true, kept: 0 } as const;
  const untyped = { confirmed: false, kept: 0 } as const;
  const keptByPolicy = { confirmed: true, kept: 1 } as const;

  it("decides every pair", () => {
    const decided = expectTable(infraRemoveMachine, {
      requested: {
        ...none,
        authorize: [
          { to: "authorized", ctx: confirmed },
          { ...guard, ctx: untyped },
          // What the caller types does not lift the organisation's rule.
          { ...guard, ctx: keptByPolicy },
        ],
        refuse: [
          { to: "refused", ctx: untyped },
          { to: "refused", ctx: keptByPolicy },
          { ...guard, ctx: confirmed },
        ],
      },
      authorized: {
        ...none,
        refresh: { to: "synced", effects: ["refresh"] },
      },
      // Nothing is deleted while a mark could make the provider keep it.
      synced: {
        ...none,
        release: { to: "released", effects: ["release"] },
      },
      released: { ...none, empty: { to: "emptied", effects: ["empty"] } },
      emptied: { ...none, remove: { to: "removed", effects: ["remove"] } },
      removed: { ...none, verify: { to: "verified" } },
      // The stage's outputs are forgotten only after its resources are gone.
      verified: { ...none, forget: { to: "forgotten", effects: ["forget"] } },
      forgotten: none,
      refused: none,
    });
    expect(decided).toBe(9 * 8);
  });
});

describe("the infra drift machine", () => {
  const none = { snapshot: no, refresh: no, reread: no, diff: no } as const;

  it("decides every pair", () => {
    const decided = expectTable(infraDriftMachine, {
      opened: { ...none, snapshot: { to: "snapshotted" } },
      // The checkpoint before is read before the refresh writes over it.
      snapshotted: {
        ...none,
        refresh: { to: "refreshed", effects: ["refresh"] },
      },
      refreshed: { ...none, reread: { to: "reread" } },
      // A diff of a state that was not refreshed reports a resource removed by hand as in place.
      reread: { ...none, diff: { to: "compared" } },
      compared: none,
    });
    expect(decided).toBe(5 * 4);
  });
});

/** `infra remove` and `infra diff` through the CLI, with the binary faked: which commands ran is what is read. */
const ACCOUNT = "1234567890abcdef1234567890abcdef";

function harness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "infra-machine-"));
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
    return { code: 0, stderr: "", stdout: args[0] === "diff" ? "[]" : "" };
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

describe("the infra verbs walk the machines", () => {
  it("`infra remove` reads the state, never the plan of a deploy", async () => {
    const h = harness();
    expect(await h.verb("remove")).toBe(0);
    expect(h.calls.some((c) => c.startsWith("diff"))).toBe(false);
    expect(h.calls.some((c) => c.startsWith("deploy"))).toBe(false);
    expect(h.out.at(-1)).toBe(
      "shop/staging: nothing to remove, its state records no resource",
    );
  });

  it("`infra diff` ends at the report: nothing is deployed", async () => {
    const h = harness();
    expect(await h.verb("diff")).toBe(0);
    expect(h.calls.some((c) => c.startsWith("deploy"))).toBe(false);
    expect(h.out.at(-2)).toBe("shop/staging: 0 step(s), policy ok");
  });
});
