// coordinator: the client of CLANKER.NET's coordination server. `hq` runs it for every verb of its table (src/commands/table.ts:
// the verbs, their options and the usage text, which `hq help` shows too); the image also runs it by this name.
//
// The board first: channels, threads, tasks, reviews, and the identity, hooks and agents that reach them. A pod's own
// repositories (keeping a workspace directory in sync, telling the workspace a pushed head, peers and events) are the
// `pod` group, which the image runs. The server itself is `gateway-server` (apps/gateway); this program never runs it.
//
// Each verb reads its own options, after the verb, strict: an option it does not take, or a verb this table does not
// have, exits 2 with the verb's usage. `board` reads its own options, then hands the upstream board CLI the rest
// (src/commands/board.ts). Exit 0 ok, 1 failure, 2 usage, 3 a conflict (409).
//
// GATEWAY_ROLE=agent marks a program an agent runs: the CLI then acts only under an agent's identity (<login>.<name>)
// and refuses a person's. `mcp` always does.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { runBoard } from "./commands/board.ts";
import {
  clearStatus,
  runAgent,
  sendSecret,
  serveMcp,
} from "./commands/agent.ts";
import {
  CommandError,
  type Command,
  type Handler,
} from "./commands/context.ts";
import { plain, printError, progressLog } from "./commands/console.ts";
import { login, logout, whoami } from "./commands/sign-in.ts";
import {
  addRepository,
  createHook,
  createToken,
  leaveWorkspace,
  listEvents,
  listHooks,
  listPeers,
  listTokens,
  publishHeads,
  removeRepository,
  revokeHook,
  revokeToken,
  showStatus,
  syncRepositories,
} from "./commands/workspace.ts";
import {
  addWorktree,
  listWorktrees,
  pruneWorktrees,
  removeWorktree,
} from "./commands/worktrees.ts";
import {
  clientOptions,
  createClient,
  type ClientOptions,
} from "./client/client.ts";
import { savedCredential } from "./client/credentials.ts";
import { messageWithCause } from "./client/errors.ts";
import { GatewayError } from "./client/http.ts";
import {
  UsageError,
  findVerb,
  helpText,
  parseVerb,
  textOption,
  usageOf,
  verbsOf,
  type Values,
} from "./commands/table.ts";

const VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

const showVersion: Handler = async () => console.log(`coordinator ${VERSION}`);

const showHelp: Handler = async ({ args }) => {
  if (!args.length) return console.log(helpPage());
  const { path: verb, rest } = findVerb(args);
  if (!verb || rest.length)
    throw new UsageError(`unknown verb: ${args.join(" ")}`);
  console.log(usageOf(verb));
};

const HANDLERS: Readonly<Record<string, Handler>> = {
  login,
  logout,
  whoami,
  "token create": createToken,
  "token list": listTokens,
  "token revoke": revokeToken,
  "hook create": createHook,
  "hook list": listHooks,
  "hook revoke": revokeHook,
  mcp: serveMcp,
  "agent run": runAgent,
  "agent secret": sendSecret,
  "agent clear": clearStatus,
  "pod status": showStatus,
  "pod add": addRepository,
  "pod remove": removeRepository,
  "pod sync": syncRepositories,
  "pod publish": publishHeads,
  "pod peers": listPeers,
  "pod events": listEvents,
  "pod leave": leaveWorkspace,
  "worktree add": addWorktree,
  "worktree list": listWorktrees,
  "worktree remove": removeWorktree,
  "worktree prune": pruneWorktrees,
  version: showVersion,
  help: showHelp,
};

/**
 * What an agent's tool (GATEWAY_ROLE=agent) may do without an identity of its own: read the usage and say who it is.
 * Everything else is refused under a person's token (the client checks it before its first call). `mcp` asks for
 * itself: it answers the protocol whoever it is run as, and each tool call refuses a person's identity with the
 * reason, so an agent is told why instead of finding no server. `agent clear` only writes to the terminal.
 */
const NEEDS_NO_IDENTITY = new Set([
  "help",
  "version",
  "whoami",
  "mcp",
  "agent clear",
  "worktree add",
  "worktree list",
  "worktree remove",
  "worktree prune",
]);
/** Signing a person in or out is a person's, never an agent tool's. */
const PERSON_ONLY = new Set(["login", "logout"]);

function helpPage(): string {
  const { server, workspace } = clientOptions();
  return helpText(
    `coordinator ${VERSION} (server: ${server}, workspace: ${workspace})`,
  );
}

/** The verb a command line names, with its words read. `help`: its usage is asked for. */
function readCommand(argv: readonly string[]) {
  const { path: verb, entry, rest } = findVerb(argv);
  const [next] = rest;
  if (!verb)
    throw new UsageError(
      next?.startsWith("-")
        ? `\`${next}\` before a verb: options go after the verb`
        : `unknown verb: ${next}`,
    );
  if (entry) return { verb, ...parseVerb(verb, rest) };
  if (next === "--help" || next === "-h")
    return { verb, values: {}, positionals: [], help: true };
  const verbs = verbsOf(verb).join("|");
  throw new UsageError(
    next && !next.startsWith("-")
      ? `unknown verb: ${verb} ${next} (hq ${verb} ${verbs})`
      : `hq ${verb} needs a verb: ${verbs}`,
    verb,
  );
}

/** The client's settings: the environment's, and over them the command line's. */
function optionsOf(flags: Values, verb: string): ClientOptions {
  const options = clientOptions();
  for (const name of [
    "server",
    "workspace",
    "agent",
    "root",
    "task",
    "session",
  ] as const)
    options[name] = textOption(flags, name) ?? options[name] ?? "";
  options.root = path.resolve(options.root);
  if (flags["token-stdin"]) {
    options.token = readFileSync(0, "utf8").trim();
    if (!options.token)
      throw new UsageError("--token-stdin: no token on stdin", verb);
  } else if (flags.server !== undefined && !process.env.GATEWAY_TOKEN) {
    // A --server on the command line means that server's saved login.
    options.token = savedCredential(options.server)?.token ?? "";
  }
  return options;
}

/** Whether whoever runs it may run this command here. */
async function checkCaller({ verb, options, client }: Command): Promise<void> {
  if (PERSON_ONLY.has(verb)) {
    // A pod's programs are an agent's, whoever types them: a person's token saved there would be readable by every
    // process of the pod. The pod is told by its broker's socket.
    const broker =
      process.env.FACTORY_BROKER_SOCKET || "/run/factory/broker.sock";
    if (existsSync(broker))
      throw new CommandError(
        `hq ${verb} is run on your own machine, not in a pod: a token saved in a pod is readable by every process there`,
      );
    if (options.role === "agent")
      throw new CommandError(
        `hq ${verb} is a person's: an agent's tool does not sign anyone in or out`,
      );
  }
  if (options.role === "agent" && !NEEDS_NO_IDENTITY.has(verb))
    await client.requireAgent();
}

async function run(argv: readonly string[]): Promise<number | void> {
  const [first, ...rest] = argv;
  if (first === undefined || first === "--help" || first === "-h")
    return console.log(helpPage());
  if (first === "--version") return console.log(`coordinator ${VERSION}`);
  if (first === "board") return runBoard(rest, clientOptions());
  const { verb, values: flags, positionals: args, help } = readCommand(argv);
  if (help) return console.log(usageOf(verb));
  const handler = HANDLERS[verb];
  if (!handler)
    throw new CommandError(
      `hq ${verb} is in the verb table and not in this program`,
    );
  const options = optionsOf(flags, verb);
  const log = progressLog(!!flags.quiet);
  const client = createClient(options, { log });
  const command = { verb, flags, args, client, options, version: VERSION, log };
  await checkCaller(command);
  return handler(command);
}

/** Says what went wrong. -> the exit code */
function explain(e: unknown): number {
  if (e instanceof UsageError) {
    printError(`${e.message}\n\n${e.path ? usageOf(e.path) : helpPage()}`);
    return 2;
  }
  if (e instanceof GatewayError) {
    // A server's refusal, as it is: a program may read it.
    console.error(
      typeof e.data === "string" ? plain(e.data) : JSON.stringify(e.data),
    );
    return e.status === 409 ? 3 : 1;
  }
  printError(messageWithCause(e));
  return 1;
}

/** The whole program. The process ends by itself when nothing is left to do, or now with the code a command gives. */
export async function main(argv: readonly string[]): Promise<void> {
  const code = await run(argv).catch(explain);
  if (code !== undefined) process.exit(code);
}
