import { parseArgs, type ParseArgsConfig } from "node:util";
import { ActionNeededError } from "./action-needed.js";
import { UsageError, type Io, type VerbContext } from "./verb-io.js";
import { GROUP_ERRORS, USAGE_FOOTER, VERBS, type VerbSpec } from "./verbs.js";

export type { Io } from "./verb-io.js";

/**
 * The `orchestrator` CLI: ONE dispatcher over ONE verb table (verbs.ts). The
 * verbs, their flags and the text `help` prints are that table's; this file
 * lists none of them.
 *
 * - The verb is the longest run of leading words that is a key of the table
 *   (`secrets inbox open`, then `secrets inbox`, then `secrets`).
 * - Its flags are parsed by `node:util` `parseArgs` against the verb's own
 *   options, strictly: an unknown flag, a value given to a bare flag
 *   (`--dry-run=true`) or a flag missing its value is a usage error, so a
 *   typo is never read as "not given".
 * - `<verb> --help` (or `-h`) prints that verb's usage and exits 0; `help`,
 *   `--help` or `-h` alone print every verb's and exit 0.
 * - Exit 2 is the command being wrong: no verb, an unknown verb (so a caller
 *   workflow wired against a verb that does not exist fails loudly rather than
 *   "succeeding" at nothing), or a usage error, printed with the verb's usage.
 *   Exit 1 is a verb that ran and failed: `error: <message>`. A verb may
 *   also return 2 or 3 for an outcome of its own (`infra drift` exits 2 for
 *   drift); each says so in its usage.
 */

/** Every verb's usage, in the table's order, a block shared by several verbs once. */
function usageText(): string {
  const seen = new Set<string>();
  for (const spec of Object.values(VERBS))
    for (const block of spec.usage) seen.add(block);
  return `usage: hq <verb> [args]\n\n${[...seen].join("\n")}\n\n${USAGE_FOOTER}\n`;
}

/** One verb's usage, as a usage error or `<verb> --help` prints it. */
function verbUsage(spec: VerbSpec): string {
  return `usage: hq ${spec.usage.join("\n").replace(/^ +/, "")}`;
}

/** The verbs of a group (`setup` → `setup github-app`, `setup plan`, …). */
function groupUsage(prefix: string): string {
  const seen = new Set<string>();
  for (const [key, spec] of Object.entries(VERBS))
    if (key.startsWith(`${prefix} `))
      for (const block of spec.usage) seen.add(block);
  return `usage:\n${[...seen].join("\n")}`;
}

/** The longest leading run of `words` that names a verb. */
function findVerb(words: string[]): { key: string; n: number } | undefined {
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    const key = words.slice(0, n).join(" ");
    if (Object.hasOwn(VERBS, key)) return { key, n };
  }
  return undefined;
}

/** The longest leading run of `words` that is a group of verbs, when no verb matched. */
function findGroup(words: string[]): string | undefined {
  for (let n = Math.min(2, words.length); n >= 1; n--) {
    const prefix = words.slice(0, n).join(" ");
    if (Object.keys(VERBS).some((k) => k.startsWith(`${prefix} `)))
      return prefix;
  }
  return undefined;
}

type Options = NonNullable<ParseArgsConfig["options"]>;

/**
 * Why strict parsing refused `args`, in the CLI's words: read from the tokens
 * of a lenient pass (the strict pass only says that it refused).
 */
function parseProblem(
  key: string,
  args: string[],
  options: Options,
  fallback: string,
): string {
  const { tokens } = parseArgs({
    args,
    options,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  for (const t of tokens) {
    if (t.kind !== "option") continue;
    const o = options[t.name];
    if (!o) return `${key} takes no ${t.rawName}`;
    if (o.type === "boolean" && t.value !== undefined)
      return `${t.rawName} takes no value (got \`${t.value}\`)`;
    if (o.type === "string") {
      if (t.value === undefined) return `${t.rawName} needs a value`;
      if (!t.inlineValue && t.value.length > 1 && t.value.startsWith("-"))
        return `${t.rawName} needs a value (got \`${t.value}\`; write ${t.rawName}=${t.value} if that is the value)`;
    }
  }
  return fallback;
}

function usageError(io: Io, spec: VerbSpec, message: string): number {
  io.err(`error: ${message}`);
  io.err(verbUsage(spec));
  return 2;
}

/** Runs one invocation; returns the exit code. Exported so tests drive it without a subprocess. */
export async function run(argv: string[], io: Io): Promise<number> {
  // Words after `--` are never a verb or a flag (`fleet exec -- <command>`).
  const dash = argv.indexOf("--");
  const head = dash === -1 ? argv : argv.slice(0, dash);
  const wordAt: number[] = [];
  head.forEach((a, i) => {
    if (!a.startsWith("-")) wordAt.push(i);
  });
  const words = wordAt.map((i) => head[i]!);
  const asksHelp = head.some((a) => a === "--help" || a === "-h");

  if (words.length === 0 || words[0] === "help") {
    const asked = words[0] === "help" ? findVerb(words.slice(1)) : undefined;
    if (asked) {
      io.out(verbUsage(VERBS[asked.key]!));
      return 0;
    }
    io.out(usageText());
    // Asked for help (`help`, `--help`, `-h`): 0. Given nothing at all: 2, the
    // "you forgot the verb" exit, so a caller workflow that lost its argv
    // fails rather than prints usage and moves on.
    return words.length > 0 || asksHelp ? 0 : 2;
  }

  const found = findVerb(words);
  if (!found) {
    const group = findGroup(words);
    // `setup --help`: the group's verbs, asked for.
    if (asksHelp && group !== undefined && group === words.join(" ")) {
      io.out(groupUsage(group));
      return 0;
    }
    const groupError = group === undefined ? undefined : GROUP_ERRORS[group];
    if (groupError !== undefined) io.err(`error: ${groupError}`);
    else io.err(`orchestrator: unknown verb \`${words.join(" ")}\`\n`);
    // The whole list is hundreds of lines: a wrong word gets the way to it, not the list.
    io.err(
      group === undefined
        ? words.length === 0
          ? usageText()
          : "usage: hq <verb> [args]   (hq help lists the common verbs, hq help --all every one)"
        : groupUsage(group),
    );
    return 2;
  }

  const spec = VERBS[found.key]!;
  const verbWords = new Set(wordAt.slice(0, found.n));
  const rest = argv.filter((_, i) => !verbWords.has(i));
  if (asksHelp) {
    io.out(verbUsage(spec));
    return 0;
  }
  const options = spec.options as Options;
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: rest,
      options,
      strict: true,
      allowPositionals: true,
    });
  } catch (e) {
    return usageError(
      io,
      spec,
      parseProblem(found.key, rest, options, (e as Error).message),
    );
  }
  const ctx: VerbContext = {
    args: parsed.positionals,
    // Every option is a string, a repeated string or a bare flag (verbs.ts): never a repeated bare one.
    flags: parsed.values as VerbContext["flags"],
    argv: rest,
    io,
  };
  try {
    const handler = await spec.load();
    return await handler(ctx);
  } catch (e) {
    if (e instanceof UsageError) return usageError(io, spec, e.message);
    // An ActionNeededError says what a person must do; anything else is the
    // verb failing. Both are one line and exit 1.
    io.err(
      `error: ${e instanceof ActionNeededError || e instanceof Error ? e.message : String(e)}`,
    );
    return 1;
  }
}

/** Process entrypoint: real stdio, real env, exit code = `run`'s. Called by bin/orchestrator.js. */
export function main(argv: string[] = process.argv.slice(2)): void {
  run(argv, {
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
    env: process.env,
  }).then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`orchestrator: ${(e as Error).stack ?? e}\n`);
      process.exit(1);
    },
  );
}

if (require.main === module) main();
