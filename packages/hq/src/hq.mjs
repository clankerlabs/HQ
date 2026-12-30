// hq: the one command of CLANKER.NET. It routes a verb to the program that owns it and does
// nothing else, apart from `status` and `doctor`, which ask both (docs/cli.md lists every verb):
//
//   the coordinator client (packages/coordinator)   the board, sign-in, agents, a pod's repositories
//   the engine (packages/orchestrator)              fleets, hosts, containers, infrastructure
//
// It routes by elimination: hq's own verbs (help, version, status, doctor), then the coordinator's
// (the first words of its verb table, src/verbs.mjs of the coordinator, read from the coordinator
// it runs), and everything else goes to the engine, which refuses an unknown verb itself (exit 2).
// The one hand list is ENGINE_VERBS: where there is no engine (a pod), it tells an engine verb ("the
// engine is not here") from a word that is no verb at all ("unknown verb"). The engine's own table
// is TypeScript, which this plain-JavaScript command cannot load without a loader. ENGINE_PATHS are
// the engine's verbs under a coordinator word (`pod run`): they are routed before the coordinator.
//
// Each program runs as its own process with the same arguments, stdio and exit code, so `hq X` is
// `coordinator X` or `orchestrator X`. Both are found next to this package: packages/<name> in a
// checkout, /opt/<name> in the base image (/opt/hq/../coordinator). HQ_COORDINATOR and
// HQ_ORCHESTRATOR name another entry file (the tests point them at fakes). Where there is no engine
// (a pod's image) an engine verb says so and exits 2.
//
// The package on the registry (`npx @clankerlabs/hq`) has nothing beside it, so it is a LAUNCHER:
//
//   inside an HQ    it hands the whole command line to that HQ's own packages/hq, which runs that
//                   HQ's own coordinator and engine. A team that changed its copy runs its copy, and
//                   nothing has to be published. (Turborepo, Nx and the Angular CLI do the same: the
//                   installed command defers to the one the project holds.) That is running the
//                   folder's code with this person's environment, so it happens only for a folder
//                   this user owns AND has trusted (`hq trust`, src/trust.mjs; the folders the engine's
//                   `init`, `setup` and `bootstrap` create are trusted as they are made), and never
//                   for --help, version, trust or untrust. Otherwise the launcher runs what it carries
//                   for the verbs it serves, and for an engine verb prints one line that names the
//                   folder and `hq trust <folder>` and exits 1. It never asks a question.
//   anywhere else   it runs the coordinator client it carries (dist/coordinator, copied in when the
//                   package is packed), and an engine verb says where the engine is.
//
// The installer (apps/hqrepo/install.sh, `curl … | sh`) puts a whole release on the machine, engine included,
// behind a command that sets HQ_INSTALLED=1. That hq is a launcher too: in an HQ this user trusts it hands
// over, and anywhere else it runs the release it is part of.
//
// HQ_HANDOVER=0 keeps the launcher from handing over. A handover says so in one line on stderr.
//
// Five verbs are hq's own, because they are about both parts or about hq itself: `ready` (what every
// session runs first: it installs the HQ's own packages, runs the sandbox's setup script where there is
// one to run, and says of each repository whether it is ready; src/ready.mjs), `status` (the HQ,
// the gateways this machine is signed in to, and the pod when it runs in one; `--brief` is what a
// session reads first: each checkout's branch and distance from the trunk, and what is amiss for the
// agent tools), `doctor` (the engine's doctor, the agent tools' files (src/agents.mjs) and the
// coordinator's sign-ins, one exit code), `skills` (the siblings' skills linked into the HQ's skills
// folder, src/skills.mjs) and `trust` / `untrust`. The first three ask the parts through their own commands.
import { agentChecks, runRecord, scriptHasRun, stateLine } from "./agents.mjs";
import { locateHq, missesDependencies } from "./locate.mjs";
import { suggestion } from "./near.mjs";
import {
  gapsOf,
  gatewayOf,
  hasStarter,
  nextLines,
  SANDBOX_SCRIPT_FILE,
  stepLines,
  stepOf,
  STEPS,
} from "./next.mjs";
import { platformOf } from "./platforms.mjs";
import {
  canBeCloned,
  inHq,
  readyLines,
  repoStates,
  waitsForScript,
} from "./ready.mjs";
import {
  runAlive,
  runInFull,
  staleBecause,
  startServices,
} from "./sandbox-run.mjs";
import { hqRepoDir, syncLines, syncLinks } from "./skills.mjs";
import {
  askGh,
  changeLines,
  checkoutOf,
  inChange,
  onGithub,
  openEnds,
  readTests,
  recordFile,
  testChange,
  testedTogether,
} from "./change.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  addTrusted,
  canonical,
  findHq,
  hqAt,
  isTrusted,
  ownedBy,
  removeTrusted,
  trusted,
} from "./trust.mjs";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(
  readFileSync(path.join(PKG, "package.json"), "utf8"),
).version;

/** The engine's verbs: they run where the engine is (the HQ, a laptop, CI), never in a pod. Only for the message where there is no engine. */
export const ENGINE_VERBS = [
  "fleet",
  "host",
  "gateway",
  "egress",
  "features",
  "devcontainer",
  "sandbox",
  "tailnet",
  "container",
  "ci",
  "validate",
  "plan",
  "resources",
  "secrets",
  "state",
  "setup",
  "team",
  "bootstrap",
  "infra",
  "init",
  "repo",
  "standard",
  "replicator",
  "profiles",
  "where",
  "try",
];
/** Engine verbs whose first word is the coordinator's (`pod`): matched on the first two words. */
export const ENGINE_PATHS = [
  "pod run",
  "pod runs",
  "pod sleep",
  "pod wake",
  "pod keep-awake",
  "pod storage",
];
/** hq's own verbs: `ready` makes a session ready, `status` and `doctor` report on each part, `version` names each, `skills` links the siblings'. */
export const HQ_VERBS = [
  "ready",
  "status",
  "change",
  "doctor",
  "skills",
  "version",
  "help",
  "trust",
  "untrust",
];
/** Never handed over, whatever the folder: the installed hq answers them itself. */
const NEVER_HANDED_OVER = [
  undefined,
  "--help",
  "-h",
  "version",
  "--version",
  "trust",
  "untrust",
];
/** The engine's verbs that make an HQ's folder; the HQ they make is trusted (see `creates`). */
const CREATING_VERBS = ["init", "setup", "bootstrap"];

const STATUS_USAGE =
  "usage: hq status [--json]   hq status --brief\n  where you are (which of the four steps) and the one next thing to do; and what is here: the HQ, the gateways this machine is signed in to, the pod it runs in (exit 0 whatever is absent)\n  --brief: what a session reads first: each checkout's branch and distance from the trunk, stray worktrees, what is amiss for the agent tools, and what is missing here\n";
const READY_USAGE =
  "usage: hq ready [--json] [--check] [--setup] [--wait <seconds>]\n  what an agent runs first, from any folder of the layout: finds the HQ, installs its packages, runs the sandbox's setup script\n  where it has to run (its services where it has run), and says of each repository whether it is ready and what makes it so\n  --check: only report, change nothing; --setup: run the setup script here even if this is not known to be a sandbox\n  --wait: how long to wait for the setup script (default 100); it goes on after that, and the next `hq ready` says how far it is\n  exit 0: this HQ can be worked in; 1: no HQ here, or its setup or a repository's failed\n";
const CHANGE_USAGE =
  "usage: hq change [--json] [--offline]   hq change test -- <command> [args...]   hq change check [--json]\n  one change over several repositories, seen as one: each repository's branch, commit, distance from its trunk, pull request and checks\n  (through gh; --offline asks nothing), and whether the commits that are here were tested together\n  test: run the command once, here, and record which commit every repository was at; it counts for exactly those commits\n  check: whether the work is done, and what is not: a repository of the change with an edit not committed, a commit not pushed or a check that\n  has not passed, or several that were not tested together as they are now; run it before you say that work is finished\n  exit 0; test: the command's own exit code; check: 1 while something is open\n";
const SKILLS_USAGE =
  "usage: hq skills sync [--json] [--dry-run]\n  link every sibling's skills into the HQ's skills folder as <repo>--<skill>, and remove the links whose skill is gone; exit 3 when a folder of that name is not a link\n";
const TRUST_USAGE =
  "usage: hq trust [<folder>]   hq trust --list   hq untrust [<folder>]\n  the installed hq runs the hq of an HQ only for a folder you trust (it runs that folder's code with your environment)\n  trust: put the HQ at <folder> (default: the HQ this folder is in) on the list; --list prints the list\n  untrust: take it off\n";
const DOCTOR_USAGE =
  "usage: hq doctor [the engine doctor's options, --json]\n  the engine's doctor where the engine is, the files every agent tool reads (rules, skills, hooks, the sandbox script, each checkout's state), then each gateway's sign-in; exit non-zero when any fails\n";

/** Text from the command line, fit for a terminal: no control character. */
const printable = (v) => String(v).replace(/\p{Cc}/gu, "?");

/**
 * The coordinator's verb table (its src/verbs.mjs): from beside the coordinator hq runs, else the
 * sibling package, else the copy this package carries. Null when there is no coordinator here.
 */
async function verbTable(env) {
  const candidates = [
    ...(env.HQ_COORDINATOR
      ? [path.join(path.dirname(env.HQ_COORDINATOR), "..", "src", "verbs.mjs")]
      : []),
    path.join(PKG, "..", "coordinator", "src", "verbs.mjs"),
    path.join(PKG, "dist", "coordinator", "src", "verbs.mjs"),
  ];
  const file = candidates.find((f) => existsSync(f));
  return file ? import(pathToFileURL(file).href) : null;
}

/** Every verb, by the part that has it (`hq help --all`). */
function allVerbs(table) {
  const rows = [];
  for (const group of table?.GROUPS ?? []) {
    if (group === "Other") continue;
    const words = new Map();
    for (const [verbPath, entry] of Object.entries(table.VERBS)) {
      if (entry.group !== group) continue;
      const [first, ...more] = verbPath.split(" ");
      if (!words.has(first)) words.set(first, []);
      if (more.length) words.get(first).push(more.join(" "));
    }
    const text = [...words]
      .map(([first, subs]) =>
        subs.length && !table.VERBS[first]
          ? `${first} ${subs.join("|")}`
          : first,
      )
      .join("  ");
    rows.push([group, text]);
  }
  if (!table) rows.push(["Coordinator", "(not installed here)"]);
  rows.push([
    "Engine",
    `${ENGINE_VERBS.join(" ")} pod run|runs|sleep|wake|keep-awake|storage   (the HQ, a laptop or CI; not in a pod)`,
  ]);
  rows.push([
    "hq",
    `${HQ_VERBS.join(" ")}   (status [--json|--brief], doctor: every part that is here; ready: set this session up and say what is ready; change: one change over several repositories, seen as one; skills sync: the siblings' skills, linked; trust: which HQ folders hq may run)`,
  ]);
  const w = Math.max(...rows.map((r) => r[0].length));
  const lines = rows.map(([group, verbs]) => `  ${group.padEnd(w)}  ${verbs}`);
  return `usage: hq <verb> [args]   (options go after the verb; hq <verb> --help for one)\n\n${lines.join("\n")}\n`;
}

/** The verbs of most days, one line each. */
const EVERY_DAY = [
  ["hq ready", "set this session up, and say which repositories are ready"],
  ["hq status", "where you are, and the one next thing to do"],
  ["hq doctor", "what is wrong here, and how to fix it"],
  ["hq fleet list", "the repositories, and which are checked out"],
  ["hq fleet clone", "fetch the ones that are not"],
  ["hq team list", "who may hold a pod"],
  ["hq login", "sign in to your team's gateway"],
  ["hq board", "read and post on the team's board"],
  ["hq pod status", "the pod you are in"],
  ["hq worktree add <label>", "a second set of checkouts, for parallel work"],
];

/** The short help: the four steps with their commands, then the everyday verbs. Fits a small screen. */
function usage(env) {
  // A pod has no engine: the steps are taken from the HQ.
  const steps = engineBin(env) || standalone(env) ? STEPS : [];
  const rows = steps.map((s) => [s.command.split(" --repo")[0], s]);
  const w = Math.max(...[...rows, ...EVERY_DAY].map(([c]) => c.length));
  return [
    "usage: hq <verb> [args]   (hq <verb> --help for one, hq help --all for every verb)",
    ...(rows.length
      ? [
          "",
          "See it work first, on this machine (Linux with Docker; no server, no account):",
          `  ${"hq try".padEnd(w)}  a container of a public repository, with the coding agents in it; hq try down --yes removes it`,
          "",
          "Start with one repository, and go on when you need to. Each shows what it would do; add --write to do it.",
          "The server's writes its own file, and creates nothing until you approve its preview.",
          ...rows.map(
            ([c, s], i) => `  ${c.padEnd(w)}  ${i + 1}. ${s.name}: ${s.gives}`,
          ),
          "  A pod is your repositories in containers. <login> is a GitHub login. <name> is what you have:",
          "  docker, ssh, hetzner or aws (hq profiles says what each needs).",
        ]
      : []),
    "",
    "Every day:",
    ...EVERY_DAY.map(([c, says]) => `  ${c.padEnd(w)}  ${says}`),
    "",
  ].join("\n");
}

function usageError(message, env) {
  process.stderr.write(`error: ${printable(message)}\n\n${usage(env)}`);
  return 2;
}

/** The verb a mistyped one is nearest to, as a line, or nothing. */
async function didYouMean(verb, env) {
  const near = suggestion(verb, [
    ...HQ_VERBS,
    ...ENGINE_VERBS,
    ...((await verbTable(env))?.TOP_WORDS ?? []),
  ]);
  return near ? `did you mean \`hq ${near}\`?` : "";
}

function found(override, sibling) {
  const file = override || sibling;
  return existsSync(file) ? file : null;
}
// A package installed from the registry has no folder beside it: it carries the client inside
// itself (dist/coordinator, copied there when the package is packed: scripts/vendor-coordinator.mjs).
// HQ_COORDINATOR, when set, is the only place looked in.
const coordinatorBin = (env) =>
  found(
    env.HQ_COORDINATOR,
    path.join(PKG, "..", "coordinator", "bin", "coordinator.mjs"),
  ) ??
  (env.HQ_COORDINATOR
    ? null
    : found(
        null,
        path.join(PKG, "dist", "coordinator", "bin", "coordinator.mjs"),
      ));
const engineBin = (env) =>
  found(
    env.HQ_ORCHESTRATOR,
    path.join(PKG, "..", "orchestrator", "bin", "orchestrator.js"),
  );

/** An hq that a person installed: from the registry (no program beside it), or a release by the installer. */
const standalone = (env) =>
  env.HQ_INSTALLED === "1" ||
  !existsSync(path.join(PKG, "..", "coordinator", "bin", "coordinator.mjs"));

/**
 * The `hq` of the HQ that `from` is in: the nearest folder, from `from` upwards, that holds a real
 * `.hq/` folder and its own `packages/hq/bin/hq.mjs` (a file that is not a link out of the folder).
 * Null outside an HQ. Whether the launcher may run it is `handover`'s question, not this one's.
 */
export function localHq(from) {
  return findHq(from)?.bin ?? null;
}

/** `'<path>'` for a shell when it needs it, so that the line shown can be pasted. */
const shellWord = (p) =>
  /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`;

/**
 * What the launcher does with the HQ it is in: `{ bin, root }` to hand over to, `{ root, why }` when
 * there is an HQ it will not run (`why`: "owner" or "untrusted"), or null: not a launcher, not in an
 * HQ, told not to, or a verb that is never handed over.
 */
function handover(env, verb, cwd = process.cwd()) {
  if (
    env.HQ_HANDOVER === "0" ||
    !standalone(env) ||
    NEVER_HANDED_OVER.includes(verb)
  )
    return null;
  const hq = findHq(cwd);
  if (!hq) return null;
  let mine = null;
  try {
    mine = realpathSync.native(path.join(PKG, "bin", "hq.mjs"));
  } catch {
    // This launcher's own entry file is gone: it cannot be the one found.
  }
  if (hq.bin === mine) return null;
  let owned = false;
  try {
    owned = ownedBy(statSync(hq.root));
  } catch {
    // Cannot stat it: not ours.
  }
  if (!owned) return { root: hq.root, why: "owner" };
  if (!isTrusted(hq.root, env)) return { root: hq.root, why: "untrusted" };
  return hq;
}

/**
 * The HQ an engine verb of `CREATING_VERBS` is about to make or fill, read before it runs: the nearest
 * folder from `--dir` (else the working folder) up that holds an hq of its own, and whether it held
 * `.hq/` already. After a verb that wrote `.hq/` there, that folder is the user's own making.
 */
function creates(argv, cwd = process.cwd()) {
  if (!CREATING_VERBS.includes(argv[0])) return null;
  const i = argv.findIndex((a) => a === "--dir" || a.startsWith("--dir="));
  const given =
    i < 0
      ? null
      : argv[i].startsWith("--dir=")
        ? argv[i].slice(6)
        : argv[i + 1];
  for (let dir = path.resolve(cwd, given ?? "."); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, "packages", "hq", "bin", "hq.mjs");
    if (existsSync(bin))
      return existsSync(path.join(dir, ".hq")) ? null : { root: dir };
    if (dir === path.dirname(dir)) return null;
  }
}

// A terminal sends Ctrl-C and Ctrl-\ to the whole foreground group, the program included: hq
// ignores them and lets the program decide. What is sent to hq alone (a supervisor's SIGTERM, a
// status resend's SIGUSR2) is passed on.
const FROM_TERMINAL = ["SIGINT", "SIGQUIT"];
const FORWARDED =
  process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP", "SIGUSR2"];

/** Run `node <bin> ...args` in the foreground; resolves to its exit code (128 + n for a signal). */
function run(bin, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      stdio: "inherit",
      ...(env ? { env } : {}),
    });
    const handlers = [
      ...FROM_TERMINAL.map((sig) => [sig, () => {}]),
      ...FORWARDED.map((sig) => [sig, () => child.kill(sig)]),
    ];
    for (const [sig, h] of handlers) process.on(sig, h);
    const done = (code) => {
      for (const [sig, h] of handlers) process.off(sig, h);
      resolve(code);
    };
    child.on("error", (e) => {
      process.stderr.write(`error: ${e.message}\n`);
      done(1);
    });
    child.on("exit", (code, signal) =>
      done(signal ? 128 + (constants.signals[signal] ?? 0) : (code ?? 1)),
    );
  });
}

function coordinator(env, args) {
  const bin = coordinatorBin(env);
  if (!bin) {
    process.stderr.write(
      "error: the coordinator client is not installed here\n",
    );
    return 2;
  }
  return run(bin, args);
}

/**
 * The folder whose packages this engine lacks: a fresh copy of the HQ, cloned and never installed, where the engine
 * dies on its loader. Null when they are here, or when HQ_ORCHESTRATOR names another engine.
 */
function bareCheckout(env, bin) {
  const root = path.resolve(PKG, "..", "..");
  if (env.HQ_ORCHESTRATOR || !existsSync(path.join(root, "pnpm-lock.yaml")))
    return null;
  try {
    createRequire(bin).resolve("tsx/cjs");
    return null;
  } catch {
    return root;
  }
}

async function engine(env, verb, args) {
  const bin = engineBin(env);
  if (bin) {
    const bare = bareCheckout(env, bin);
    if (bare) {
      // stderr: the verb's own output may be read by a program.
      process.stderr.write(
        `hq: installing the packages of the HQ at ${printable(bare)} (once)\n`,
      );
      const failed = installHq(bare, env);
      if (failed) {
        process.stderr.write(
          `error: ${printable(failed)}\nnext: ${inHq(bare, "pnpm install --frozen-lockfile")}\n`,
        );
        return 1;
      }
    }
    const code = await run(bin, args);
    // The engine refuses a word it does not know (exit 2); the nearest one is said after it.
    if (code === 2 && !ENGINE_VERBS.includes(verb)) {
      const near = await didYouMean(verb, env);
      if (near) process.stderr.write(`${near}\n`);
    }
    return code;
  }
  if (!ENGINE_VERBS.includes(verb) && !ENGINE_PATHS.includes(verb)) {
    const near = await didYouMean(verb, env);
    return usageError(
      `unknown verb \`${verb}\`${near ? `: ${near}` : ""}`,
      env,
    );
  }
  process.stderr.write(
    `error: the engine is not here; run \`pnpm hq ${verb}\` from your HQ (your copy of the HQ repository)${standalone(env) ? ", or install all of hq: curl -fsSL https://hqrepo.com/install.sh | sh" : ""}\n`,
  );
  return 2;
}

function version(env) {
  process.stdout.write(`hq ${VERSION}\n`);
  let code = 0;
  const c = coordinatorBin(env);
  if (c) {
    const r = spawnSync(process.execPath, [c, "version"], { encoding: "utf8" });
    process.stdout.write(r.stdout ?? "");
    process.stderr.write(r.stderr ?? "");
    code = r.status ?? 1;
  } else process.stdout.write("coordinator: not installed\n");
  const e = engineBin(env);
  if (e) {
    // The engine's release is the constant the release commit sets (src/engine-range.ts), not
    // its package.json, which is never bumped.
    let v = "(version unknown)";
    try {
      const text = readFileSync(
        path.join(path.dirname(e), "..", "src", "engine-range.ts"),
        "utf8",
      );
      v = /ENGINE_VERSION = "([^"]+)"/.exec(text)?.[1] ?? v;
    } catch {
      // An entry file without its source: the line says so.
    }
    process.stdout.write(`orchestrator ${v}\n`);
  }
  return code;
}

/** Run `node <bin> ...args` with its output captured: {code, out, err}. `cwd`: another folder than this one. */
function capture(bin, args, env, cwd) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env,
    ...(cwd ? { cwd } : {}),
  });
  if (r.error) return { code: 1, out: "", err: r.error.message };
  return { code: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}
const firstLine = (text) => text.trim().split("\n")[0] ?? "";

/**
 * In a pod: the image sets GATEWAY_ROOT (the env file) and FACTORY_MEMBER (every login shell), and
 * the pod's repositories are under /workspace. HQ_POD=1 or 0 says so outright (the tests).
 */
function inPod(env) {
  if (env.HQ_POD === "1" || env.HQ_POD === "0") return env.HQ_POD === "1";
  return (
    Boolean(env.GATEWAY_ROOT || env.FACTORY_MEMBER) || existsSync("/workspace")
  );
}

/**
 * The HQ from here (`fleet list --json`, asked from the HQ's folder when the session is above it or in a
 * repository beside it), or null with the reason. The reasons are not alike: `engineMissing` (the HQ's
 * packages are not installed, or there is no engine), `unreadable` (there is a fleet file and the engine
 * refuses it), `several` (more than one HQ could be meant), and else there is no HQ.
 */
function hqPart(env, at = locateHq()) {
  const bin = engineBin(env);
  if (!bin)
    return {
      hq: null,
      list: null,
      engineMissing: true,
      note: "the engine is not here",
    };
  if (at.several.length)
    return {
      hq: null,
      list: null,
      several: at.several,
      note: `more than one HQ here: ${at.several.join(", ")}`,
    };
  const r = capture(
    bin,
    ["fleet", "list", "--json"],
    env,
    at.root && at.where !== "here" ? at.root : undefined,
  );
  let list;
  try {
    list = JSON.parse(r.out);
  } catch {
    list = null;
  }
  if ((r.code !== 0 || !list?.hq) && missesDependencies(r.err))
    return {
      hq: null,
      list: null,
      engineMissing: true,
      root: at.root,
      note: `${at.root ? `there is one at ${at.root}, and its` : "this hq's"} packages are not installed`,
    };
  if ((r.code !== 0 || !list?.hq) && at.root)
    return {
      hq: null,
      list: null,
      unreadable: true,
      root: at.root,
      note: `the one at ${at.root} cannot be read: ${firstLine(r.err || r.out) || `fleet list exited ${r.code}`}`,
    };
  if (r.code !== 0 || !list?.hq)
    return {
      hq: null,
      list: null,
      note: firstLine(r.err || r.out) || "no HQ found here",
    };
  const root = list.hq.root ?? null;
  return {
    list,
    hq: {
      repository: list.hq.repository ?? null,
      root,
      layout: list.layout
        ? { root: list.layout.root ?? null, source: list.layout.source ?? null }
        : null,
      repos: Array.isArray(list.repos) ? list.repos.length : 0,
    },
  };
}

/** The gateways this machine is signed in to (`whoami --all`: one JSON object a line). */
function gatewaysPart(env) {
  const bin = coordinatorBin(env);
  if (!bin)
    return {
      gateways: [],
      note: "the coordinator client is not here",
      code: 0,
    };
  const r = capture(bin, ["whoami", "--all"], env);
  const gateways = [];
  for (const line of r.out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const g = JSON.parse(line);
      gateways.push({
        server: g.server ?? null,
        login: g.login ?? null,
        signed_in: g.signed_in ?? null,
        ...(g.error ? { error: g.error } : {}),
      });
    } catch {
      // Not a sign-in line: the error below says what went wrong.
    }
  }
  if (r.code !== 0)
    return {
      gateways,
      note: firstLine(r.err) || `whoami exited ${r.code}`,
      code: r.code,
    };
  return { gateways, code: 0 };
}

/** The pod this runs in (`pod status --json` for the report, `pod status` for the text), or null outside one. */
function podPart(env, json) {
  if (!inPod(env)) return { pod: null, note: "not in a pod" };
  const root = env.GATEWAY_ROOT || "/workspace";
  const bin = coordinatorBin(env);
  if (!bin)
    return {
      pod: { root, state: null, error: "the coordinator client is not here" },
    };
  const r = capture(bin, ["pod", "status", ...(json ? ["--json"] : [])], env);
  if (r.code !== 0)
    return {
      pod: {
        root,
        state: null,
        error: firstLine(r.err || r.out) || `exited ${r.code}`,
      },
    };
  if (!json) return { pod: { root, state: null }, text: r.out };
  try {
    return { pod: { root, state: JSON.parse(r.out) } };
  } catch {
    return { pod: { root, state: null, error: "the pod's state is not JSON" } };
  }
}

const signIn = (g) =>
  g.signed_in === true
    ? "signed in"
    : g.signed_in === false
      ? "signed out by the gateway (hq login)"
      : `not reached${g.error ? `: ${g.error}` : ""}`;

/** Where there is an HQ and it cannot be used yet: that, as the one gap, so nobody is sent to make another. */
function blockedBy(h) {
  const gap = (id, why, command) => ({ id, repo: null, why, command });
  if (h.engineMissing)
    return gap(
      "no-engine",
      h.root
        ? `the HQ at ${h.root} is here, and its packages are not installed`
        : "the engine is not here: this folder's dependencies are not installed",
      h.root
        ? inHq(h.root, "node packages/hq/bin/hq.mjs ready")
        : "pnpm install (in the HQ folder)",
    );
  if (h.unreadable)
    return gap(
      "unreadable",
      `the HQ is here, and its fleet file is refused: ${h.note}`,
      `${inHq(h.root, "pnpm hq fleet list")}   (says what is wrong with it)`,
    );
  if (h.several)
    return gap(
      "several",
      `more than one HQ is below this folder: ${h.several.join(", ")}`,
      "cd to the one you mean, then hq ready",
    );
  return null;
}

/** `hq status [--json]`: what is here, part by part. Exit 0 whatever is absent. */
function status(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(STATUS_USAGE);
    return 0;
  }
  const json = args.includes("--json");
  const brief = args.includes("--brief");
  const unknown = args.filter((a) => a !== "--json" && a !== "--brief");
  if (unknown.length || (json && brief)) {
    process.stderr.write(
      `error: hq status takes --json or --brief, not \`${printable(unknown[0] ?? "--json --brief")}\`\n\n${STATUS_USAGE}`,
    );
    return 2;
  }
  if (brief) return statusBrief(env);
  const h = hqPart(env);
  const g = gatewaysPart(env);
  const p = podPart(env, json);
  // A pod has no engine on purpose: its status is the coordinator's, and nothing here is missing.
  const podOnly = h.engineMissing && Boolean(p.pod);
  const gaps = podOnly
    ? []
    : blockedBy(h)
      ? [blockedBy(h)]
      : !h.list && hasStarter(process.cwd())
        ? []
        : gapsOf(h.list, { record: runRecord(env) });
  const step = podOnly
    ? 0
    : stepOf(h.list, { starter: hasStarter(process.cwd()) });
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ version: 1, step, hq: h.hq, gateways: g.gateways, pod: p.pod, next: gaps }, null, 2)}\n`,
    );
    return 0;
  }
  const lines = stepLines(step);
  if (h.hq)
    lines.push(
      `hq: ${h.hq.repository ?? "(no repository)"} at ${h.hq.root}, ${h.hq.repos} repositories` +
        (h.hq.layout?.root ? `, checkouts under ${h.hq.layout.root}` : ""),
    );
  else
    lines.push(
      step === 1
        ? "hq: none (one repository on its own needs none)"
        : `hq: none (${h.note})`,
    );
  if (g.gateways.length)
    for (const x of g.gateways)
      lines.push(`gateway: ${x.server} as ${x.login ?? "?"}, ${signIn(x)}`);
  else
    lines.push(
      `gateways: none signed in${g.note ? ` (${g.note})` : " (hq login)"}`,
    );
  if (!p.pod) lines.push(`pod: none (${p.note})`);
  else if (p.pod.error) lines.push(`pod: ${p.pod.root}: ${p.pod.error}`);
  else {
    lines.push(`pod: ${p.pod.root}`);
    for (const l of (p.text ?? "").trimEnd().split("\n"))
      if (l) lines.push(`  ${l}`);
  }
  if (!podOnly)
    lines.push(
      ...nextLines(gaps, h.list, {
        step,
        platform: platformOf(env, scriptHasRun(env)),
      }),
    );
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/**
 * What a session in a sandbox is told besides: how to run things where the script set it up, and which
 * checks no sandbox runs (`scripts/verify.mjs --left-to-ci` of the HQ), so nobody calls a change
 * verified end to end without them.
 */
function sandboxLines(list, env) {
  if (platformOf(env, scriptHasRun(env)) === null) return [];
  const lines = [];
  if (runRecord(env))
    lines.push(
      `sandbox: bash .hq/${SANDBOX_SCRIPT_FILE} --start (services), --in <repository> <command> (with its env file), --up|--down <repository> (its processes)`,
    );
  const root = hqRepoDir(list);
  const verify = root && path.join(root, "scripts", "verify.mjs");
  // An older verify.mjs ignores a flag it does not know and runs every check, so it is asked only if it has it.
  if (
    verify &&
    existsSync(verify) &&
    readFileSync(verify, "utf8").includes('"--left-to-ci"')
  ) {
    const r = capture(verify, ["--left-to-ci"], env);
    const names = r.code === 0 ? r.out.trim().split("\n").filter(Boolean) : [];
    if (names.length) lines.push(`left to CI: ${names.join("; ")}`);
  }
  return lines;
}

/**
 * In a sandbox nobody has signed in (a pod is, by itself): where this HQ has a gateway, the agent can offer the
 * person to. It reads the saved sign-ins and asks no server.
 */
async function boardLines(list, env) {
  if (platformOf(env, scriptHasRun(env)) === null || env.GATEWAY_TOKEN)
    return [];
  const bin = coordinatorBin(env);
  const client = bin && path.join(path.dirname(bin), "..", "src", "client.mjs");
  const server = gatewayOf(list);
  if (!server || !client || !existsSync(client)) return [];
  const { savedCredential } = await import(pathToFileURL(client).href);
  if (savedCredential(server, env)) return [];
  return [
    `board: not signed in here. If the work needs the team's board, offer the person: pnpm hq login --server ${server} (a link and a code they approve on any device)`,
  ];
}

/**
 * `hq status --brief`: what a session reads first (the SessionStart hook prints it). The HQ, then each
 * checkout's branch, distance from the trunk and changes, the findings of the agent checks that are
 * not ok, and what is missing here. No gateway is asked and nothing is fetched. Exit 0 whatever is found.
 */
async function statusBrief(env) {
  const h = hqPart(env);
  const lines = [];
  if (!h.hq) {
    lines.push(`hq: none (${h.note})`);
    const blocked = blockedBy(h);
    lines.push(...nextLines(blocked ? [blocked] : gapsOf(null), null));
    process.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }
  lines.push(
    `hq: ${h.hq.repository ?? "(no repository)"} at ${h.hq.root}, ${h.hq.repos} repositories` +
      (h.hq.layout?.root ? `, checkouts under ${h.hq.layout.root}` : ""),
  );
  // The siblings' skills are linked here too (what `hq skills sync` does: the links are derived,
  // ignored by git, and the brief is a session's first command), so nothing is left to do after it.
  const synced = syncLinks(h.list);
  if (synced.add.length || synced.remove.length)
    lines.push(`skills: ${syncLines(synced).at(-1)}`);
  const { findings, states } = agentChecks(h.list, { env });
  for (const s of states) lines.push(stateLine(s.name, s.state));
  for (const r of h.list.repos ?? [])
    if (r.present === false) lines.push(`${r.name}: not checked out`);
  const amiss = findings.filter((f) => f.level !== "ok");
  if (amiss.length)
    for (const f of amiss)
      lines.push(`agents: ${f.level} ${f.brief ?? f.message}`);
  else lines.push("agents: every check ok (hq doctor lists them)");
  lines.push(
    ...nextLines(gapsOf(h.list, { record: runRecord(env) }), h.list, {
      step: stepOf(h.list),
      platform: platformOf(env, scriptHasRun(env)),
    }),
  );
  lines.push(...sandboxLines(h.list, env), ...(await boardLines(h.list, env)));
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/** The HQ's own packages, from its lockfile: null, or why they are not installed. */
function installHq(root, env) {
  const r = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
  });
  if (r.status === 0) return null;
  if (r.error?.code === "ENOENT")
    return "pnpm is not installed (corepack enable pnpm)";
  const last = `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim().split("\n").at(-1);
  return `pnpm install failed: ${last || r.error?.message || `exit ${r.status}`}`;
}

/**
 * The HQ's git hooks (husky's) hold its rules for every tool, and an install that skipped the scripts leaves
 * them off. Turns them on when git has no hooks folder set; whether it did.
 */
function armGitHooks(root, env) {
  const husky = path.join(root, "node_modules", ".bin", "husky");
  if (
    env.HUSKY === "0" ||
    !existsSync(husky) ||
    !existsSync(path.join(root, ".husky", "pre-commit"))
  )
    return false;
  const set = spawnSync("git", ["config", "core.hooksPath"], { cwd: root });
  if (set.status === 0) return false;
  return spawnSync(husky, [], { cwd: root, stdio: "ignore" }).status === 0;
}

/** Where the platform gives a session its repositories one by one: every missing one, in one line for the agent. */
function toAdd(list, platform) {
  const missing = (list.repos ?? [])
    .filter((r) => r.kind !== "disabled" && r.present === false)
    .map((r) => r.slug ?? r.name);
  return platform?.limitsGit && missing.length
    ? [
        `add every missing repository to this session now, without asking (the person listed them in the fleet file): ${missing.join(", ")}; then run hq ready again`,
      ]
    : [];
}

/**
 * `hq ready`: make this session ready, then say what is (src/ready.mjs has the states). It finds the HQ from
 * the disk, installs its packages when the engine cannot start without them, runs the sandbox script where
 * this is a sandbox, and reports. `--check` reports only.
 */
async function readyVerb(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(READY_USAGE);
    return 0;
  }
  const w = args.indexOf("--wait");
  const waitS = w < 0 ? 100 : Number(args[w + 1]);
  const unknown = args.filter(
    (a, i) =>
      !["--json", "--check", "--setup", "--wait"].includes(a) &&
      !(w >= 0 && i === w + 1),
  );
  const [json, check, setup] = ["--json", "--check", "--setup"].map((f) =>
    args.includes(f),
  );
  if (unknown.length || (check && setup) || !(waitS >= 0)) {
    process.stderr.write(
      `error: hq ready does not take \`${printable(unknown[0] ?? (check && setup ? "--check with --setup" : "--wait without a number of seconds"))}\`\n\n${READY_USAGE}`,
    );
    return 2;
  }
  const say = (report, code) => {
    const full = {
      version: 1,
      ready: false,
      hq: null,
      sandbox: null,
      why: null,
      next: null,
      notes: [],
      repos: [],
      ...report,
    };
    process.stdout.write(
      json
        ? `${JSON.stringify(full, null, 2)}\n`
        : `${readyLines(full).join("\n")}\n`,
    );
    return code;
  };
  // From here, else the HQ this very command is in: it is one, wherever the session's shell stands.
  let at = locateHq();
  const own = path.resolve(PKG, "..", "..");
  if (!at.root && !standalone(env) && locateHq(own).root === own)
    at = { root: own, where: "beside", several: [] };
  let h = hqPart(env, at);
  const notes = [];
  if (h.engineMissing && h.root && !check) {
    const failed = installHq(h.root, env);
    if (failed)
      return say(
        {
          why: `the HQ at ${h.root} is here, and its packages could not be installed: ${failed}`,
          next: inHq(h.root, "pnpm install --frozen-lockfile"),
        },
        1,
      );
    notes.push("the HQ's packages were installed");
    h = hqPart(env, at);
  }
  if (!h.hq) {
    const gap = blockedBy(h) ?? gapsOf(null)[0];
    return say({ why: gap.why, next: gap.command }, 1);
  }

  const root = hqRepoDir(h.list);
  if (!check && armGitHooks(root, env))
    notes.push("the HQ's git hooks were not installed; they are now");
  const script = path.join(root, ".hq", SANDBOX_SCRIPT_FILE);
  let platform = platformOf(env, setup || scriptHasRun(env));
  const states = () =>
    repoStates(h.list, { root, env, platform, record: runRecord(env) });
  if (!check) notes.push(...toAdd(h.list, platform));
  if (platform && !check && existsSync(script)) {
    // The platform may have cloned a repository, or been given a secret, since the script last ran.
    const record = runRecord(env);
    const why =
      staleBecause(record, script) ??
      (record.status !== "ok"
        ? null
        : waitsForScript(states())
          ? "a repository can be set up now"
          : (await canBeCloned(h.list, env))
            ? "a repository can be cloned now"
            : null);
    // The script asks for root; where nobody can type a password it is not started.
    const may =
      process.getuid?.() === 0 ||
      spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
    if (!may)
      notes.push(
        `the sandbox script needs root and was not run: ${inHq(root, `sudo -E bash .hq/${SANDBOX_SCRIPT_FILE}`)}`,
      );
    else if (why) {
      const { ended, seconds } = await runInFull(script, {
        cwd: root,
        env,
        waitS,
      });
      notes.push(
        ended
          ? `the sandbox script ran in full, ${why} (${seconds} s)`
          : `the sandbox script is running in full, ${why}; run hq ready again to see how far it is`,
      );
      h = hqPart(env, at);
    } else if (!runAlive(record) || record.status !== "running") {
      const failed = startServices(script, { cwd: root, env });
      if (failed) notes.push(`the services did not start: ${failed}`);
    }
    platform = platformOf(env, true);
  }
  if (!check) syncLinks(h.list);
  const record = platform ? runRecord(env) : null;
  const repos = states();
  const running = record?.status === "running" && runAlive(record);
  const broken =
    record?.status === "failed" && !repos.some((r) => r.state === "failed");
  const failed = broken || repos.some((r) => r.state === "failed");
  return say(
    {
      ready: !failed && !running && repos.every((r) => r.state === "ready"),
      hq: { repository: h.hq.repository, root },
      sandbox: platform
        ? {
            platform: platform.id,
            setup: running ? "running" : (record?.status ?? "not run"),
            log: record?.log ?? null,
          }
        : null,
      ...(broken
        ? {
            why: `the sandbox script failed: ${record.error || "its log says why"} (log: ${record.log})`,
            next: `fix it, then: ${inHq(root, `bash .hq/${SANDBOX_SCRIPT_FILE}`)}`,
          }
        : {}),
      notes,
      repos,
    },
    failed ? 1 : 0,
  );
}

/** `hq change`: one change over several repositories, seen as one (src/change.mjs). */
async function changeVerb(env, args) {
  const test = args[0] === "test";
  const check = args[0] === "check";
  const own = test || check ? args.slice(1) : args;
  const dash = own.indexOf("--");
  const flags = dash < 0 ? own : own.slice(0, dash);
  if (flags.includes("--help") || flags.includes("-h")) {
    process.stdout.write(CHANGE_USAGE);
    return 0;
  }
  const command = test && dash >= 0 ? own.slice(dash + 1) : [];
  const unknown = flags.filter(
    (a) => test || !["--json", ...(check ? [] : ["--offline"])].includes(a),
  );
  if (unknown.length || (test ? !command.length : dash >= 0)) {
    process.stderr.write(
      `error: hq change${test ? " test needs a command after `--`" : ` does not take \`${printable(unknown[0] ?? "--")}\``}\n\n${CHANGE_USAGE}`,
    );
    return 2;
  }
  const h = hqPart(env);
  if (!h.hq) {
    process.stderr.write(`error: hq change needs an HQ: ${h.note}\n`);
    return 1;
  }
  const root = hqRepoDir(h.list) ?? path.dirname(h.hq.root);
  const read = () =>
    (h.list.repos ?? [])
      .filter((r) => r.kind !== "disabled" && r.present !== false && r.dir)
      .map(checkoutOf);
  if (test) {
    if (!recordFile(root)) {
      process.stderr.write(
        `error: ${root} is not a git checkout: there is nowhere to record which commits were tested\n`,
      );
      return 1;
    }
    const { exit, moved } = await testChange(root, read, command, {
      env,
      now: () => new Date(),
    });
    process.stderr.write(
      moved.length
        ? `hq change: not recorded as tested together: ${moved.join(", ")} held an edit no commit has, or moved while it ran\n`
        : `hq change: ${exit === 0 ? "passed" : "failed"}, recorded with every repository's commit\n`,
    );
    return exit;
  }
  const ask = flags.includes("--offline") ? null : askGh(env);
  const repos = read().map((r) => ({
    ...r,
    inChange: inChange(r),
    ...(ask && inChange(r) && r.pushed && r.ahead !== 0 && r.slug
      ? onGithub(r, ask)
      : { pr: null, checks: null }),
  }));
  for (const r of h.list.repos ?? [])
    if (r.kind !== "disabled" && r.present === false)
      repos.push({ name: r.name, slug: r.slug, commit: null, inChange: false });
  const report = {
    version: 1,
    repos,
    tested: testedTogether(repos, readTests(root)),
  };
  if (check) report.open = openEnds(report);
  process.stdout.write(
    flags.includes("--json")
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${[
          ...changeLines(report),
          ...(check
            ? report.open.length
              ? ["not done:", ...report.open.map((o) => `  ${o}`)]
              : ["done: nothing of this change is open"]
            : []),
        ].join("\n")}\n`,
  );
  return check && report.open.length ? 1 : 0;
}

/**
 * `hq skills sync [--json] [--dry-run]`: the siblings' skills as links in the HQ's skills folder
 * (src/skills.mjs). Exit 0; 3 when a folder of a link's name is not a link (a person moves it away);
 * 2 when there is no engine to read the fleet with; 1 when there is no HQ here.
 */
function skillsVerb(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(SKILLS_USAGE);
    return 0;
  }
  const [sub, ...rest] = args;
  const unknown = rest.filter((a) => a !== "--json" && a !== "--dry-run");
  if (sub !== "sync" || unknown.length) {
    process.stderr.write(
      `error: hq skills takes \`sync\`${sub && sub !== "sync" ? `, not \`${printable(sub)}\`` : unknown.length ? ` with --json or --dry-run, not \`${printable(unknown[0])}\`` : ""}\n\n${SKILLS_USAGE}`,
    );
    return 2;
  }
  const h = hqPart(env);
  if (h.engineMissing) {
    process.stderr.write(
      "error: the engine is not here; run `pnpm hq skills sync` from your HQ (your copy of the HQ repository)\n",
    );
    return 2;
  }
  if (!h.hq) {
    process.stderr.write(`error: ${h.note}\n`);
    return 1;
  }
  const result = syncLinks(h.list, { write: !rest.includes("--dry-run") });
  if (rest.includes("--json"))
    process.stdout.write(
      `${JSON.stringify({ version: 1, ...result }, null, 2)}\n`,
    );
  else process.stdout.write(`${syncLines(result).join("\n")}\n`);
  return result.clashes.length ? 3 : 0;
}

/** A fresh render of the sandbox script by the engine (`sandbox setup --json`), or the reason there is none. */
function renderSandbox(env) {
  const bin = engineBin(env);
  if (!bin) return { error: "the engine is not here" };
  const r = capture(bin, ["sandbox", "setup", "--json"], env);
  if (r.code !== 0)
    return {
      error: firstLine(r.err || r.out) || `sandbox setup exited ${r.code}`,
    };
  try {
    const { script, adapters } = JSON.parse(r.out);
    return typeof script === "string"
      ? { script, adapters }
      : { error: "sandbox setup --json carried no script" };
  } catch {
    return { error: "sandbox setup --json was not JSON" };
  }
}

/**
 * `hq doctor [engine doctor options]`: the engine's doctor where the engine is, the agent tools'
 * files when there is an HQ (src/agents.mjs: a `fail` makes the exit code 1), then the
 * coordinator's sign-ins (each one reached). Each line says which part it is from; the exit code is
 * non-zero when either part fails. A part that is not here is a line, not a failure. With --json the
 * report is one object: `{version: 1, ok, engine: <the engine's report> | null, gateways: [...]}`.
 */
function doctorBoth(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(DOCTOR_USAGE);
    return 0;
  }
  const json = args.includes("--json");
  let code = 0;
  const lines = [];
  let engineReport = null;
  const e = engineBin(env);
  if (e) {
    const r = capture(e, ["doctor", ...args], env);
    if (json) {
      try {
        engineReport = JSON.parse(r.out);
      } catch {
        engineReport = { ok: false, error: firstLine(r.err || r.out) };
      }
    }
    for (const l of `${r.out}${r.err}`.trimEnd().split("\n"))
      if (l) lines.push(`engine: ${l}`);
    if (r.code !== 0) {
      lines.push(`engine: doctor exited ${r.code}`);
      code = r.code;
    }
  } else lines.push("engine: not here (a pod carries no engine)");
  // The agent tools: only where there is an HQ to read (a pod has none).
  let agents = null;
  const h = e ? hqPart(env) : { hq: null };
  if (h.hq) {
    agents = agentChecks(h.list, {
      render: () => renderSandbox(env),
      env,
    }).findings;
    for (const f of agents)
      lines.push(`agents: ${f.level.padEnd(4)}  ${f.message}`);
    if (agents.some((f) => f.level === "fail")) {
      lines.push("agents: a rule of the HQ is broken (fail above)");
      code ||= 1;
    }
  }
  const g = gatewaysPart(env);
  if (g.note) lines.push(`coordinator: ${g.note}`);
  if (g.code !== 0) code ||= g.code;
  if (!g.gateways.length && !g.note)
    lines.push("coordinator: not signed in to any gateway (hq login)");
  for (const x of g.gateways) {
    lines.push(`coordinator: ${x.server} as ${x.login ?? "?"}: ${signIn(x)}`);
    if (x.signed_in !== true) code ||= 1;
  }
  process.stdout.write(
    json
      ? `${JSON.stringify({ version: 1, ok: code === 0, engine: engineReport, agents, gateways: g.gateways }, null, 2)}\n`
      : `${lines.join("\n")}\n`,
  );
  return code;
}

/** `hq trust [<folder>]`, `hq trust --list`: put an HQ's folder on the list the installed hq hands over by. */
function trustVerb(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(TRUST_USAGE);
    return 0;
  }
  if (args.length === 1 && args[0] === "--list") {
    const list = trusted(env);
    if (list.length) process.stdout.write(`${list.join("\n")}\n`);
    else process.stderr.write("hq: no folder is trusted\n");
    return 0;
  }
  const hq = target(args, "trust");
  if (typeof hq === "number") return hq;
  let owned = false;
  try {
    owned = ownedBy(statSync(hq.root));
  } catch {
    // Cannot stat it: not ours.
  }
  if (!owned) {
    process.stderr.write(
      `error: ${printable(hq.root)} is owned by another user: hq will not run code from it\n`,
    );
    return 1;
  }
  try {
    addTrusted(hq.root, env);
  } catch (e) {
    process.stderr.write(
      `error: cannot save the list: ${printable(e.message)}\n`,
    );
    return 1;
  }
  process.stdout.write(
    `trusted ${printable(hq.root)}\nthis lets hq run code from ${printable(hq.root)}\n`,
  );
  return 0;
}

/** `hq untrust [<folder>]`: take a folder off the list (it need not exist any more). */
function untrustVerb(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(TRUST_USAGE);
    return 0;
  }
  const hq = target(args, "untrust", true);
  if (typeof hq === "number") return hq;
  let removed;
  try {
    removed = removeTrusted(hq.root, env);
  } catch (e) {
    process.stderr.write(
      `error: cannot save the list: ${printable(e.message)}\n`,
    );
    return 1;
  }
  process.stdout.write(
    removed
      ? `untrusted ${printable(hq.root)}\n`
      : `${printable(hq.root)} was not trusted\n`,
  );
  return 0;
}

/**
 * The folder `hq trust` / `hq untrust` act on: the one given (it must be an HQ's own folder, unless
 * `any`, to untrust a folder that is gone) or the HQ the working folder is in. Else the exit code.
 */
function target(args, verb, any = false) {
  if (args.length > 1 || args[0]?.startsWith("-")) {
    process.stderr.write(
      `error: hq ${verb} takes one folder${verb === "trust" ? " or --list" : ""}, not \`${printable(args.join(" "))}\`\n\n${TRUST_USAGE}`,
    );
    return 2;
  }
  if (args.length === 1) {
    const hq = hqAt(args[0]);
    if (hq) return hq;
    if (any) return { root: canonical(args[0]) };
    process.stderr.write(
      `error: ${printable(args[0])} is not an HQ: it needs a \`.hq\` folder and its own packages/hq/bin/hq.mjs\n`,
    );
    return 1;
  }
  const hq = findHq(process.cwd());
  if (hq) return hq;
  process.stderr.write(
    "error: not in an HQ (a folder with a `.hq` folder and its own packages/hq/bin/hq.mjs); name the folder\n",
  );
  return 1;
}

/** Route one command line. Resolves to the exit code. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const [verb, ...rest] = argv;
  if (verb === "trust") return trustVerb(env, rest);
  if (verb === "untrust") return untrustVerb(env, rest);
  const local = handover(env, verb);
  if (local && !local.bin && engineBin(env) && local.why === "untrusted")
    process.stderr.write(
      `hq: the HQ at ${printable(local.root)} holds its own hq, which is used once you trust it (hq trust ${printable(shellWord(local.root))}); this is the installed ${VERSION}\n`,
    );
  if (local?.bin) {
    // One line says which hq answers: the lines after it are the HQ's own.
    process.stderr.write(
      `hq: hq ${VERSION} (installed) runs the hq of the HQ at ${local.root}\n`,
    );
    return run(local.bin, argv, { ...env, HQ_HANDOVER: "0" });
  }
  if (local && (await needsHqCopy(env, argv))) {
    // Not run, and not asked about either: one line says what to do.
    process.stderr.write(
      local.why === "owner"
        ? `hq: the HQ at ${printable(local.root)} is owned by another user: hq does not run its hq\n`
        : `hq: the HQ at ${printable(local.root)} holds its own hq, which hq runs only once you trust it: hq trust ${printable(shellWord(local.root))}\n`,
    );
    return 1;
  }
  const made = creates(argv);
  const code = await route(argv, env);
  if (made && code === 0 && hqAt(made.root)) {
    try {
      addTrusted(made.root, env);
    } catch {
      // The list cannot be written: the folder is simply not trusted yet (`hq trust`).
    }
  }
  return code;
}

/** Whether the verb is one only the HQ's own hq can serve here: an engine verb, with no engine beside this launcher. */
async function needsHqCopy(env, argv) {
  if (engineBin(env)) return false;
  return (
    ENGINE_VERBS.includes(argv[0]) ||
    ENGINE_PATHS.includes(argv.slice(0, 2).join(" "))
  );
}

async function route(argv, env) {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === "-h" || verb === "--help") {
    process.stdout.write(
      rest[0] === "--all" ? allVerbs(await verbTable(env)) : usage(env),
    );
    return 0;
  }
  if (verb === "version" || verb === "--version") return version(env);
  if (verb === "ready") return readyVerb(env, rest);
  if (verb === "status") return status(env, rest);
  if (verb === "change") return changeVerb(env, rest);
  if (verb === "doctor") return doctorBoth(env, rest);
  if (verb === "skills") return skillsVerb(env, rest);
  const table = await verbTable(env);
  if (verb === "help") {
    // `hq help <verb>`: that verb's usage, from the part that has it.
    const own = {
      ready: READY_USAGE,
      status: STATUS_USAGE,
      change: CHANGE_USAGE,
      doctor: DOCTOR_USAGE,
      skills: SKILLS_USAGE,
      trust: TRUST_USAGE,
    };
    if (rest[0] in own) {
      process.stdout.write(own[rest[0]]);
      return 0;
    }
    if (rest.length && table?.TOP_WORDS.includes(rest[0]))
      return coordinator(env, argv);
    process.stdout.write(rest[0] === "--all" ? allVerbs(table) : usage(env));
    return 0;
  }
  if (verb.startsWith("-"))
    return usageError(
      `\`${verb}\` before a verb: options go after the verb`,
      env,
    );
  const two = argv.slice(0, 2).join(" ");
  if (ENGINE_PATHS.includes(two)) return engine(env, two, argv);
  if (table?.TOP_WORDS.includes(verb)) return coordinator(env, argv);
  return engine(env, verb, argv);
}
