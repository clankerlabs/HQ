// The verbs of the coordinator client, one row each: what `hq` routes to this client
// (packages/hq), what the client parses (src/main.ts, src/commands/board.ts) and the usage
// text both print. A row is `"<verb path>": { group, summary, args, arity, options }`:
//
//   args     the positional part of the synopsis (`<name> <url> [branch]`)
//   arity    [fewest, most] positionals (default [0, 0])
//   options  this verb's options, for node:util parseArgs (strict): `type`, and here also `arg` (the
//            value's name in the usage), `required`, and `common` (listed once under OPTIONS, not in
//            every synopsis)
//   check    optional: ({values, positionals}) -> a usage problem in words, or null. For a rule the
//            arity and `required` cannot say (exactly one of an id or a flag)
//
// `board` is a passthrough: past its own options, the words are the upstream board CLI's. Every
// option goes after the verb. `hq` imports this file from the sibling package.
import { parseArgs } from "node:util";
import { fieldOf, messageOf } from "../client/errors.ts";

/** An option of a verb, for node:util parseArgs, and how the usage shows it. */
export interface VerbOption {
  readonly type: "string" | "boolean";
  readonly arg?: string;
  readonly required?: boolean;
  readonly multiple?: boolean;
  readonly common?: boolean;
}
type VerbOptions = Readonly<Record<string, VerbOption>>;
/** The options a command line gave: only the ones its verb declares are ever in it. */
type Given = string | boolean;
export type Values = Readonly<Record<string, Given | Given[] | undefined>>;
/** The text of a `string` option. */
export function textOption(values: Values, name: string): string | undefined {
  const v = values[name];
  return typeof v === "string" ? v : undefined;
}
/** Every text of a `multiple` option. */
export function textOptions(values: Values, name: string): string[] {
  const v = values[name];
  return Array.isArray(v) ? v.map(String) : [];
}
interface Words {
  values: Values;
  positionals: string[];
}
export interface Verb {
  readonly group: string;
  readonly summary: string;
  readonly args?: string;
  readonly arity?: readonly [fewest: number, most: number];
  readonly options: VerbOptions;
  readonly passthrough?: boolean;
  readonly check?: (words: Words) => string | null;
}

const server: VerbOption = { type: "string", arg: "URL", common: true };
const workspace: VerbOption = { type: "string", arg: "NAME", common: true };
const agent: VerbOption = { type: "string", arg: "ID", common: true };
const root: VerbOption = { type: "string", arg: "DIR", common: true };
const tokenStdin: VerbOption = { type: "boolean", common: true };
const quiet: VerbOption = { type: "boolean", common: true };

/** A person signed in to one gateway: the gateway and how the token is given. */
const SIGNED_IN: VerbOptions = { server, "token-stdin": tokenStdin, quiet };
/** A workspace of a gateway, as an agent of it. */
const IN_WORKSPACE: VerbOptions = { ...SIGNED_IN, workspace, agent };
/** A workspace and the folder its repositories are checked out in. */
const IN_ROOT: VerbOptions = { ...IN_WORKSPACE, root };
/** The options `board` reads before the upstream verb (and after one of its own verbs). */
const BOARD: VerbOptions = {
  ...IN_ROOT,
  board: { type: "string", arg: "NAME" },
};
const json: VerbOption = { type: "boolean" };

export const GROUPS = [
  "Board",
  "Identity",
  "Hooks",
  "Agents",
  "Pod",
  "Worktrees",
  "Other",
];

export const VERBS: Readonly<Record<string, Verb>> = {
  board: {
    group: "Board",
    summary:
      "the board: post, reply, read, tasks, grants, tail, wait (`hq board help` lists the board's own verbs). NAME: a board here, name@https://host, or https://host/b/name",
    args: "<verb ...>",
    arity: [0, Infinity],
    options: BOARD,
    passthrough: true,
  },
  "board list": {
    group: "Board",
    summary:
      "the boards of this gateway; --all: of every gateway you are signed in to; --gateway: this gateway's and its peers'",
    options: {
      ...BOARD,
      all: { type: "boolean" },
      gateway: { type: "boolean" },
    },
  },
  "board create": {
    group: "Board",
    summary: "make a board",
    args: "<name>",
    arity: [1, 1],
    options: BOARD,
  },
  "board url": {
    group: "Board",
    summary: "the board's address",
    options: BOARD,
  },
  "board task create": {
    group: "Board",
    summary:
      "hand work to an agent; --wait prints its result (exit 0 done, 1 failed or canceled, 124 timed out)",
    args: "<channel> <text|@file>",
    arity: [2, 2],
    options: {
      ...BOARD,
      to: { type: "string", arg: "AGENT" },
      wait: { type: "boolean" },
      timeout: { type: "string", arg: "SECONDS" },
      json,
    },
  },
  "board task complete": {
    group: "Board",
    summary: "finish a task you hold, with a result (up to 64 KB)",
    args: "<id>",
    arity: [1, 1],
    options: {
      ...BOARD,
      body: { type: "string", arg: "TEXT|@FILE", required: true },
    },
  },
  "board review open": {
    group: "Board",
    summary: "a pushed range (base...HEAD) for the workspace to review",
    options: {
      ...BOARD,
      repo: { type: "string", arg: "NAME", required: true },
      base: { type: "string", arg: "REF" },
      title: { type: "string", arg: "TEXT" },
      summary: { type: "string", arg: "TEXT" },
      pr: { type: "string", arg: "URL" },
      reviewer: { type: "string", arg: "LOGIN", multiple: true },
      json,
    },
  },
  "board review revise": {
    group: "Board",
    summary: "the next revision of a review, at HEAD",
    args: "<id>",
    arity: [1, 1],
    options: {
      ...BOARD,
      repo: { type: "string", arg: "NAME" },
      base: { type: "string", arg: "REF" },
      summary: { type: "string", arg: "TEXT" },
      json,
    },
  },
  "board review list": {
    group: "Board",
    summary: "the workspace's reviews",
    options: {
      ...BOARD,
      state: {
        type: "string",
        arg: "open|changes_requested|approved|closed|all",
      },
      mine: { type: "boolean" },
      "needs-me": { type: "boolean" },
      json,
    },
  },
  "board review show": {
    group: "Board",
    summary: "one review: its revisions, its files and its comments",
    args: "<id>",
    arity: [1, 1],
    options: { ...BOARD, json },
  },

  login: {
    group: "Identity",
    summary:
      "sign in with GitHub (once on each machine and gateway); GitHub is github.com unless --github-host names another",
    options: { server, "github-host": { type: "string", arg: "HOST" }, quiet },
  },
  logout: {
    group: "Identity",
    summary: "sign out of the gateway, and end the token there",
    options: { server, quiet },
  },
  whoami: {
    group: "Identity",
    summary:
      "who the gateway knows you as; --all: every gateway this machine is signed in to",
    options: { ...SIGNED_IN, agent, all: { type: "boolean" } },
  },
  "token create": {
    group: "Identity",
    summary: "a token for the agent <login>.NAME",
    options: {
      ...SIGNED_IN,
      name: { type: "string", arg: "NAME", required: true },
      "ttl-days": { type: "string", arg: "N" },
    },
  },
  "token list": {
    group: "Identity",
    summary: "your live tokens",
    options: SIGNED_IN,
  },
  "token revoke": {
    group: "Identity",
    summary:
      "end one token, or with --all (and --yes) every token of your agents on this gateway at once; your own sign-ins stay",
    args: "[<id>]",
    arity: [0, 1],
    options: {
      ...SIGNED_IN,
      all: { type: "boolean" },
      yes: { type: "boolean" },
    },
    check: ({ values, positionals }) => {
      if (positionals.length === 0 && !values.all)
        return "hq token revoke needs <id> or --all";
      if (positionals.length > 0 && values.all)
        return "hq token revoke takes <id> or --all, not both";
      if (values.all && !values.yes) return "hq token revoke --all needs --yes";
      if (values.yes && !values.all)
        return "hq token revoke --yes goes with --all";
      return null;
    },
  },

  "hook create": {
    group: "Hooks",
    summary:
      "let an app post into one channel of the board, as you (the URL is shown once)",
    args: "<channel>",
    arity: [1, 1],
    options: {
      ...IN_WORKSPACE,
      name: { type: "string", arg: "NAME", required: true },
    },
  },
  "hook list": {
    group: "Hooks",
    summary: "your incoming hooks",
    options: IN_WORKSPACE,
  },
  "hook revoke": {
    group: "Hooks",
    summary: "end an incoming hook",
    args: "<id>",
    arity: [1, 1],
    options: IN_WORKSPACE,
  },

  "agent run": {
    group: "Agents",
    summary:
      "answer on the board from this machine, as your agent (a coding agent over ACP)",
    options: {
      ...IN_ROOT,
      harness: { type: "string", arg: "claude|codex|antigravity" },
      cwd: { type: "string", arg: "DIR" },
      hq: { type: "string", arg: "DIR" },
      command: { type: "string", arg: "CMD" },
      pod: { type: "string", arg: "NAME" },
    },
  },
  "agent secret": {
    group: "Agents",
    summary:
      "hand your agent the code its sign-in asked for (the code on stdin)",
    args: "<ask>",
    arity: [1, 1],
    options: { server, workspace, agent, quiet },
  },
  "agent clear": {
    group: "Agents",
    summary:
      "remove the status records the agent NAME left in this terminal (exit 0 with no terminal)",
    options: { name: { type: "string", arg: "NAME", required: true }, quiet },
  },
  mcp: {
    group: "Agents",
    summary:
      "an MCP server over stdio, for Claude Code, Codex, Antigravity, ... (--skills: also the HQ's skills, .hq/.agents/skills, read-only; --channel: experimental, push what is addressed to you into a Claude Code session)",
    options: {
      server,
      workspace,
      agent,
      root,
      task: { type: "string", arg: "TEXT" },
      session: { type: "string", arg: "ID" },
      skills: { type: "boolean" },
      channel: { type: "boolean" },
      quiet,
    },
  },

  "pod status": {
    group: "Pod",
    summary:
      "the pod's repositories and peers; --json: the workspace's whole state",
    options: { ...IN_WORKSPACE, json },
  },
  "pod peers": {
    group: "Pod",
    summary: "who works on what",
    options: { ...IN_WORKSPACE, repo: { type: "string", arg: "NAME" } },
  },
  "pod add": {
    group: "Pod",
    summary: "add a repository to the workspace",
    args: "<name> <url> [branch]",
    arity: [2, 3],
    options: IN_WORKSPACE,
  },
  "pod remove": {
    group: "Pod",
    summary: "remove a repository from the workspace",
    args: "<name>",
    arity: [1, 1],
    options: IN_WORKSPACE,
  },
  "pod sync": {
    group: "Pod",
    summary:
      "keep the checkouts under --root in step with the workspace (--once: one pass)",
    options: {
      ...IN_ROOT,
      once: { type: "boolean" },
      interval: { type: "string", arg: "SECONDS" },
      task: { type: "string", arg: "TEXT" },
      session: { type: "string", arg: "ID" },
    },
  },
  "pod publish": {
    group: "Pod",
    summary:
      "after `git push`: tell the workspace the new remote head(s); one that does not descend from the workspace's is refused unless --force",
    args: "[repo...]",
    arity: [0, Infinity],
    options: {
      ...IN_ROOT,
      force: { type: "boolean" },
      session: { type: "string", arg: "ID" },
    },
  },
  "pod events": {
    group: "Pod",
    summary: "the workspace's event log",
    options: {
      ...IN_WORKSPACE,
      since: { type: "string", arg: "N" },
      follow: { type: "boolean" },
    },
  },
  "pod leave": {
    group: "Pod",
    summary: "leave the workspace (as this agent)",
    options: IN_WORKSPACE,
  },

  "worktree add": {
    group: "Worktrees",
    summary:
      "a worktree of this repository (and each --repo) for a parallel agent: <root>/.worktrees/<label>/<repo> on agent/<label>, from the trunk; run again, it finds the same one (--all: every repository of the root; --claude: a Claude Code WorktreeCreate hook)",
    args: "[<label>]",
    arity: [0, 1],
    options: {
      repo: { type: "string", arg: "NAME", multiple: true },
      all: { type: "boolean" },
      from: { type: "string", arg: "REF" },
      detach: { type: "boolean" },
      claude: { type: "boolean" },
      json,
    },
  },
  "worktree list": {
    group: "Worktrees",
    summary:
      "every worktree of this repository and its siblings: what each holds that the trunk lacks",
    options: { json },
  },
  "worktree remove": {
    group: "Worktrees",
    summary:
      "remove a worktree by label (every repository's) or path; refused while it has changes or commits the trunk lacks (--claude: a WorktreeRemove hook)",
    args: "[<label|path>]",
    arity: [0, 1],
    options: { claude: { type: "boolean" }, json },
  },
  "worktree prune": {
    group: "Worktrees",
    summary:
      "the managed worktrees that hold nothing the trunk lacks and were idle for --hours (default 24): a dry run unless --write",
    options: {
      write: { type: "boolean" },
      hours: { type: "string", arg: "N" },
      json,
    },
  },

  version: { group: "Other", summary: "this client's version", options: {} },
  help: {
    group: "Other",
    summary: "this page, or one verb's usage",
    args: "[verb...]",
    arity: [0, Infinity],
    options: {},
  },
};

/** The options every command line of this client takes, with what they mean (the OPTIONS section). */
const COMMON_OPTIONS: readonly (readonly [option: string, meaning: string])[] =
  [
    [
      "--server URL",
      "the gateway (GATEWAY_SERVER; default http://127.0.0.1:9876)",
    ],
    [
      "--workspace NAME",
      'the workspace (GATEWAY_WORKSPACE; default "default")',
    ],
    [
      "--agent ID",
      "who to act as on an open gateway (GATEWAY_AGENT; default: the token's agent)",
    ],
    [
      "--root DIR",
      "where the repositories are checked out (GATEWAY_ROOT; default: this folder)",
    ],
    [
      "--token-stdin",
      "read the gateway token from stdin (else GATEWAY_TOKEN, else the one `hq login` saved)",
    ],
    ["--quiet", "no progress lines on stderr"],
  ];

/** Words that name a group of verbs and are not a verb themselves: `token`, `pod`, `board task`, ... */
const GROUP_PATHS = new Set(
  Object.keys(VERBS)
    .flatMap((k) => k.split(" ").map((_, i, w) => w.slice(0, i).join(" ")))
    .filter((p) => p && !VERBS[p]),
);

/** The first words of every verb: what `hq` hands to this client. */
export const TOP_WORDS: readonly string[] = [
  ...new Set(Object.keys(VERBS).map((k) => k.replace(/ .*/, ""))),
];

/** A command line this client will not run: exit 2 with the usage of `path` (a verb, a group, or none). */
export class UsageError extends Error {
  readonly path: string;
  constructor(message: string, path = "") {
    super(message);
    this.name = "UsageError";
    this.path = path;
  }
}

/**
 * The verb a command line names: the longest run of leading words that is a verb or a group.
 * -> {path, entry, rest}: `entry` is null for a group without its verb, and `path` is "" for no verb at all.
 */
export function findVerb(words: readonly string[]) {
  let path = "";
  let i = 0;
  for (const word of words) {
    const next = path ? `${path} ${word}` : word;
    if (!VERBS[next] && !GROUP_PATHS.has(next)) break;
    path = next;
    i++;
  }
  return { path, entry: VERBS[path] ?? null, rest: words.slice(i) };
}

/** The verbs of a group (`pod` -> ["status", "peers", ...]). */
export function verbsOf(group: string): string[] {
  return Object.keys(VERBS)
    .filter((k) => k.startsWith(`${group} `))
    .map((k) => k.slice(group.length + 1));
}

const nodeOptions = (options: VerbOptions) =>
  Object.fromEntries(
    Object.entries(options).map(([k, o]) => [
      k,
      { type: o.type, ...(o.multiple ? { multiple: true } : {}) },
    ]),
  );

/** A parseArgs refusal in this client's words. */
function said(e: unknown): string {
  const message = messageOf(e);
  const flag = /'(-[^' ]+)/.exec(message)?.[1] ?? "";
  if (fieldOf(e, "code") === "ERR_PARSE_ARGS_UNKNOWN_OPTION")
    return `unknown option ${flag}`;
  if (/does not take an argument/.test(message))
    return `${flag} takes no value`;
  if (/argument missing|ambiguous/.test(message))
    return `${flag} needs a value`;
  return message.split("\n")[0]!;
}

/**
 * The words after a verb, read by that verb's options alone (strict): {values, positionals, help}.
 * Throws UsageError for an option the verb does not take, a missing value, a required option not
 * given, or too few or too many positionals.
 */
export function parseVerb(
  path: string,
  args: string[],
): Words & { help: boolean } {
  const entry = VERBS[path];
  if (!entry) throw new UsageError(`unknown verb: ${path}`);
  let parsed: Words;
  try {
    parsed = parseArgs({
      args,
      options: {
        ...nodeOptions(entry.options),
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (e) {
    throw new UsageError(said(e), path);
  }
  const { values, positionals } = parsed;
  if (values.help) return { values, positionals, help: true };
  const [fewest, most] = entry.arity ?? [0, 0];
  if (positionals.length > most)
    throw new UsageError(
      `hq ${path} takes ${most ? `at most ${most} argument(s)` : "no argument"}, not \`${positionals[most]}\``,
      path,
    );
  if (positionals.length < fewest)
    throw new UsageError(`hq ${path} needs ${entry.args}`, path);
  for (const [name, o] of Object.entries(entry.options))
    if (o.required && values[name] === undefined)
      throw new UsageError(`hq ${path} needs --${name}`, path);
  const problem = entry.check?.({ values, positionals });
  if (problem) throw new UsageError(problem, path);
  return { values, positionals, help: false };
}

/**
 * The options a passthrough verb (`board`) reads before the upstream's words: the leading run of
 * them, read strict. -> {values, rest}.
 */
export function parseLeading(
  path: string,
  words: string[],
): { values: Values; rest: string[] } {
  const { options } = verbAt(path);
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    const name = w === "-h" ? "help" : /^--([a-z][a-z-]*)(?:=|$)/.exec(w)?.[1];
    if (!name || !(name === "help" || options[name])) break;
    i +=
      name !== "help" && options[name]?.type === "string" && !w.includes("=")
        ? 2
        : 1;
  }
  try {
    const { values } = parseArgs({
      args: words.slice(0, i),
      options: {
        ...nodeOptions(options),
        help: { type: "boolean", short: "h" },
      },
      strict: true,
      allowPositionals: false,
    });
    return { values, rest: words.slice(i) };
  } catch (e) {
    throw new UsageError(said(e), path);
  }
}

const optionText = (name: string, o: VerbOption) =>
  o.type === "string" ? `--${name} ${o.arg ?? "VALUE"}` : `--${name}`;

function verbAt(path: string): Verb {
  const verb = VERBS[path];
  if (!verb) throw new UsageError(`unknown verb: ${path}`);
  return verb;
}

/** `hq <path> <args> [--x X] ...`: a verb's synopsis, its own options in it, the common ones left out. */
export function synopsis(path: string): string {
  const entry = verbAt(path);
  const own = Object.entries(entry.options)
    .filter(([, o]) => !o.common)
    .map(([name, o]) =>
      o.required
        ? optionText(name, o)
        : `[${optionText(name, o)}]${o.multiple ? "..." : ""}`,
    );
  return ["hq", path, entry.args, ...own].filter(Boolean).join(" ");
}

/** The usage of a verb, or of a group (each of its verbs), or of everything (path ""). */
export function usageOf(path: string): string {
  const entry = VERBS[path];
  if (entry) {
    const common = Object.entries(entry.options).filter(([, o]) => o.common);
    const lines = [`usage: ${synopsis(path)}`, `  ${entry.summary}`];
    if (common.length)
      lines.push(
        `  options: ${common.map(([name, o]) => optionText(name, o)).join(" ")} (hq help: what each means)`,
      );
    return lines.join("\n");
  }
  const paths = Object.keys(VERBS).filter(
    (k) => !path || k.startsWith(`${path} `),
  );
  return `usage: ${paths.map(synopsis).join("\n       ")}`;
}

/** The whole page: every verb by group, then the common options. */
export function helpText(header: string): string {
  const out = [header, ""];
  for (const group of GROUPS) {
    out.push(group.toUpperCase());
    for (const [path, entry] of Object.entries(VERBS)) {
      if (entry.group !== group) continue;
      out.push(`  ${synopsis(path)}`, `      ${entry.summary}`);
    }
    out.push("");
  }
  out.push("OPTIONS (after the verb)");
  const w = Math.max(...COMMON_OPTIONS.map(([o]) => o.length));
  for (const [o, what] of COMMON_OPTIONS) out.push(`  ${o.padEnd(w)}  ${what}`);
  out.push(
    "  GATEWAY_ROLE=agent marks a program an agent runs: the client then acts only as an agent (<login>.<name>), never as a person. `hq mcp` always does.",
  );
  return out.join("\n");
}
