// `hq status`: where this folder is and the one next thing to do, and what is here, part by part. `--brief` is what a
// session reads first (the SessionStart hook prints it): it asks no gateway and fetches nothing. Exit 0 whatever is absent.
import { existsSync } from "node:fs";
import path from "node:path";
import { savedCredential } from "../../../coordinator/src/client/credentials.ts";
import {
  checkAgentTools,
  checkoutLine,
  readCheckouts,
} from "../agents/agent-checks.ts";
import { UsageError } from "../shared/errors.ts";
import {
  blockedBy,
  hqFolder,
  hqLine,
  readHere,
  type Fleet,
  type Gap,
  type Here,
} from "../fleet/fleet.ts";
import { readSignIns, signInText } from "../fleet/gateways.ts";
import {
  gapsOf,
  gatewayOf,
  hasStarter,
  nextLines,
  NO_HQ,
  stepLines,
  stepOf,
} from "../fleet/next.ts";
import { platformOf } from "../agents/platforms.ts";
import {
  capture,
  coordinatorBin,
  reasonOf,
  type Env,
} from "../launch/programs.ts";
import { runRecord, SANDBOX_SCRIPT_FILE } from "../launch/sandbox-run.ts";
import { syncLines, syncLinks } from "../agents/skills.ts";
import { parseJson } from "../shared/text.ts";
import { flagsOf, print, printJson, type OwnVerb } from "./context.ts";

const usage =
  "usage: hq status [--json]   hq status --brief\n  where you are (which of the four steps) and the one next thing to do; and what is here: the HQ, the gateways this machine is signed in to, the pod it runs in (exit 0 whatever is absent)\n  --brief: what a session reads first: each checkout's branch and distance from the trunk, stray worktrees, what is amiss for the agent tools, and what is missing here\n";

/**
 * In a pod: the image sets GATEWAY_ROOT (the env file) and FACTORY_MEMBER (every login shell), and
 * the pod's repositories are under /workspace. HQ_POD=1 or 0 says so outright (the tests).
 */
function isInPod(env: Env): boolean {
  if (env.HQ_POD === "1" || env.HQ_POD === "0") return env.HQ_POD === "1";
  return (
    Boolean(env.GATEWAY_ROOT || env.FACTORY_MEMBER) || existsSync("/workspace")
  );
}

interface Pod {
  root: string;
  /** What `pod status --json` says, or null with the error. */
  state: unknown;
  error?: string;
}

const podRoot = (env: Env) => env.GATEWAY_ROOT || "/workspace";

function readPod(env: Env): Pod {
  const root = podRoot(env);
  const r = capture(coordinatorBin(env), ["pod", "status", "--json"], env);
  if (r.code !== 0)
    return { root, state: null, error: reasonOf(r, "pod status") };
  const state = parseJson(r.out);
  return state === undefined
    ? { root, state: null, error: "the pod's state is not JSON" }
    : { root, state };
}

function podLines(env: Env): string[] {
  const root = podRoot(env);
  const r = capture(coordinatorBin(env), ["pod", "status"], env);
  if (r.code !== 0) return [`pod: ${root}: ${reasonOf(r, "pod status")}`];
  const lines = r.out.split("\n").filter(Boolean);
  return [`pod: ${root}`, ...lines.map((l) => `  ${l}`)];
}

function gatewayLines(env: Env): string[] {
  const { gateways, note } = readSignIns(env);
  return gateways.length
    ? gateways.map(
        (g) => `gateway: ${g.server} as ${g.login ?? "?"}, ${signInText(g)}`,
      )
    : [`gateways: none signed in (${note ?? "hq login"})`];
}

interface Place {
  /** The step this folder is on, 0 (none yet) to 4. */
  step: number;
  gaps: Gap[];
}

function placeOf(here: Here, env: Env): Place {
  const hasScript = hasStarter(process.cwd());
  if (here.kind === "found")
    return {
      step: stepOf(here.fleet),
      gaps: gapsOf(here.fleet, runRecord(env)),
    };
  const blocked = blockedBy(here);
  return {
    step: stepOf(null, hasScript),
    gaps: blocked ? [blocked] : hasScript ? [] : [NO_HQ],
  };
}

function statusJson(env: Env): number {
  const here = readHere(env);
  const inPod = isInPod(env);
  // A pod has no engine on purpose: its status is the coordinator's, and nothing here is missing.
  const { step, gaps } =
    inPod && here.kind === "no-engine"
      ? { step: 0, gaps: [] }
      : placeOf(here, env);
  const fleet = here.kind === "found" ? here.fleet : null;
  printJson({
    version: 1,
    step,
    hq: fleet && {
      repository: fleet.hq.repository,
      root: fleet.hq.root,
      layout: { root: fleet.layout.root, source: fleet.layout.source },
      repos: fleet.repos.length,
    },
    gateways: readSignIns(env).gateways,
    pod: inPod ? readPod(env) : null,
    next: gaps,
  });
  return 0;
}

function hereLine(here: Here, step: number): string {
  if (here.kind === "found") return hqLine(here.fleet);
  return step === 1
    ? "hq: none (one repository on its own needs none)"
    : `hq: none (${here.note})`;
}

function statusText(env: Env): number {
  const here = readHere(env);
  const parts = [
    ...gatewayLines(env),
    ...(isInPod(env) ? podLines(env) : ["pod: none (not in a pod)"]),
  ];
  if (isInPod(env) && here.kind === "no-engine") {
    print([hereLine(here, 0), ...parts]);
    return 0;
  }
  const { step, gaps } = placeOf(here, env);
  print([
    ...stepLines(step),
    hereLine(here, step),
    ...parts,
    ...nextLines(gaps, here.kind === "found" ? here.fleet : null, {
      step,
      platform: platformOf(env),
    }),
  ]);
  return 0;
}

/**
 * What a session in a sandbox is told besides: how to run things where the script set it up, and which
 * checks no sandbox runs (`scripts/verify.ts --left-to-ci` of the HQ), so nobody calls a change
 * verified end to end without them.
 */
function sandboxLines(fleet: Fleet, env: Env): string[] {
  if (!platformOf(env)) return [];
  const lines = runRecord(env)
    ? [
        `sandbox: bash .hq/${SANDBOX_SCRIPT_FILE} --start (services), --in <repository> <command> (with its env file), --up|--down <repository> (its processes)`,
      ]
    : [];
  const verify = path.join(hqFolder(fleet), "scripts", "verify.ts");
  if (existsSync(verify)) {
    const r = capture(verify, ["--left-to-ci"], env);
    const names = r.code === 0 ? r.out.split("\n").filter(Boolean) : [];
    if (names.length) lines.push(`left to CI: ${names.join("; ")}`);
  }
  return lines;
}

/**
 * In a sandbox nobody has signed in (a pod is, by itself): where this HQ has a gateway, the agent can offer the
 * person to. It reads the saved sign-ins and asks no server.
 */
function boardLines(fleet: Fleet, env: Env): string[] {
  if (!platformOf(env) || env.GATEWAY_TOKEN) return [];
  const server = gatewayOf(fleet);
  if (!server || savedCredential(server, env)) return [];
  return [
    `board: not signed in here. If the work needs the team's board, offer the person: pnpm hq login --server ${server} (a link and a code they approve on any device)`,
  ];
}

function brief(env: Env): number {
  const here = readHere(env);
  const platform = platformOf(env);
  if (here.kind !== "found") {
    print([
      `hq: none (${here.note})`,
      ...nextLines([blockedBy(here) ?? NO_HQ], null, { platform, step: 0 }),
    ]);
    return 0;
  }
  const { fleet } = here;
  // The siblings' skills are linked here too (what `hq skills sync` does: the links are derived,
  // ignored by git, and the brief is a session's first command), so nothing is left to do after it.
  const synced = syncLinks(fleet);
  const checkouts = readCheckouts(fleet);
  const amiss = checkAgentTools(fleet, checkouts, { env }).filter(
    (f) => f.level !== "ok",
  );
  print([
    hqLine(fleet),
    ...(synced.add.length || synced.remove.length
      ? [`skills: ${syncLines(synced).at(-1)}`]
      : []),
    ...checkouts.map(checkoutLine),
    ...fleet.repos
      .filter((r) => !r.present)
      .map((r) => `${r.name}: not checked out`),
    ...(amiss.length
      ? amiss.map((f) => `agents: ${f.level} ${f.brief ?? f.message}`)
      : ["agents: every check ok (hq doctor lists them)"]),
    ...nextLines(gapsOf(fleet, runRecord(env)), fleet, {
      step: stepOf(fleet),
      platform,
    }),
    ...sandboxLines(fleet, env),
    ...boardLines(fleet, env),
  ]);
  return 0;
}

export const status: OwnVerb = {
  usage,
  run(args, env) {
    const flags = flagsOf("status", args, ["--json", "--brief"], usage);
    if (flags.size > 1)
      throw new UsageError(
        "hq status takes --json or --brief, not both",
        usage,
      );
    if (flags.has("--brief")) return brief(env);
    return flags.has("--json") ? statusJson(env) : statusText(env);
  },
};
