import { renderTable, selectTargets, type HqFleet } from "./list.js";
import { runAll, type RunOne } from "./runner.js";

/**
 * `orchestrator fleet exec -- <command> [args...]`: one command in every
 * sibling's checkout: the same argument list, each time in that checkout's
 * directory, a few at a time. The command is the list after `--`, handed to
 * the system as it is; nothing is joined into a string and no shell reads
 * it. A selected sibling that is not checked out is a failure that names it.
 */

/** What each program started by `fleet exec` and `fleet run` is told: where the HQ is. */
export const HQ_ENV = "ORCHESTRATOR_HQ";

export interface ExecRow {
  name: string;
  /** Relative to the HQ. */
  path: string;
  status: "ok" | "failed" | "missing";
  code: number | null;
  output: string;
  error?: string | undefined;
}

export interface ExecOptions {
  argv: readonly string[];
  repos?: readonly string[] | undefined;
  includeHq: boolean;
  max: number;
  env: NodeJS.ProcessEnv;
  run?: RunOne;
}

export async function fleetExec(
  loaded: HqFleet,
  opts: ExecOptions,
): Promise<{ rows: ExecRow[]; unknown: string[]; known: string[] }> {
  const { targets, unknown, known } = selectTargets(loaded, {
    repos: opts.repos,
    includeHq: opts.includeHq,
  });
  if (unknown.length) return { rows: [], unknown, known };
  const present = targets.filter((t) => t.present);
  const results = await runAll(
    present.map((t) => ({
      name: t.name,
      argv: opts.argv,
      cwd: t.dir,
      env: { ...opts.env, [HQ_ENV]: loaded.hq.root },
    })),
    opts.max,
    opts.run,
  );
  const byName = new Map(results.map((r) => [r.name, r]));
  return {
    rows: targets.map((t) => {
      const r = byName.get(t.name);
      if (!r)
        return {
          name: t.name,
          path: t.path,
          status: "missing" as const,
          code: null,
          output: "",
        };
      return {
        name: t.name,
        path: t.path,
        status: r.ok ? ("ok" as const) : ("failed" as const),
        code: r.code,
        output: r.output,
        ...(r.error ? { error: r.error } : {}),
      };
    }),
    unknown,
    known,
  };
}

/**
 * Did the verb fail: a row that is not ok. A repository that is not checked out counts, unless
 * the caller said absent ones are expected (`--allow-absent`: a task folder holds only some).
 */
export function execFailed(
  rows: readonly { status: string }[],
  allowAbsent = false,
): boolean {
  return rows.some(
    (r) => r.status !== "ok" && !(allowAbsent && r.status === "missing"),
  );
}

/** `ok`, `failed (exit 3)`, `failed (<why it never ran>)`, `not checked out`. */
export function resultCell(r: {
  status: "ok" | "failed" | "missing";
  code: number | null;
  error?: string | undefined;
}): string {
  if (r.status === "ok") return "ok";
  if (r.status === "missing") return "not checked out";
  return r.code !== null ? `failed (exit ${r.code})` : `failed (${r.error})`;
}

/** The line that follows a table with a sibling missing: which, and what fetches it. */
export function missingNote(
  rows: readonly { name: string; path: string; status: string }[],
): string[] {
  const missing = rows.filter((r) => r.status === "missing");
  return missing.length
    ? [
        `not checked out: ${missing.map((r) => `${r.name} (${r.path})`).join(", ")}; \`orchestrator fleet clone\` fetches ${missing.length === 1 ? "it" : "them"}`,
      ]
    : [];
}

export function renderExec(rows: readonly ExecRow[]): string {
  if (rows.length === 0) return "no repository selected";
  const blocks = rows
    .filter((r) => r.status !== "missing")
    .map((r) =>
      [`== ${r.name} (${r.path})`, r.output.replace(/\n+$/, "")]
        .filter((s) => s !== "")
        .join("\n"),
    );
  const table = renderTable(
    ["NAME", "PATH", "RESULT"],
    rows.map((r) => [r.name, r.path, resultCell(r)]),
  );
  return [...blocks, table, ...missingNote(rows)].join("\n");
}
