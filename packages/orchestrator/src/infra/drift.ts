import { SECRET_SIGNATURE } from "./automation.js";
import { isInfrastructure, urnLogicalName } from "../host/engine.js";
import { phase } from "../host/phase.js";
import type { DiffEvent, ExportedState } from "./driver.js";
import { infraDriftLifecycle } from "./infra-lifecycle.js";
import { programEnv, type RepoInfra } from "./repo.js";
import type { PolicyOptions } from "./policy.js";

/**
 * DRIFT: a resource changed outside the orchestrator. Detected without applying
 * anything to the cloud — the stage's state is refreshed from what is
 * actually there, then compared two ways:
 *
 *   changed   the checkpoint before and after the refresh: a resource whose
 *             recorded outputs moved (the property NAMES, never a value) or
 *             that is gone — what someone did by hand since the last run;
 *   differs   the program against the refreshed state: every step a deploy
 *             would now take. A change committed but not yet deployed shows
 *             here too, which is why it is its own list.
 *
 * The refresh writes the cloud's truth into the stage's state (that is what
 * a refresh is), so a `changed` resource is reported by the run that finds
 * it and `differs` keeps reporting it until a deploy puts it right or the
 * program is changed to match: both lists, together, are the drift.
 */

export interface DriftChange {
  type: string;
  name: string;
  change: "changed" | "gone";
  /** Output names whose recorded value moved (never the values). */
  properties: string[];
}

export interface DriftStep {
  op: string;
  type: string;
  name: string;
  /** Input names the diff lists, when it does. */
  properties: string[];
}

export interface DriftReport {
  app: string;
  stage: string;
  protect: boolean;
  /** Resources whose state moved on the refresh. */
  changed: DriftChange[];
  /** Steps a deploy would take against the refreshed state. */
  differs: DriftStep[];
  drifted: boolean;
}

/** A comparable form of one output value: secrets collapse to one marker. */
function comparable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && SECRET_SIGNATURE in (x as object)
      ? "[secret]"
      : x,
  );
}

/**
 * Output-only properties that move without anyone having changed the resource
 * by hand: a Pages project's `canonicalDeployment` / `latestDeployment` change
 * with every publish (the static-site toolkit uploads deployments outside the
 * program, by design), so a refresh after a normal deploy would always read as
 * drift. They are not compared; every other property of the resource still is.
 */
const EXPECTED_CHURN: Readonly<Record<string, readonly string[]>> = {
  "cloudflare:index/pagesProject:PagesProject": [
    "canonicalDeployment",
    "latestDeployment",
  ],
};

/** What the refresh changed, from the two checkpoints. Pure. */
export function stateChanges(
  before: ExportedState,
  after: ExportedState,
): DriftChange[] {
  const now = new Map(after.resources.map((r) => [r.urn, r]));
  const out: DriftChange[] = [];
  for (const b of before.resources) {
    if (isInfrastructure(b.type)) continue;
    const a = now.get(b.urn);
    if (!a) {
      out.push({
        type: b.type,
        name: urnLogicalName(b.urn),
        change: "gone",
        properties: [],
      });
      continue;
    }
    const was = b.outputs ?? {};
    const is = a.outputs ?? {};
    const properties = [...new Set([...Object.keys(was), ...Object.keys(is)])]
      .filter(
        (k) =>
          !k.startsWith("__") &&
          !(EXPECTED_CHURN[b.type] ?? []).includes(k) &&
          comparable(was[k]) !== comparable(is[k]),
      )
      .sort();
    if (properties.length)
      out.push({
        type: b.type,
        name: urnLogicalName(b.urn),
        change: "changed",
        properties,
      });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

export function stepsOf(events: readonly DiffEvent[]): DriftStep[] {
  return events
    .filter((e) => e.op && e.op !== "same")
    .map((e) => ({
      op: e.op,
      type: e.type,
      name: urnLogicalName(e.urn),
      properties: [...(e.diffs ?? [])].sort(),
    }));
}

/** What changed outside, and what a deploy would do; never applies. */
export async function detectDrift(
  infra: RepoInfra,
  o: { policy?: PolicyOptions; imports?: Record<string, string> } = {},
): Promise<DriftReport> {
  const env = await programEnv(infra, o.imports, {
    ...(o.policy ? { policy: o.policy } : {}),
  });
  const both = await infra.driver.drift?.();
  if (both)
    return report(
      infra,
      both.changed.map((e) => ({
        type: e.type,
        name: urnLogicalName(e.urn),
        change: e.op === "delete" ? "gone" : "changed",
        properties: [...(e.diffs ?? [])],
      })),
      stepsOf(both.differs),
    );
  // The order is the lifecycle's (`infra-lifecycle.ts`): the checkpoint before, the refresh, the one after, the diff.
  const run = phase(infraDriftLifecycle);
  run.fire("snapshot");
  const before = await infra.driver.exportState();
  run.fire("refresh");
  await infra.driver.refresh(env);
  run.fire("reread");
  const after = await infra.driver.exportState();
  const changed = stateChanges(before, after);
  run.fire("diff");
  return report(infra, changed, stepsOf(await infra.driver.diff(env)));
}

function report(
  infra: RepoInfra,
  changed: DriftChange[],
  differs: DriftStep[],
): DriftReport {
  return {
    app: infra.definition.name,
    stage: infra.stage,
    protect: infra.protect,
    changed,
    differs,
    drifted: changed.length > 0 || differs.length > 0,
  };
}

/** Plain lines for the log. */
export function renderDrift(r: DriftReport): string[] {
  const lines: string[] = [];
  for (const c of r.changed)
    lines.push(
      `changed ${c.type} ${c.name}${c.properties.length ? ` (${c.properties.join(", ")})` : " (gone)"}`,
    );
  for (const s of r.differs)
    lines.push(
      `${s.op} ${s.type} ${s.name}${s.properties.length ? ` (${s.properties.join(", ")})` : ""}`,
    );
  lines.push(
    r.drifted
      ? `${r.app}/${r.stage}: DRIFT — ${r.changed.length} resource(s) changed outside, ${r.differs.length} step(s) differ from the program`
      : `${r.app}/${r.stage}: no drift`,
  );
  return lines;
}

/** The markdown a scheduled run posts to the job summary. */
export function renderDriftSummary(r: DriftReport): string {
  const head = `### ${r.app} / ${r.stage}: ${r.drifted ? "drift" : "no drift"}${r.protect ? " (protected stage)" : ""}\n`;
  if (!r.drifted) return `${head}\nThe stage matches its program.\n`;
  const rows: string[] = [];
  for (const c of r.changed)
    rows.push(
      `| changed outside | \`${c.type}\` | \`${c.name}\` | ${c.properties.length ? c.properties.map((p) => `\`${p}\``).join(", ") : "gone"} |`,
    );
  for (const s of r.differs)
    rows.push(
      `| deploy would \`${s.op}\` | \`${s.type}\` | \`${s.name}\` | ${s.properties.map((p) => `\`${p}\``).join(", ")} |`,
    );
  return `${head}\n| What | Kind | Resource | Properties |\n| --- | --- | --- | --- |\n${rows.join("\n")}\n\nA deploy of this stage puts every row right; a row that is intended belongs in the repository's own files.\n`;
}
