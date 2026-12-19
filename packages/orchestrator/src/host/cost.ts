import type { HostSpec } from "../schema/host.js";
import { machineProvider } from "../providers/machine/index.js";

/**
 * What a host's machine may cost in a month, and the budget that bounds it (`budget` in the host spec).
 *
 * The worst case is the machine running every hour of a month: 730 hours (365 × 24 / 12), the month
 * cloud price lists bill by, at the hourly rate of the place and size the spec names, plus the disk
 * where the cloud bills it apart from the size (AWS: the root volume, per GB-month). A cloud that caps
 * a month below that bills less, never more, so the number is a ceiling. The rates are the spec's own
 * (`budget.hourlyUsd`, keyed `<place>/<size>`, and `budget.diskUsdPerGbMonth`, keyed by place): the
 * engine carries no price list, because prices differ by place, by currency and by month, and a stale
 * one would pass a spec that costs more. So every dimension the spec sets that changes the bill (the
 * place, the size, the disk) is in the estimate, and a change of any of them without its rate is
 * refused rather than guessed.
 *
 * Only the machine and its disk are counted: traffic, snapshots, taxes and the other services a host
 * uses (a DNS zone, a bucket) are not. Pure: `plan host` and every verb that applies the host's
 * program call `assertWithinBudget` before anything is opened, and `host cost` prints `costLines`.
 */

/** The hours of the month the estimate counts: every hour of it. */
export const HOURS_PER_MONTH = 730;

export type HostCost =
  /** The engine creates no machine for this host. */
  | { kind: "none"; reason: string }
  /** It creates one and cannot say what it costs. */
  | { kind: "unknown"; size?: string; reason: string }
  | {
      kind: "estimate";
      provider: string;
      place: string;
      size: string;
      hourlyUsd: number;
      hours: number;
      /** The disk the cloud bills apart from the size, when it does. */
      disk?: { gb: number; usdPerGbMonth: number; monthlyUsd: number };
      monthlyUsd: number;
    };

export interface BudgetVerdict {
  cost: HostCost;
  /** `budget.monthlyUsd`, when the spec sets one. */
  budgetUsd?: number;
  /** True when a budget is set and the estimate is above it, or there is no estimate to hold it to. */
  refused: boolean;
}

/** The worst case for the host's machine in a month, from what its provider bills by and the spec's rates for it. */
export function hostCost(spec: HostSpec): HostCost {
  const provider = machineProvider(spec);
  const billing = provider.billing(spec);
  if (billing.kind === "none") return billing;
  if (billing.kind === "unknown") return billing;
  const key = `${billing.place}/${billing.size}`;
  const hourlyUsd = spec.budget?.hourlyUsd[key];
  if (hourlyUsd === undefined)
    return {
      kind: "unknown",
      size: billing.size,
      reason: `no rate for \`${key}\`: the engine holds no price list, so state what one hour of \`${billing.size}\` in \`${billing.place}\` costs in US dollars under \`budget.hourlyUsd\` with the key \`${key}\` (from your cloud's price list)`,
    };
  const machineUsd = hourlyUsd * HOURS_PER_MONTH;
  let disk:
    | { gb: number; usdPerGbMonth: number; monthlyUsd: number }
    | undefined;
  if (billing.diskGb !== undefined) {
    const usdPerGbMonth = spec.budget?.diskUsdPerGbMonth[billing.place];
    if (usdPerGbMonth === undefined)
      return {
        kind: "unknown",
        size: billing.size,
        reason: `no disk rate for \`${billing.place}\`: ${provider.id} bills the machine's ${billing.diskGb} GB disk apart from its size, so state what one GB of it costs a month in \`${billing.place}\` in US dollars under \`budget.diskUsdPerGbMonth\` with the key \`${billing.place}\` (from your cloud's price list)`,
      };
    disk = {
      gb: billing.diskGb,
      usdPerGbMonth,
      monthlyUsd: usdPerGbMonth * billing.diskGb,
    };
  }
  return {
    kind: "estimate",
    provider: provider.id,
    place: billing.place,
    size: billing.size,
    hourlyUsd,
    hours: HOURS_PER_MONTH,
    ...(disk ? { disk } : {}),
    monthlyUsd: machineUsd + (disk?.monthlyUsd ?? 0),
  };
}

/** The estimate held to the spec's budget. */
export function budgetVerdict(spec: HostSpec): BudgetVerdict {
  const cost = hostCost(spec);
  const budgetUsd = spec.budget?.monthlyUsd;
  if (budgetUsd === undefined) return { cost, refused: false };
  const refused =
    cost.kind === "unknown" ||
    (cost.kind === "estimate" && cost.monthlyUsd > budgetUsd);
  return { cost, budgetUsd, refused };
}

const usd = (n: number): string => `${n.toFixed(2)} USD`;

type Estimate = Extract<HostCost, { kind: "estimate" }>;

/** The machine as the estimate names it: `hetzner \`cpx32\` in hel1`. */
const machineOf = (c: Estimate): string =>
  `${c.provider} \`${c.size}\` in ${c.place}`;

/** How the estimate is made up: `0.05 USD an hour × 730 hours[, plus 80 GB of disk at 0.08 USD a GB-month]`. */
const termsOf = (c: Estimate): string =>
  `${c.hourlyUsd} USD an hour × ${c.hours} hours` +
  (c.disk
    ? `, plus ${c.disk.gb} GB of disk at ${c.disk.usdPerGbMonth} USD a GB-month`
    : "");

/** What `host cost` prints: the estimate, then the budget's verdict. */
export function costLines(spec: HostSpec): string[] {
  const v = budgetVerdict(spec);
  const lines: string[] = [];
  const c = v.cost;
  if (c.kind === "none") lines.push(`host ${spec.id}: ${c.reason}`);
  else if (c.kind === "unknown")
    lines.push(`host ${spec.id}: no estimate: ${c.reason}`);
  else
    lines.push(
      `host ${spec.id}: ${machineOf(c)} at ${c.hourlyUsd} USD an hour (budget.hourlyUsd) × ${c.hours} hours = ` +
        (c.disk
          ? `${usd(c.hourlyUsd * c.hours)}, and its ${c.disk.gb} GB disk at ${c.disk.usdPerGbMonth} USD a GB-month (budget.diskUsdPerGbMonth) = ${usd(c.disk.monthlyUsd)}: `
          : "") +
        `${usd(c.monthlyUsd)} a month at most`,
    );
  if (v.budgetUsd === undefined) {
    if (c.kind !== "none") lines.push("budget: none set (`budget.monthlyUsd`)");
    return lines;
  }
  if (c.kind === "unknown")
    lines.push(
      `budget: ${usd(v.budgetUsd)} a month, and it cannot be checked without an estimate: refused`,
    );
  else if (c.kind === "estimate")
    lines.push(
      v.refused
        ? `budget: ${usd(v.budgetUsd)} a month: over it by ${usd(c.monthlyUsd - v.budgetUsd)}: refused`
        : `budget: ${usd(v.budgetUsd)} a month: within it, ${usd(v.budgetUsd - c.monthlyUsd)} to spare`,
    );
  return lines;
}

export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetError";
  }
}

/**
 * Refuse a spec whose machine would cost more than its budget, or whose cost cannot be told while a
 * budget is set. Called before the state is opened by `plan host` and by every verb that applies the
 * host's program from the spec (`host up`, `host converge`, `resources destroy`, and `host down` when
 * it applies before the removal), so a refused spec changes nothing: every change of place, size or
 * disk goes through one of them.
 */
export function assertWithinBudget(spec: HostSpec, verb: string): void {
  const v = budgetVerdict(spec);
  if (!v.refused || v.budgetUsd === undefined) return;
  const c = v.cost;
  if (c.kind === "estimate")
    throw new BudgetError(
      `${verb} refuses: host ${spec.id}'s machine (${machineOf(c)}) may cost ${usd(c.monthlyUsd)} a month (${termsOf(c)}), over its budget of ${usd(v.budgetUsd)} (\`budget.monthlyUsd\`) by ${usd(c.monthlyUsd - v.budgetUsd)} — pick a smaller machine or raise the budget`,
    );
  throw new BudgetError(
    `${verb} refuses: host ${spec.id} has a budget of ${usd(v.budgetUsd)} a month (\`budget.monthlyUsd\`) and its machine's cost cannot be told: ${c.kind === "unknown" ? c.reason : "no machine"}`,
  );
}
