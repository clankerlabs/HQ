import * as fs from "node:fs";
import { analyze, fetchRuns, render, type Run } from "./audit.js";

/** The flags `ci audit` takes; any other is refused, so a typo never reads as "no filter". */
const FLAGS = new Set([
  "workflow",
  "runs",
  "repo",
  "branch",
  "event",
  "fixture",
  "json",
]);

export interface CiAuditArgs {
  /** Every flag the invocation carried, to refuse unknown ones. */
  flagNames: string[];
  /** `--workflow`, repeated or comma separated. */
  workflows: string[];
  runs: string | undefined;
  repo: string | undefined;
  branch: string | undefined;
  event: string | undefined;
  fixture: string | undefined;
  json: boolean;
}

export interface CiAuditIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

/**
 * `orchestrator ci audit`: the audit of docs/ci-speed.md. Reads completed workflow
 * runs of a repository (`--repo`, else `GITHUB_REPOSITORY`) with `GITHUB_TOKEN`
 * (read-only, `actions: read`), or a saved run list (`--fixture`), and prints the
 * markdown table, or the numbers with `--json`. Changes nothing.
 */
export async function ciAuditVerb(
  a: CiAuditArgs,
  io: CiAuditIo,
): Promise<number> {
  const unknown = a.flagNames.find((n) => !FLAGS.has(n));
  if (unknown !== undefined) {
    io.err(
      `error: ci audit has no flag --${unknown} (it takes --workflow, --runs, --repo, --branch, --event, --fixture, --json)`,
    );
    return 2;
  }
  const limit = a.runs === undefined ? 150 : Number(a.runs);
  if (!Number.isInteger(limit) || limit < 1) {
    io.err("error: --runs takes a whole number of runs, 1 or more");
    return 2;
  }
  let runs: Run[];
  try {
    if (a.fixture !== undefined) {
      runs = JSON.parse(fs.readFileSync(a.fixture, "utf8")) as Run[];
    } else {
      const token = io.env.GITHUB_TOKEN;
      const repo = a.repo ?? io.env.GITHUB_REPOSITORY;
      if (!token || !repo) {
        io.err(
          "error: set GITHUB_TOKEN and GITHUB_REPOSITORY (or --repo <owner/name>), or pass --fixture <file>",
        );
        return 2;
      }
      runs = await fetchRuns({
        repo,
        workflows: a.workflows,
        limit,
        branch: a.branch,
        event: a.event,
        token,
        ...(io.fetch ? { fetch: io.fetch } : {}),
      });
    }
  } catch (e) {
    io.err(`error: ci audit: ${(e as Error).message}`);
    return 1;
  }
  const result = analyze(runs);
  io.out(a.json ? JSON.stringify(result, null, 2) : render(result));
  return 0;
}
