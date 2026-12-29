/**
 * The engine range a repository declares (`customizations.orchestrator.engine`
 * in its dev-container file, `engine` in its `orchestrator.config.ts`), and
 * the check of that range against the engine that is running.
 *
 * A repository writes its files against one engine; the engine a workflow pins
 * moves with every bump (`orchestrator fleet bump`). The range is how a file says
 * which engines it was written for, so a bump that crosses what the repository
 * has not been moved to is refused with a reason instead of failing somewhere
 * inside a deploy. The grammar is deliberately small: comparators joined by
 * spaces, all of which must hold (`>=1.25.0 <2.0.0`). No `||`, no `^`, no `~`:
 * the range is read by people deciding whether to bump.
 */

/** The version of the engine that is running. The release commit sets it to its tag (docs/releasing.md); `ORCHESTRATOR_ENGINE_VERSION` overrides it for a test or a dry run. */
export const ENGINE_VERSION = "3.12.0";

export interface Version {
  major: number;
  minor: number;
  patch: number;
  /** Pre-release identifiers (`rc.1` → ["rc", "1"]); empty for a release. */
  pre: string[];
}

const VERSION = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?$/;

/** `1`, `1.2`, `v1.2.3`, `1.2.3-rc.1`; a missing minor or patch is 0. */
export function parseVersion(text: string): Version | undefined {
  const m = VERSION.exec(text.trim());
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    pre: m[4] ? m[4].split(".") : [],
  };
}

/** -1, 0 or 1 by semver precedence (a pre-release sorts below its release). */
export function compareVersions(a: Version, b: Version): number {
  for (const k of ["major", "minor", "patch"] as const)
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  if (a.pre.length === 0 || b.pre.length === 0)
    return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) < Number(y) ? -1 : 1;
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

type Operator = ">=" | "<=" | ">" | "<" | "=";

export interface Comparator {
  op: Operator;
  version: Version;
  /** As written, for messages. */
  text: string;
}

const COMPARATOR = /^(>=|<=|>|<|=)?(.+)$/;

/** The comparators of a range, or the reason it is not one. */
export function parseRange(
  range: string,
): { comparators: Comparator[] } | { error: string } {
  const parts = range.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0)
    return { error: "the engine range is empty (write `>=1.25.0 <2.0.0`)" };
  const comparators: Comparator[] = [];
  for (const p of parts) {
    const m = COMPARATOR.exec(p);
    const version = m ? parseVersion(m[2]!) : undefined;
    if (!m || !version)
      return {
        error: `\`${p}\` is not a comparator: write a version, optionally after >=, >, <=, < or = (\`>=1.25.0 <2.0.0\`; \`||\`, \`^\` and \`~\` are not supported)`,
      };
    comparators.push({
      op: (m[1] ?? "=") as Operator,
      version,
      text: p,
    });
  }
  return { comparators };
}

export function satisfies(version: Version, comparators: Comparator[]) {
  return comparators.every((c) => {
    const d = compareVersions(version, c.version);
    switch (c.op) {
      case ">=":
        return d >= 0;
      case ">":
        return d > 0;
      case "<=":
        return d <= 0;
      case "<":
        return d < 0;
      default:
        return d === 0;
    }
  });
}

/** Whether `range` is well formed (the schema's refinement). */
export function isEngineRange(range: string): boolean {
  return "comparators" in parseRange(range);
}

/** The running engine's version: `ORCHESTRATOR_ENGINE_VERSION` when set (and a version), else the release this tree carries. */
export function engineVersion(env: NodeJS.ProcessEnv = process.env): string {
  const o = env.ORCHESTRATOR_ENGINE_VERSION;
  return o && parseVersion(o) ? o : ENGINE_VERSION;
}

/**
 * The refusal for a repository whose declared range excludes the running
 * engine, or `undefined` when it is inside (or the repository declares none).
 * `where` names the file and key the range was read from.
 */
export function engineRangeProblem(
  range: string | undefined,
  where: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (range === undefined) return undefined;
  const parsed = parseRange(range);
  if ("error" in parsed) return `${where}: ${parsed.error}`;
  const running = engineVersion(env);
  const v = parseVersion(running)!;
  if (satisfies(v, parsed.comparators)) return undefined;
  return `${where} requires engine ${range.trim()}, but this engine is ${running}. Run the engine from a release inside that range (the caller's \`orchestrator_ref\`), or change the range deliberately once the repository has been moved to this engine.`;
}
