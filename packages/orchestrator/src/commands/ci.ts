import * as fs from "node:fs";
import { commaList, flagString, type VerbContext } from "./context.ts";
import { analyze, fetchRuns, render, type Run } from "../ci/audit.ts";

/**
 * `orchestrator ci audit`: the audit of docs/ci-speed.md. Reads completed workflow
 * runs of a repository (`--repo`, else `GITHUB_REPOSITORY`) with `GITHUB_TOKEN`
 * (read-only, `actions: read`), or a saved run list (`--fixture`), and prints the
 * markdown table, or the numbers with `--json`. Changes nothing.
 */
export async function ciAuditVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const a = {
    workflows: commaList(flags.workflow),
    runs: flagString(flags, "runs"),
    repo: flagString(flags, "repo"),
    branch: flagString(flags, "branch"),
    event: flagString(flags, "event"),
    fixture: flagString(flags, "fixture"),
    json: flags.json === true,
  };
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
