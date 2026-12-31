// hq: the one command of HQ (docs/cli.md lists every verb). It routes a verb to the program that owns it, with
// the same arguments, stdio and exit code:
//
//   the coordinator (packages/coordinator)   the board, sign-in, agents, a pod's repositories
//   the engine (packages/orchestrator)       fleets, hosts, containers, infrastructure
//
// It routes by elimination: hq's own verbs (src/commands/, which are about both parts or about hq itself), the engine's
// under a coordinator's word (`pod run`), the coordinator's (the first words of its verb table), and everything else goes to
// the engine, which refuses an unknown verb itself. Where there is no engine (a pod) an engine verb says so and exits 2.
//
// An hq that a person installed is a launcher as well (src/launch/launcher.ts). Two things install one: `npx @clankerlabs/hq`,
// a package that holds hq and the coordinator, built by scripts/build-package.ts; and the installer
// (apps/hqrepo/install.sh), which puts a whole release on the machine behind a command that sets HQ_INSTALLED=1.
import { readFileSync } from "node:fs";
import path from "node:path";
import { TOP_WORDS } from "../../coordinator/src/commands/table.ts";
import { change } from "./commands/change.ts";
import { doctor } from "./commands/doctor.ts";
import type { OwnVerb } from "./commands/context.ts";
import { ready } from "./commands/ready.ts";
import { skills } from "./commands/skills.ts";
import { status } from "./commands/status.ts";
import { trust, untrust } from "./commands/trust.ts";
import { Failure, UsageError } from "./shared/errors.ts";
import {
  allVerbs,
  ENGINE_PATHS,
  ENGINE_VERBS,
  HQ_VERBS,
  shortHelp,
} from "./commands/help.ts";
import {
  folderToMake,
  handoverOf,
  trustMade,
  type Handover,
} from "./launch/launcher.ts";
import {
  bareCheckout,
  capture,
  coordinatorBin,
  engineBin,
  installPackages,
  isInstalled,
  run,
  VERSION,
  type Env,
} from "./launch/programs.ts";
import { suggestion } from "./shared/suggestion.ts";
import { inHq, printable, trustCommand } from "./shared/text.ts";

const OWN_VERBS: Readonly<Record<string, OwnVerb>> = {
  ready,
  status,
  change,
  doctor,
  skills,
  trust,
  untrust,
};

const warn = (line: string) => void process.stderr.write(`${line}\n`);

/** Runs one command line. -> its exit code. */
export async function main(argv: readonly string[], env: Env): Promise<number> {
  try {
    const handover = handoverOf(env, argv[0]);
    if (handover?.kind === "run") {
      // One line says which hq answers: the lines after it are the HQ's own.
      warn(
        `hq: hq ${VERSION} (installed) runs the hq of the HQ at ${handover.root}`,
      );
      return await run(handover.bin, argv, { ...env, HQ_HANDOVER: "0" });
    }
    if (handover) warnRefusal(handover, argv, env);
    const made = folderToMake(argv);
    const code = await route(argv, env);
    if (made && code === 0) trustMade(made, env);
    return code;
  } catch (e) {
    if (!(e instanceof Failure)) throw e;
    process.stderr.write(
      `error: ${e.message}\n${e instanceof UsageError ? `\n${e.usage}` : ""}`,
    );
    return e.code;
  }
}

/** Says that the HQ's own hq is not run. An engine verb ends there, where this hq carries no engine to serve it with. */
function warnRefusal(
  { root, why }: Extract<Handover, { kind: "refuse" }>,
  argv: readonly string[],
  env: Env,
): void {
  const at = `the HQ at ${printable(root)}`;
  if (engineBin(env)) {
    if (why === "untrusted")
      warn(
        `hq: ${at} holds its own hq, which is used once you trust it (${trustCommand(root)}); this is the installed ${VERSION}`,
      );
    return;
  }
  if (!isEngineVerb(argv)) return;
  throw new Failure(
    why === "owner"
      ? `${at} is owned by another user: hq does not run its hq`
      : `${at} holds its own hq, which hq runs only once you trust it: ${trustCommand(root)}`,
  );
}

const twoWords = (argv: readonly string[]) => argv.slice(0, 2).join(" ");
const isEngineVerb = (argv: readonly string[]) =>
  ENGINE_VERBS.includes(argv[0] ?? "") || ENGINE_PATHS.includes(twoWords(argv));

const wantsHelp = (args: readonly string[]) => {
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  return own.includes("--help") || own.includes("-h");
};

/** The short help. A pod has no engine: the steps are taken from the HQ. */
const help = (env: Env) =>
  shortHelp({ withSteps: engineBin(env) !== null || isInstalled(env) });

function write(text: string): number {
  process.stdout.write(text);
  return 0;
}

async function route(argv: readonly string[], env: Env): Promise<number> {
  const [verb, ...args] = argv;
  switch (verb) {
    case undefined:
    case "-h":
    case "--help":
    case "help":
      return showHelp(argv, env);
    case "version":
    case "--version":
      return showVersion(env);
  }
  const own = OWN_VERBS[verb];
  if (own) return wantsHelp(args) ? write(own.usage) : own.run(args, env);
  if (verb.startsWith("-"))
    throw new UsageError(
      `\`${printable(verb)}\` before a verb: options go after the verb`,
      help(env),
    );
  return TOP_WORDS.includes(verb) && !ENGINE_PATHS.includes(twoWords(argv))
    ? run(coordinatorBin(env), argv)
    : runEngine(argv, env);
}

/** `hq help [<verb>]`: that verb's usage, from the part that has it. */
async function showHelp(argv: readonly string[], env: Env): Promise<number> {
  // `--help --all` is `help --all`.
  const word = argv[1];
  if (word === "--all") return write(allVerbs());
  const own = word && OWN_VERBS[word];
  if (own) return write(own.usage);
  if (word && TOP_WORDS.includes(word)) return run(coordinatorBin(env), argv);
  return write(help(env));
}

function showVersion(env: Env): number {
  const c = capture(coordinatorBin(env), ["version"], env);
  process.stderr.write(c.err);
  const engine = engineBin(env);
  write(
    `hq ${VERSION}\n${c.out}${engine ? `orchestrator ${engineVersion(engine)}\n` : ""}`,
  );
  return c.code;
}

/** The engine's release: the constant that the release commit sets, not its package.json, which is never bumped. */
function engineVersion(bin: string): string | undefined {
  const file = path.join(
    path.dirname(bin),
    "..",
    "src",
    "replica",
    "engine-range.ts",
  );
  return /ENGINE_VERSION = "([^"]+)"/.exec(readFileSync(file, "utf8"))?.[1];
}

/** The verb a mistyped one is nearest to, as words, or nothing. */
function didYouMean(verb: string): string | null {
  const near = suggestion(verb, [...HQ_VERBS, ...ENGINE_VERBS, ...TOP_WORDS]);
  return near && `did you mean \`hq ${near}\`?`;
}

async function runEngine(argv: readonly string[], env: Env): Promise<number> {
  const [verb = ""] = argv;
  const bin = engineBin(env);
  if (!bin) throw noEngine(argv, env);
  const bare = bareCheckout(env, bin);
  if (bare) {
    // stderr: the verb's own output may be read by a program.
    warn(`hq: installing the packages of the HQ at ${printable(bare)} (once)`);
    const failed = installPackages(bare, env);
    if (failed)
      throw new Failure(
        `${printable(failed)}\nnext: ${inHq(bare, "pnpm install --frozen-lockfile")}`,
      );
  }
  const code = await run(bin, argv);
  // The engine refuses a word it does not know (exit 2); the nearest one is said after it.
  if (code === 2 && !ENGINE_VERBS.includes(verb)) {
    const near = didYouMean(verb);
    if (near) warn(near);
  }
  return code;
}

function noEngine(argv: readonly string[], env: Env): Failure {
  const [verb = ""] = argv;
  if (!isEngineVerb(argv)) {
    const near = didYouMean(verb);
    return new UsageError(
      `unknown verb \`${printable(verb)}\`${near ? `: ${near}` : ""}`,
      help(env),
    );
  }
  const command = ENGINE_VERBS.includes(verb) ? verb : twoWords(argv);
  return new Failure(
    `the engine is not here; run \`pnpm hq ${command}\` from your HQ (your copy of the HQ repository)${isInstalled(env) ? ", or install all of hq: curl -fsSL https://hqrepo.com/install.sh | sh" : ""}`,
    2,
  );
}
