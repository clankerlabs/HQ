import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir } from "@clankerlabs/common/testing";
import {
  assertWithinBudget,
  BudgetError,
  budgetVerdict,
  costLines,
  hostCost,
  HOURS_PER_MONTH,
} from "../src/host/cost.ts";
import { run } from "../src/cli.ts";
import { HostSpecSchema } from "../src/schema/host.ts";
import { freshSpec } from "./helpers/specs.ts";

/**
 * A money budget on the host spec. The worst case is the machine's place and size at the spec's
 * own hourly rate for every hour of a month, plus its disk where the cloud bills it apart; the engine
 * carries no price list, so a place, size or disk without a rate is no estimate, and a budget it cannot
 * check is a refusal, never a pass.
 */

/** The fixture's Hetzner host (`cpx22` in `hel1`) with a budget. */
const hetzner = (budget: unknown) => freshSpec({ budget } as never);

/** An AWS host (`t3.large` in `eu-central-1`) within a budget of 100 USD; `machine` and `budget` change it. */
const aws = (machine: Record<string, unknown>, budget: object = {}) =>
  freshSpec({
    machine: {
      provider: "aws",
      aws: { region: "eu-central-1", instanceType: "t3.large", ...machine },
    },
    budget: {
      monthlyUsd: 100,
      hourlyUsd: { "eu-central-1/t3.large": 0.1, "us-east-1/t3.large": 0.1 },
      diskUsdPerGbMonth: { "eu-central-1": 0.1 },
      ...budget,
    },
  } as never);

describe("the estimate", () => {
  it("is the size's hourly rate times every hour of a month", () => {
    const c = hostCost(
      hetzner({ monthlyUsd: 40, hourlyUsd: { "hel1/cpx22": 0.02 } }),
    );
    assert.deepEqual(c, {
      kind: "estimate",
      provider: "hetzner",
      place: "hel1",
      size: "cpx22",
      hourlyUsd: 0.02,
      hours: HOURS_PER_MONTH,
      monthlyUsd: 0.02 * 730,
    });
  });

  it("is not made up when the size has no rate: the reason names the key to set", () => {
    const c = hostCost(
      hetzner({ monthlyUsd: 40, hourlyUsd: { "hel1/cpx52": 0.1 } }),
    );
    assert.equal(c.kind, "unknown");
    assert.ok(
      (c.kind === "unknown" ? c.reason : "").includes(
        "under `budget.hourlyUsd` with the key `hel1/cpx22`",
      ),
    );
    // No budget at all: still no estimate, and nothing refused.
    const none = freshSpec();
    assert.equal(hostCost(none).kind, "unknown");
    assert.equal(budgetVerdict(none).refused, false);
  });

  it("an aws host is keyed by its region and instance type, and its disk is counted apart", () => {
    const spec = aws({});
    const c = hostCost(spec);
    assert.deepEqual(c, {
      kind: "estimate",
      provider: "aws",
      place: "eu-central-1",
      size: "t3.large",
      hourlyUsd: 0.1,
      hours: 730,
      // The schema's default root volume, 80 GB.
      disk: { gb: 80, usdPerGbMonth: 0.1, monthlyUsd: 8 },
      monthlyUsd: 81,
    });
    assert.equal(budgetVerdict(spec).refused, false);
    assert.deepEqual(costLines(spec), [
      "host acme-hel1: aws `t3.large` in eu-central-1 at 0.1 USD an hour (budget.hourlyUsd) × 730 hours = 73.00 USD, and its 80 GB disk at 0.1 USD a GB-month (budget.diskUsdPerGbMonth) = 8.00 USD: 81.00 USD a month at most",
      "budget: 100.00 USD a month: within it, 19.00 USD to spare",
    ]);
  });

  it("an aws host whose region has no disk rate has no estimate", () => {
    const spec = aws({}, { diskUsdPerGbMonth: {} });
    const c = hostCost(spec);
    assert.equal(c.kind, "unknown");
    assert.ok(
      (c.kind === "unknown" ? c.reason : "").includes(
        "under `budget.diskUsdPerGbMonth` with the key `eu-central-1`",
      ),
    );
    assert.equal(budgetVerdict(spec).refused, true);
  });

  it("a program that hands over the machine names its own size, so its cost cannot be told and a budget on it is refused", () => {
    const spec = freshSpec({
      machine: { provider: "exec", exec: { command: ["./machines.mjs"] } },
      budget: { monthlyUsd: 40 },
    } as never);
    assert.equal(hostCost(spec).kind, "unknown");
    assert.throws(() => assertWithinBudget(spec, "host up"), {
      message:
        /cannot be told: the program behind `machine\.exec` chooses the machine itself/,
    });
  });
});

describe("the budget", () => {
  it("passes a spec within it and says what is left", () => {
    const spec = hetzner({ monthlyUsd: 40, hourlyUsd: { "hel1/cpx22": 0.05 } });
    assert.doesNotThrow(() => assertWithinBudget(spec, "host up"));
    assert.deepEqual(costLines(spec), [
      "host acme-hel1: hetzner `cpx22` in hel1 at 0.05 USD an hour (budget.hourlyUsd) × 730 hours = 36.50 USD a month at most",
      "budget: 40.00 USD a month: within it, 3.50 USD to spare",
    ]);
  });

  it("refuses a spec over it, with the numbers", () => {
    // A change of size: cpx22 → cpx52, whose rate passes the budget.
    const spec = freshSpec({
      machine: { provider: "hetzner", hetzner: { serverType: "cpx52" } },
      budget: {
        monthlyUsd: 40,
        hourlyUsd: { "hel1/cpx22": 0.02, "hel1/cpx52": 0.12 },
      },
    } as never);
    assert.equal(budgetVerdict(spec).refused, true);
    assert.throws(() => assertWithinBudget(spec, "host up"), BudgetError);
    assert.throws(() => assertWithinBudget(spec, "host up"), {
      message:
        /host up refuses: host acme-hel1's machine \(hetzner `cpx52` in hel1\) may cost 87\.60 USD a month \(0\.12 USD an hour × 730 hours\), over its budget of 40\.00 USD \(`budget\.monthlyUsd`\) by 47\.60 USD — pick a smaller machine or raise the budget/,
    });
    assert.equal(
      costLines(spec)[1],
      "budget: 40.00 USD a month: over it by 47.60 USD: refused",
    );
  });

  it("refuses a change of size whose rate is not stated, rather than passing it", () => {
    const spec = freshSpec({
      machine: { provider: "hetzner", hetzner: { serverType: "cpx52" } },
      budget: { monthlyUsd: 40, hourlyUsd: { "hel1/cpx22": 0.02 } },
    } as never);
    assert.throws(() => assertWithinBudget(spec, "plan host"), {
      message:
        /plan host refuses: host acme-hel1 has a budget of 40\.00 USD a month .* no rate for `hel1\/cpx52`/,
    });
  });

  it("refuses an aws disk grown past it, with the size and place unchanged", () => {
    // 80 GB → 2000 GB at 0.1 USD a GB-month adds 192 USD: the instance's rate alone would pass it.
    const spec = aws({ diskGb: 2000 });
    assert.equal(budgetVerdict(spec).refused, true);
    assert.throws(() => assertWithinBudget(spec, "host up"), {
      message:
        /host up refuses: host acme-hel1's machine \(aws `t3\.large` in eu-central-1\) may cost 273\.00 USD a month \(0\.1 USD an hour × 730 hours, plus 2000 GB of disk at 0\.1 USD a GB-month\), over its budget of 100\.00 USD \(`budget\.monthlyUsd`\) by 173\.00 USD — pick a smaller machine or raise the budget/,
    });
  });

  it("refuses a move to another Hetzner location with the same size, when that place has no rate", () => {
    // The rate for hel1 does not hold in ash: the move needs its own.
    const spec = freshSpec({
      machine: {
        provider: "hetzner",
        hetzner: { serverType: "cpx22", location: "ash" },
      },
      budget: { monthlyUsd: 40, hourlyUsd: { "hel1/cpx22": 0.02 } },
    } as never);
    assert.throws(() => assertWithinBudget(spec, "host up"), {
      message:
        /host up refuses: host acme-hel1 has a budget .* no rate for `ash\/cpx22`/,
    });
    // With a dearer rate for the new place, the same size is over the budget.
    const dear = freshSpec({
      machine: {
        provider: "hetzner",
        hetzner: { serverType: "cpx22", location: "ash" },
      },
      budget: {
        monthlyUsd: 40,
        hourlyUsd: { "hel1/cpx22": 0.02, "ash/cpx22": 0.06 },
      },
    } as never);
    assert.throws(() => assertWithinBudget(dear, "host up"), {
      message:
        /host up refuses: host acme-hel1's machine \(hetzner `cpx22` in ash\) may cost 43\.80 USD a month/,
    });
  });

  it("refuses a move to another aws region with the same instance type, when that region has no disk rate", () => {
    // us-east-1 has an hourly rate but no disk rate: the move is not passed on the old region's.
    const spec = aws({ region: "us-east-1" });
    assert.throws(() => assertWithinBudget(spec, "host up"), {
      message: /host up refuses: .* no disk rate for `us-east-1`/,
    });
  });

  it("the schema refuses a budget on a machine the engine does not create", () => {
    const raw = yaml.parse(
      fs.readFileSync(
        path.join(
          import.meta.dirname,
          "fixtures",
          "container",
          "hosts",
          "acme-direct.yml",
        ),
        "utf8",
      ),
    );
    assert.equal(HostSpecSchema.safeParse(raw).success, true);
    const r = HostSpecSchema.safeParse({ ...raw, budget: { monthlyUsd: 10 } });
    assert.equal(r.success, false);
    assert.match(
      r.error!.issues.find((i) => i.path.join(".") === "budget")!.message,
      /`machine.provider: existing` creates none/,
    );
  });

  it("the schema takes positive amounts and size names only", () => {
    for (const budget of [
      { monthlyUsd: 0 },
      { monthlyUsd: 10, hourlyUsd: { "hel1/cpx22": -1 } },
      { monthlyUsd: 10, hourlyUsd: { "hel1/CPX 22": 1 } },
      // A rate keyed by the size alone would hold in every place: refused.
      { monthlyUsd: 10, hourlyUsd: { cpx22: 1 } },
      { monthlyUsd: 10, diskUsdPerGbMonth: { "eu-central-1": -1 } },
      { monthlyUsd: 10, diskUsdPerGbMonth: { "eu-central-1/gp3": 1 } },
      { monthlyUsd: 10, extra: 1 },
    ])
      assert.throws(() => hetzner(budget));
  });
});

describe("hq host cost", () => {
  const FIXTURE = path.join(
    import.meta.dirname,
    "fixtures",
    "manifests",
    "hosts",
    "acme-hel1.yml",
  );
  const dirs: string[] = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
  const specFile = (budget: unknown): string => {
    const dir = tempDir("host-cost-");
    dirs.push(dir);
    const file = path.join(dir, "acme-hel1.yml");
    fs.writeFileSync(
      file,
      yaml.stringify({
        ...yaml.parse(fs.readFileSync(FIXTURE, "utf8")),
        budget,
      }),
    );
    return file;
  };
  const cost = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(["host", "cost", ...argv], {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
      env: {},
    });
    return { code, out, err };
  };

  it("prints the estimate and the verdict, and exits 0 within the budget", async () => {
    const r = await cost([
      "--host",
      specFile({ monthlyUsd: 40, hourlyUsd: { "hel1/cpx22": 0.05 } }),
    ]);
    assert.deepEqual(r, {
      code: 0,
      out: [
        "host acme-hel1: hetzner `cpx22` in hel1 at 0.05 USD an hour (budget.hourlyUsd) × 730 hours = 36.50 USD a month at most",
        "budget: 40.00 USD a month: within it, 3.50 USD to spare",
      ],
      err: [],
    });
  });

  it("exits 1 over the budget; --json carries the same numbers", async () => {
    const r = await cost([
      "--host",
      specFile({ monthlyUsd: 10, hourlyUsd: { "hel1/cpx22": 0.05 } }),
      "--json",
    ]);
    assert.equal(r.code, 1);
    assert.deepEqual(JSON.parse(r.out.join("\n")), {
      host: "acme-hel1",
      cost: {
        kind: "estimate",
        provider: "hetzner",
        place: "hel1",
        size: "cpx22",
        hourlyUsd: 0.05,
        hours: 730,
        monthlyUsd: 36.5,
      },
      budgetUsd: 10,
      refused: true,
    });
  });
});
