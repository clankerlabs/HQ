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
//                   installed command defers to the one the project holds.)
//   anywhere else   it runs the coordinator client it carries (dist/coordinator, copied in when the
//                   package is packed), and an engine verb says where the engine is.
//
// HQ_HANDOVER=0 keeps the launcher from handing over. A handover says so in one line on stderr.
//
// Two verbs are hq's own, because they are about both parts: `status` (the HQ, the gateways this
// machine is signed in to, and the pod when it runs in one) and `doctor` (the engine's doctor and
// the coordinator's sign-ins, one exit code). Each asks the parts through their own commands.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  "bootstrap",
  "infra",
  "init",
  "repo",
  "standard",
  "replicator",
  "profiles",
  "where",
];
/** Engine verbs whose first word is the coordinator's (`pod`): matched on the first two words. */
export const ENGINE_PATHS = ["pod run", "pod runs"];
/** hq's own verbs: `status` and `doctor` report on each part, `version` names each. */
export const HQ_VERBS = ["status", "doctor", "version", "help"];

const STATUS_USAGE =
  "usage: hq status [--json]\n  what is here: the HQ, the gateways this machine is signed in to, the pod it runs in (exit 0 whatever is absent)\n";
const DOCTOR_USAGE =
  "usage: hq doctor [the engine doctor's options, --json]\n  the engine's doctor where the engine is, then each gateway's sign-in; exit non-zero when either fails\n";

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

function usage(table) {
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
    `${ENGINE_VERBS.join(" ")} pod run|runs   (the HQ, a laptop or CI; not in a pod)`,
  ]);
  rows.push([
    "hq",
    `${HQ_VERBS.join(" ")}   (status [--json], doctor: every part that is here)`,
  ]);
  const w = Math.max(...rows.map((r) => r[0].length));
  const lines = rows.map(([group, verbs]) => `  ${group.padEnd(w)}  ${verbs}`);
  return `usage: hq <verb> [args]   (options go after the verb; hq <verb> --help for one)\n\n${lines.join("\n")}\n`;
}

async function usageError(message, env) {
  process.stderr.write(
    `error: ${printable(message)}\n\n${usage(await verbTable(env))}`,
  );
  return 2;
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

/** This package on its own (installed from the registry or a tarball): no program beside it. */
const standalone = () =>
  !existsSync(path.join(PKG, "..", "coordinator", "bin", "coordinator.mjs"));

/**
 * The `hq` of the HQ that `from` is in: the nearest folder, from `from` upwards, that holds an
 * `.hq/` folder and its own `packages/hq`. Null outside an HQ.
 */
export function localHq(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, "packages", "hq", "bin", "hq.mjs");
    if (existsSync(path.join(dir, ".hq")) && existsSync(bin)) return bin;
    if (dir === path.dirname(dir)) return null;
  }
}

/** The HQ's own `hq` this launcher hands over to, or null: not a launcher, not in an HQ, or told not to. */
function handover(env, cwd = process.cwd()) {
  if (env.HQ_HANDOVER === "0" || !standalone()) return null;
  const bin = localHq(cwd);
  return bin && bin !== path.join(PKG, "bin", "hq.mjs") ? bin : null;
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

async function engine(env, verb, args) {
  const bin = engineBin(env);
  if (bin) return run(bin, args);
  if (!ENGINE_VERBS.includes(verb) && !ENGINE_PATHS.includes(verb))
    return usageError(`unknown verb \`${verb}\``, env);
  process.stderr.write(
    `error: the engine is not here; run \`pnpm hq ${verb}\` from your HQ (your copy of the HQ repository)\n`,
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

/** Run `node <bin> ...args` with its output captured: {code, out, err}. */
function capture(bin, args, env) {
  const r = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env,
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

/** The HQ the engine finds from here (`fleet list --json`), or null with the reason. */
function hqPart(env) {
  const bin = engineBin(env);
  if (!bin) return { hq: null, note: "the engine is not here" };
  const r = capture(bin, ["fleet", "list", "--json"], env);
  let list;
  try {
    list = JSON.parse(r.out);
  } catch {
    list = null;
  }
  if (r.code !== 0 || !list?.hq)
    return { hq: null, note: firstLine(r.err || r.out) || "no HQ found here" };
  const root = list.hq.root ?? null;
  return {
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

/** `hq status [--json]`: what is here, part by part. Exit 0 whatever is absent. */
function status(env, args) {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(STATUS_USAGE);
    return 0;
  }
  const json = args.includes("--json");
  const unknown = args.filter((a) => a !== "--json");
  if (unknown.length) {
    process.stderr.write(
      `error: hq status takes --json only, not \`${printable(unknown[0])}\`\n\n${STATUS_USAGE}`,
    );
    return 2;
  }
  const h = hqPart(env);
  const g = gatewaysPart(env);
  const p = podPart(env, json);
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ version: 1, hq: h.hq, gateways: g.gateways, pod: p.pod }, null, 2)}\n`,
    );
    return 0;
  }
  const lines = [];
  if (h.hq)
    lines.push(
      `hq: ${h.hq.repository ?? "(no repository)"} at ${h.hq.root}, ${h.hq.repos} repositories` +
        (h.hq.layout?.root ? `, checkouts under ${h.hq.layout.root}` : ""),
    );
  else lines.push(`hq: none (${h.note})`);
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
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

/**
 * `hq doctor [engine doctor options]`: the engine's doctor where the engine is, then the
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
      ? `${JSON.stringify({ version: 1, ok: code === 0, engine: engineReport, gateways: g.gateways }, null, 2)}\n`
      : `${lines.join("\n")}\n`,
  );
  return code;
}

/** Route one command line. Resolves to the exit code. */
export async function main(argv = process.argv.slice(2), env = process.env) {
  const [verb, ...rest] = argv;
  const local = handover(env);
  if (local) {
    // One line says which hq answers: the lines after it are the HQ's own.
    process.stderr.write(
      `hq: hq ${VERSION} (installed) runs the hq of the HQ at ${path.resolve(path.dirname(local), "..", "..", "..")}\n`,
    );
    return run(local, argv, { ...env, HQ_HANDOVER: "0" });
  }
  if (verb === undefined || verb === "-h" || verb === "--help") {
    process.stdout.write(usage(await verbTable(env)));
    return 0;
  }
  if (verb === "version" || verb === "--version") return version(env);
  if (verb === "status") return status(env, rest);
  if (verb === "doctor") return doctorBoth(env, rest);
  const table = await verbTable(env);
  if (verb === "help") {
    // `hq help <verb>`: that verb's usage, from the part that has it.
    if (rest[0] === "status" || rest[0] === "doctor") {
      process.stdout.write(rest[0] === "status" ? STATUS_USAGE : DOCTOR_USAGE);
      return 0;
    }
    if (rest.length && table?.TOP_WORDS.includes(rest[0]))
      return coordinator(env, argv);
    process.stdout.write(usage(table));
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
