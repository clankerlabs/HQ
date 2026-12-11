import { FLEET_FILE, resolveFleetFile } from "./fleet-file.js";
import { WORKSPACE_ROOT_FLAG } from "./layout.js";
import { cloneFailed, fleetClone, renderClone } from "./clone.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { workspaceFileText } from "./workspace-file.js";
import { execFailed, fleetExec, renderExec } from "./exec.js";
import {
  fleetList,
  loadHqFleet,
  renderFleetList,
  type HqFleet,
} from "./list.js";
import {
  dryRun,
  executeRun,
  FleetRunError,
  planRun,
  renderDryRun,
  renderRun,
  unknownRepos,
} from "./run.js";
import { parseMax, type RunOne } from "./runner.js";

/**
 * The HQ's verbs: `fleet list`, `fleet clone`, `fleet exec`,
 * `fleet run`. They read the fleet file and the checkouts next to it and
 * nothing else (no host, no GitHub, no credential), and they behave the same
 * on a laptop and in a pod, because a checkout is `../<name>` in both unless the layout says another place.
 *
 * Exit codes are the CLI's: 0 done, 1 the verb ran and something failed, 2
 * the command was wrong. A missing fleet file is 2 with ONE line that says
 * how to make one.
 */

const HQ_VERBS = ["list", "clone", "exec", "run", "workspace"] as const;
export type HqVerb = (typeof HQ_VERBS)[number];

export function isHqVerb(sub: string | undefined): sub is HqVerb {
  return (HQ_VERBS as readonly string[]).includes(sub ?? "");
}

export interface HqVerbArgs {
  /** Everything after `fleet <verb>`, as typed. */
  argv: readonly string[];
  flags: Readonly<Record<string, string | true>>;
}

export interface HqVerbIo {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
  /** The process runner (tests). */
  runOne?: RunOne;
}

/** The flags each verb takes; `true` = a bare flag, `false` = it takes a value. */
const FLAGS: Record<HqVerb, Record<string, boolean>> = {
  list: { fleet: false, [WORKSPACE_ROOT_FLAG]: false, json: true },
  workspace: {
    fleet: false,
    [WORKSPACE_ROOT_FLAG]: false,
    write: false,
    force: true,
  },
  clone: {
    fleet: false,
    [WORKSPACE_ROOT_FLAG]: false,
    repos: false,
    pull: true,
    json: true,
  },
  exec: {
    fleet: false,
    [WORKSPACE_ROOT_FLAG]: false,
    repos: false,
    max: false,
    "include-hq": true,
    "allow-absent": true,
    json: true,
  },
  run: {
    fleet: false,
    [WORKSPACE_ROOT_FLAG]: false,
    task: false,
    skill: false,
    repos: false,
    agent: false,
    max: false,
    "include-hq": true,
    "allow-absent": true,
    "dry-run": true,
    json: true,
  },
};

const HQ_USAGE: Record<HqVerb, string> = {
  list: `fleet list [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--json]`,
  workspace: `fleet workspace --write <file>.code-workspace [--force] [--fleet ${FLEET_FILE}] [--workspace-root <dir>]`,
  clone: `fleet clone [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--pull] [--json]`,
  exec: `fleet exec [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--max <n>] [--include-hq] [--allow-absent] [--json] -- <command> [args…]`,
  run: `fleet run --task <file> [--skill <name>] [--fleet ${FLEET_FILE}] [--workspace-root <dir>] [--repos <name,…>] [--agent <worker>] [--max <n>] [--include-hq] [--allow-absent] [--dry-run] [--json]`,
};

function listOf(value: string | true | undefined): string[] | undefined {
  if (typeof value !== "string") return undefined;
  const items = value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");
  return items.length ? items : undefined;
}

export async function fleetHqVerb(
  verb: HqVerb,
  args: HqVerbArgs,
  io: HqVerbIo,
): Promise<number> {
  const { flags } = args;
  const usage = (why: string): number => {
    io.err(`error: ${why}\nusage: orchestrator ${HQ_USAGE[verb]}`);
    return 2;
  };
  for (const [name, value] of Object.entries(flags)) {
    const bare = FLAGS[verb][name];
    if (bare === undefined) return usage(`fleet ${verb} takes no --${name}`);
    if (bare && value !== true)
      return usage(`--${name} takes no value (got \`${String(value)}\`)`);
    if (!bare && typeof value !== "string")
      return usage(`--${name} needs a value`);
  }
  const str = (name: string): string | undefined =>
    typeof flags[name] === "string" ? flags[name] : undefined;

  // `fleet exec` alone takes words that are not flags: the command, after `--`.
  const dashes = args.argv.indexOf("--");
  const command = dashes === -1 ? [] : args.argv.slice(dashes + 1);
  const stray = strayWords(
    dashes === -1 ? args.argv : args.argv.slice(0, dashes),
  );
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
  const repos = listOf(flags.repos);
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

/** Words before `--` that are neither a flag nor a flag's value. */
function strayWords(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith("--")) {
      out.push(a);
      continue;
    }
    const next = argv[i + 1];
    if (!a.includes("=") && next !== undefined && !next.startsWith("--")) i++;
  }
  return out;
}
