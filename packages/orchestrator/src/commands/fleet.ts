import { resolveFleetFile } from "../fleet/fleet-file.ts";
import { WORKSPACE_ROOT_FLAG } from "../fleet/layout.ts";
import { cloneFailed, fleetClone, renderClone } from "../fleet/clone.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { workspaceFileText } from "../fleet/workspace-file.ts";
import { execFailed, fleetExec, renderExec } from "../fleet/exec.ts";
import {
  fleetList,
  loadHqFleet,
  renderFleetList,
  type HqFleet,
} from "../fleet/list.ts";
import {
  dryRun,
  executeRun,
  FleetRunError,
  planRun,
  renderDryRun,
  renderRun,
  unknownRepos,
} from "../fleet/run.ts";
import { parseMax } from "../fleet/runner.ts";
import {
  applyLocalBump,
  bumpIncomplete,
  openBumpPrs,
  planBump,
  planLocalBump,
  renderBump,
  restGithub,
} from "../fleet/bump.ts";
import { fetchTextVia } from "../container/fleet-sync.ts";
import { containerDeps } from "./shared.ts";
import {
  commaList,
  flagString,
  UsageError,
  type VerbContext,
} from "./context.ts";

/**
 * The HQ's verbs: `fleet list`, `fleet clone`, `fleet exec`, `fleet workspace`,
 * `fleet run`. They read the fleet file and the checkouts next to it and
 * nothing else (no host, no GitHub, no credential), and they behave the same
 * on a laptop and in a pod, because a checkout is `../<name>` in both unless the layout says another place.
 *
 * Exit codes are the CLI's: 0 done, 1 the verb ran and something failed, 2
 * the command was wrong. A missing fleet file is 2 with ONE line that says
 * how to make one.
 *
 * `fleet bump` is here too: it moves every repository's engine pins (it asks
 * GitHub for the release's commit, so it is the one that is not offline).
 */

type HqVerb = "list" | "clone" | "exec" | "run" | "workspace";

/** `fleet list|clone|exec|run|workspace`: the HQ's verbs. */
async function fleetHqVerb(verb: HqVerb, ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const usage = (why: string): never => {
    throw new UsageError(why);
  };
  const str = (name: string): string | undefined => flagString(flags, name);

  // `fleet exec` alone takes words that are not flags: the command, after `--`.
  const dashes = ctx.argv.indexOf("--");
  const command = dashes === -1 ? [] : ctx.argv.slice(dashes + 1);
  const stray = ctx.args.slice(0, ctx.args.length - command.length);
  if (verb === "exec") {
    if (dashes === -1 || command.length === 0)
      return usage(
        "fleet exec needs the command after `--`, as separate words (it is run as an argument list, never through a shell)",
      );
  } else if (dashes !== -1) {
    return usage(`fleet ${verb} takes nothing after \`--\``);
  }
  if (stray.length)
    return usage(`unexpected ${stray.map((s) => `\`${s}\``).join(" ")}`);

  const max = parseMax(str("max"));
  if (max === null) return usage("--max is a whole number, 1 or more");
  if (verb === "run" && str("task") === undefined)
    return usage(
      "fleet run needs --task <file>: the file that says what to do",
    );

  const fleetPath = resolveFleetFile(str("fleet"));
  const load = loadHqFleet(fleetPath, undefined, {
    flag: str(WORKSPACE_ROOT_FLAG),
    env: io.env,
  });
  if (load.status === "missing") {
    io.err(load.message);
    return 2;
  }
  if (load.status === "invalid") {
    for (const e of load.errors) io.err(`error: ${e}`);
    return 1;
  }
  const loaded: HqFleet = load.value;
  const repos = listOf(commaList(flags.repos));
  const json = flags.json === true;
  const allowAbsent = flags["allow-absent"] === true;
  const print = (value: unknown, text: string) =>
    io.out(json ? JSON.stringify(value, null, 2) : text);

  if (verb === "list") {
    const list = fleetList(loaded);
    print(list, renderFleetList(list));
    return 0;
  }

  if (verb === "workspace") {
    const target = str("write");
    if (target === undefined)
      return usage(
        "fleet workspace needs --write <file>.code-workspace: the file to make",
      );
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    try {
      fs.writeFileSync(target, workspaceFileText(loaded, target), {
        flag: flags.force === true ? "w" : "wx",
      });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      io.err(
        `error: ${target} exists and is yours: nothing was written (--force replaces it)`,
      );
      return 1;
    }
    io.out(`wrote ${target}`);
    return 0;
  }

  if (verb === "clone") {
    const r = await fleetClone(loaded, {
      repos,
      pull: flags.pull === true,
      env: io.env,
      ...(io.runOne ? { run: io.runOne } : {}),
    });
    if (r.unknown.length) return usage(unknownRepos(r.unknown, r.known));
    print({ repos: r.outcomes }, renderClone(r.outcomes, flags.pull === true));
    return cloneFailed(r.outcomes) ? 1 : 0;
  }

  if (verb === "exec") {
    const r = await fleetExec(loaded, {
      argv: command,
      repos,
      includeHq: flags["include-hq"] === true,
      max,
      env: io.env,
      ...(io.runOne ? { run: io.runOne } : {}),
    });
    if (r.unknown.length) return usage(unknownRepos(r.unknown, r.known));
    print({ command, repos: r.rows }, renderExec(r.rows));
    return execFailed(r.rows, allowAbsent) ? 1 : 0;
  }

  try {
    const plan = planRun(loaded, {
      task: str("task")!,
      skill: str("skill"),
      repos,
      agent: str("agent"),
      includeHq: flags["include-hq"] === true,
    });
    if (flags["dry-run"] === true) {
      const d = dryRun(plan);
      print(d, renderDryRun(d));
      return allowAbsent || d.repos.every((r) => r.present) ? 0 : 1;
    }
    const report = await executeRun(loaded, plan, {
      max,
      env: io.env,
      now: (io.now ?? (() => new Date()))(),
      ...(io.runOne ? { run: io.runOne } : {}),
    });
    print(report, renderRun(report));
    return execFailed(report.repos, allowAbsent) ? 1 : 0;
  } catch (e) {
    if (!(e instanceof FleetRunError)) throw e;
    if (e.usage) return usage(e.message);
    io.err(`error: ${e.message}`);
    return e.exit;
  }
}

function listOf(items: string[]): string[] | undefined {
  return items.length ? items : undefined;
}

export const fleetListVerb = (ctx: VerbContext): Promise<number> =>
  fleetHqVerb("list", ctx);
export const fleetWorkspaceVerb = (ctx: VerbContext): Promise<number> =>
  fleetHqVerb("workspace", ctx);
export const fleetCloneVerb = (ctx: VerbContext): Promise<number> =>
  fleetHqVerb("clone", ctx);
export const fleetExecVerb = (ctx: VerbContext): Promise<number> =>
  fleetHqVerb("exec", ctx);
export const fleetRunVerb = (ctx: VerbContext): Promise<number> =>
  fleetHqVerb("run", ctx);

/** `fleet bump`: move every repository's engine pins to a release (fleet/bump.ts). */
export async function fleetBumpVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const to = flagString(flags, "to");
  if (!to) {
    io.err("error: fleet bump needs --to <release> (a tag such as v1.26.0)");
    return 2;
  }
  const checkout = flagString(flags, "dir");
  if (checkout !== undefined) {
    if (
      flags["open-prs"] === true ||
      flagString(flags, "repos") !== undefined
    ) {
      io.err(
        "error: --dir bumps one checkout in place; --open-prs and --repos are the fleet form's",
      );
      return 2;
    }
    const sha = flagString(flags, "sha");
    const token = io.env.FACTORY_GITHUB_TOKEN ?? io.env.GITHUB_TOKEN;
    const plan = await planLocalBump({
      dir: checkout,
      to,
      sha,
      tagCommit: (repo, tag) =>
        restGithub(containerDeps(io).fetch, token).tagCommit(repo, tag),
      widenRange: flags["widen-range"] === true,
    });
    const written =
      flags.write === true ? applyLocalBump(plan, checkout) : undefined;
    io.out(
      flags.json === true
        ? JSON.stringify({ ...plan, written: written ?? null }, null, 2)
        : renderBump(plan, undefined).replace(
            /\u2014 dry run, nothing is written \(--open-prs opens the pull requests\)/,
            written
              ? `\u2014 ${written.length} file(s) written in ${checkout}`
              : "\u2014 dry run, nothing is written (--write rewrites the files in place)",
          ),
    );
    return bumpIncomplete(plan, undefined) ? 1 : 0;
  }
  if (flags["open-prs"] === true && flags["dry-run"] === true) {
    io.err("error: --dry-run and --open-prs contradict each other");
    return 2;
  }
  const token = io.env.FACTORY_GITHUB_TOKEN ?? io.env.GITHUB_TOKEN;
  if (flags["open-prs"] === true && !token) {
    io.err(
      "error: --open-prs needs FACTORY_GITHUB_TOKEN (or GITHUB_TOKEN): a token that can write contents and pull requests in every repository of the fleet",
    );
    return 2;
  }
  const github = restGithub(containerDeps(io).fetch, token);
  const plan = await planBump({
    fleetFile: resolveFleetFile(flagString(flags, "fleet")),
    to,
    only: flagString(flags, "repos")?.split(",").filter(Boolean),
    widenRange: flags["widen-range"] === true,
    github,
    fetchText: fetchTextVia(containerDeps(io).fetch),
    env: io.env,
  });
  const outcomes =
    flags["open-prs"] === true ? await openBumpPrs(plan, github) : undefined;
  io.out(
    flags.json === true
      ? JSON.stringify({ ...plan, outcomes: outcomes ?? null }, null, 2)
      : renderBump(plan, outcomes),
  );
  return bumpIncomplete(plan, outcomes) ? 1 : 0;
}
