// `hq board ...`: the boards of a gateway from the command line.
//
// Some verbs are this CLI's own, because they are about the gateway and not about one board, or
// because a lead needs to hand work over and hear back: `list`, `create <name>`, `url`, `task
// create|complete` and `review open|revise|list|show` (a pushed range the workspace reviews:
// src/board/review.ts). Their options are in the verb table (src/commands/table.ts) and read strict. Every other
// verb is the upstream board CLI's (`@vercel/board`, the `vb` command), run AS IT IS with the board's
// URL and the gateway login this CLI already holds, so its verbs, flags, output and exit codes are the
// upstream's, not a copy of them:
//
//   hq board post dev "on it"          hq board read dev
//   hq board tasks create work "..."   hq board tasks claim work
//   hq board help                      every verb it has
//
// Our options (`board` in src/commands/table.ts) are read directly after `board`, up to the first word that is
// not one of them: past it, every word, flags included, belongs to the upstream verb.
//
// Which board: --board NAME, else GATEWAY_BOARD, else the workspace's name. A person in two teams signs
// in to each team's gateway (`hq login --server https://api.acme.example`) and names a board on the
// other one by its address: `--board ops@https://api.acme.example`, or the address `board url` prints
// (`--board https://api.acme.example/b/ops`). Each gateway is spoken to with its own login only.
// `board list --all` lists the boards of every gateway this machine is signed in to. `board list --gateway` asks the
// gateway itself (experimental: gateway.peers) for its own boards and for its peers', each with what waits on you.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import {
  Failure,
  ask,
  exitCodeOf,
  isSignedOut,
  printJson,
  type Access,
  type Terminal,
} from "../board/board-access.ts";
import {
  listAllGateways,
  listBoards,
  listWithPeers,
} from "../board/board-list.ts";
import { completeTask, createTask } from "../board/board-tasks.ts";
import { createClient, type ClientOptions } from "../client/client.ts";
import { savedCredential, serverKey, tokenFor } from "../client/credentials.ts";
import { messageOf } from "../client/errors.ts";
import { cleartextProblem, parseBoardAddress } from "../client/gateways.ts";
import { openName } from "../client/identity.ts";
import { runReview } from "../board/review.ts";
import { stripControls } from "../agent/status-osc.ts";
import {
  UsageError,
  VERBS,
  findVerb,
  parseLeading,
  parseVerb,
  synopsis,
  textOption,
  usageOf,
  type Values,
} from "./table.ts";

const BOARD_PACKAGE = "@vercel/board";

/**
 * The upstream version this CLI is tested with: this package's `config.board`, which root tests hold
 * equal to the exact dependency of packages/hq and of the gateway, and to the base image's
 * BOARD_CLI_VERSION (tests/cli-package.test.ts).
 */
export function boardVersion(): string {
  const file = new URL("../../package.json", import.meta.url);
  return JSON.parse(readFileSync(file, "utf8")).config.board;
}

/** The words after `board`, read. */
interface BoardWords {
  own: Values;
  /** The table's path (`board list`), or `board` for a verb of the upstream's, whose words are `args`. */
  verb: string;
  positionals: string[];
  help: boolean;
  args: string[];
}

/**
 * Reads the words after `board`: our options before the verb, then either one of our own verbs (its
 * options read strict, `board review open --repo x`) or the upstream's words, untouched. Throws UsageError.
 */
export function parseBoardArgs(words: string[]): BoardWords {
  const lead = parseLeading("board", words);
  const upstream = {
    own: lead.values,
    verb: "board",
    positionals: [],
    help: !!lead.values.help,
    args: lead.rest,
  };
  if (upstream.help) return upstream;
  const found = findVerb(["board", ...lead.rest]);
  if (found.path === "board") return upstream;
  if (!found.entry)
    throw new UsageError(
      found.rest[0] && !found.rest[0].startsWith("-")
        ? `unknown verb: ${found.path} ${found.rest[0]}`
        : `hq ${found.path} needs a verb`,
      found.path,
    );
  const { values, positionals, help } = parseVerb(found.path, found.rest);
  return {
    own: { ...lead.values, ...values },
    verb: found.path,
    positionals,
    help,
    args: lead.rest,
  };
}

/** A program and the words that come before its own. */
interface Program {
  command: string;
  prefix: string[];
}

/** Where the upstream CLI is: installed beside this package, else a `vb` on PATH (a pod's image has one). */
export function findBoardCli(
  env: NodeJS.ProcessEnv = process.env,
): Program | null {
  try {
    const pkg = createRequire(import.meta.url).resolve(
      `${BOARD_PACKAGE}/package.json`,
    );
    return {
      command: process.execPath,
      prefix: [path.join(path.dirname(pkg), "dist", "cli.mjs")],
    };
  } catch {
    /* not installed beside this CLI */
  }
  const { status } = spawnSync("vb", ["--version"], { env, stdio: "ignore" });
  return status === 0 ? { command: "vb", prefix: [] } : null;
}

// A terminal sends Ctrl-C and Ctrl-\\ to the whole foreground group, the upstream CLI included: this
// process ignores them while it runs and lets the CLI decide (as hq does, packages/hq/src/launch/programs.ts). What
// is sent to this process alone (a supervisor's SIGTERM, a hang-up) is passed on.
const FROM_TERMINAL: NodeJS.Signals[] = ["SIGINT", "SIGQUIT"];
const FORWARDED: NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];

/** Runs the upstream CLI in the foreground against a board; resolves to its exit code (128 + n for a signal). */
function runUpstream(
  args: string[],
  { url, bearer }: Access,
  { env }: Terminal,
): Promise<number> {
  const cli = findBoardCli(env);
  if (!cli)
    throw new Failure(
      `the board CLI is not installed here. Install it once: pnpm add --global ${BOARD_PACKAGE}@${boardVersion()}`,
      2,
    );
  // The token travels in the child's environment, never on its command line.
  const child = spawn(cli.command, [...cli.prefix, ...args], {
    stdio: "inherit",
    env: { ...env, BOARD_URL: url, BOARD_TOKEN: bearer },
  });
  const handlers = [
    ...FROM_TERMINAL.map((signal) => ({ signal, handle: () => {} })),
    ...FORWARDED.map((signal) => ({
      signal,
      handle: () => void child.kill(signal),
    })),
  ];
  for (const { signal, handle } of handlers) process.on(signal, handle);
  return new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) =>
      resolve(signal ? 128 + constants.signals[signal] : (code ?? 1)),
    );
  }).finally(() => {
    for (const { signal, handle } of handlers) process.off(signal, handle);
  });
}

/** `board --help`: this verb's usage, and for `board` itself the verbs that are this client's own. */
function helpOf(verb: string): string {
  if (verb !== "board") return `${usageOf(verb)}\n`;
  const own = Object.keys(VERBS).filter((k) => k.startsWith("board "));
  return `${usageOf(verb)}\n\nthis client's own board verbs (\`hq board help\` lists the board's):\n${own.map((k) => `  ${synopsis(k)}`).join("\n")}\n`;
}

/** Which gateway and board a command is about, and the settings it is run with there. */
interface Target {
  options: ClientOptions;
  board: string;
  /** Another gateway than the command's own. */
  isForeign: boolean;
}

function targetOf(
  own: Values,
  defaults: ClientOptions,
  { env, stdin }: Terminal,
): Target {
  const server = serverKey(textOption(own, "server") ?? defaults.server);
  const options: ClientOptions = {
    ...defaults,
    server,
    workspace: textOption(own, "workspace") ?? defaults.workspace,
    agent: textOption(own, "agent") ?? defaults.agent,
    root: textOption(own, "root") ?? defaults.root,
  };
  if (own["token-stdin"]) {
    options.token = stdin().trim();
    if (!options.token)
      throw new Failure("--token-stdin: no token on stdin", 2);
  } else if (own.server !== undefined && !env.GATEWAY_TOKEN) {
    // Another server on the command line means that server's saved login, not the default one's.
    options.token = savedCredential(server, env)?.token ?? "";
  }
  const wanted =
    textOption(own, "board") || env.GATEWAY_BOARD || options.workspace;
  // A plain name is the server's to judge. Only an address that names a gateway (`name@https://host`,
  // `https://host/b/name`) is parsed, and a bad one is said before anything is sent.
  if (!/@|^https?:\/\//i.test(wanted))
    return { options, board: wanted.toLowerCase(), isForeign: false };
  const at = parseAddress(wanted, server);
  if (at.home) return { options, board: at.board, isForeign: false };
  // Another gateway: its own saved login and nobody else's. The token of this command (--token-stdin,
  // GATEWAY_TOKEN, the default server's login) belongs to the gateway it was made for.
  return {
    options: {
      ...options,
      server: at.server,
      token: tokenFor(at.server, { env }),
    },
    board: at.board,
    isForeign: true,
  };
}

function parseAddress(address: string, server: string) {
  try {
    return parseBoardAddress(address, { server });
  } catch (e) {
    throw new Failure(messageOf(e), 2);
  }
}

/** Runs one verb. -> the exit code. Throws a Failure, or the error of a call. */
async function runVerb(
  { own, verb, positionals, args }: BoardWords,
  { options, board, isForeign }: Target,
  terminal: Terminal,
): Promise<number> {
  const { stdout, stderr } = terminal;
  const { server } = options;
  const url = `${server}/b/${board}`;
  // Naming the address needs no identity.
  if (verb === "board url") {
    stdout.write(`${url}\n`);
    return 0;
  }
  const client = createClient(options);
  // An agent's tool speaks on a board as an agent: a person's token is refused before anything is sent or the board
  // CLI is started.
  if (options.role === "agent") await client.requireAgent();
  const secret = !!options.token;
  const insecure = secret && cleartextProblem(server);
  if (insecure) throw new Failure(insecure, 1);
  // A review is the workspace's (its gateway's), not a board's: it is opened on --server, from the checkout under
  // --root.
  if (verb.startsWith("board review ")) {
    if (isForeign)
      throw new Failure(
        "a review is opened on the workspace's own gateway: name it with --server, not --board",
        2,
      );
    return runReview(verb.slice("board review ".length), own, positionals, {
      client,
      root: client.options.root,
      stdout,
      stderr,
    });
  }
  // An open server takes the name itself as the bearer.
  const name = openName(options.agent);
  const gateway: Access = {
    url: server,
    bearer: options.token || name,
    secret,
  };
  const at: Access = { ...gateway, url };
  switch (verb) {
    case "board list":
      if (own.all && own.gateway)
        throw new UsageError("--all or --gateway, not both", verb);
      if (own.all) return listAllGateways(gateway, name, terminal);
      if (own.gateway) return listWithPeers(gateway, terminal);
      return listBoards(gateway, terminal);
    case "board create":
      printJson(
        terminal,
        await ask(gateway, "POST", "/b", { name: positionals[0] }),
      );
      return 0;
    case "board task create":
      return createTask(own, positionals, at, terminal);
    case "board task complete":
      return runUpstream(completeTask(own, positionals), at, terminal);
    default:
      return runUpstream(args.length ? args : ["help"], at, terminal);
  }
}

/**
 * Runs `board <words>` (the words after `board`). `defaults` are the CLI's own settings (server, workspace, token,
 * agent). -> the exit code
 */
export async function runBoard(
  words: string[],
  defaults: ClientOptions,
  given: Partial<Terminal> = {},
): Promise<number> {
  const terminal: Terminal = {
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: () => readFileSync(0, "utf8"),
    ...given,
  };
  const { stdout, stderr } = terminal;
  let target: Target | null = null;
  try {
    const parsed = parseBoardArgs(words);
    if (parsed.help) {
      stdout.write(helpOf(parsed.verb));
      return 0;
    }
    target = targetOf(parsed.own, defaults, terminal);
    return await runVerb(parsed, target, terminal);
  } catch (e) {
    const { options, isForeign } = target ?? {};
    // Another gateway, and no login for it: that is what to do about it.
    const signIn =
      isForeign && !options?.token && isSignedOut(e)
        ? `: sign in to ${options?.server} first with \`hq login --server ${options?.server}\``
        : "";
    const usage =
      e instanceof UsageError ? `\n\n${usageOf(e.path || "board")}` : "";
    stderr.write(
      `error: ${stripControls(messageOf(e), { lines: true })}${signIn}${usage}\n`,
    );
    if (e instanceof UsageError) return 2;
    return e instanceof Failure ? e.exitCode : exitCodeOf(e);
  }
}
