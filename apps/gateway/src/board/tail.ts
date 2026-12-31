// A watcher's tail, as `vb tail` takes it on a command line: `firehose --label status=needs-agent`. Parsed strictly, so a
// flag it does not know is an error of whoever registers the watcher and never a filter quietly left out.
import { messageOf } from "@clankerlabs/common/core/values";
import { type Filters, hasCriteria } from "./filters.ts";

/** What a tail shows: the events its filters match, or with none of them every event about a message. */
export interface Tail {
  readonly filters: Filters;
  readonly hasCriteria: boolean;
  /** With `--all`: delivery receipts and renewed claims too. */
  readonly all: boolean;
}

/** The words of an expression as a shell would split it: whitespace separates, quotes group, `\` escapes. */
function wordsOf(expression: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote: string | null = null;
  for (let i = 0; i < expression.length; i++) {
    const char = expression.charAt(i);
    const escapes = char === "\\" && quote !== "'" && i + 1 < expression.length;
    if (escapes) word = (word ?? "") + expression.charAt(++i);
    else if (char === quote) quote = null;
    else if (quote) word += char;
    else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word);
      word = null;
    } else word = (word ?? "") + char;
  }
  if (quote) throw new Error(`unterminated ${quote}`);
  return word === null ? words : [...words, word];
}

const VALUED = new Set(["re", "by", "mentions", "label", "source", "text"]);
/** Whether `--mentions` takes the next word as its value: `@ada`, `ada@vercel.com`, or `me`. */
const isMention = (word: string | undefined): word is string =>
  word !== undefined &&
  !word.startsWith("-") &&
  (word === "me" || word.includes("@"));

/** The flags of a tail with their values in order, and its other words. Nothing after `--` is a flag. */
function flagsOf(words: readonly string[]): {
  readonly flags: ReadonlyMap<string, readonly string[]>;
  readonly positionals: readonly string[];
} {
  const flags = new Map<string, string[]>();
  const positionals: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i] ?? "";
    if (word === "--")
      return { flags, positionals: [...positionals, ...words.slice(i + 1)] };
    if (!word.startsWith("-") || word === "-") {
      positionals.push(word);
      continue;
    }
    const [, name = "", given] = /^--([^=]*)(?:=(.*))?$/s.exec(word) ?? [];
    if (name === "all") {
      if (given !== undefined) throw new Error("--all takes no value");
      flags.set(name, []);
      continue;
    }
    if (!VALUED.has(name))
      throw new Error(
        `${word.startsWith("--") ? `--${name}` : word.slice(0, 2)} isn't a filter`,
      );
    const next = words[i + 1];
    let value = given;
    if (value === undefined && name === "mentions")
      value = isMention(next) ? next : "me";
    if (
      value === undefined &&
      next !== undefined &&
      !(next.length > 1 && next.startsWith("-"))
    )
      value = next;
    if (value === undefined) throw new Error(`--${name} needs a value`);
    if (given === undefined && value === next) i++;
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { flags, positionals };
}

const LABEL_FILTER = /^[a-z0-9][a-z0-9_.-]*(=.*)?$/;
/** `pr` is any value of it, `status=open` that one, `state=open|draft` either. */
function labelFilter(value: string): NonNullable<Filters["label"]>[number] {
  if (!LABEL_FILTER.test(value))
    throw new Error(
      "--label: label filters look like key, key=value, or key=a|b",
    );
  const at = value.indexOf("=");
  return at === -1
    ? [value, null]
    : [value.slice(0, at), value.slice(at + 1).split("|")];
}

function filtersOf(expression: string): {
  readonly filters: Filters;
  readonly all: boolean;
} {
  const { flags, positionals } = flagsOf(wordsOf(expression));
  const [channel, ...rest] = positionals;
  if (rest.length > 0)
    throw new Error(`expected one channel, got: ${positionals.join(" ")}`);
  const last = (name: string): string | undefined =>
    flags.get(name)?.at(-1) || undefined;
  const upTo = (
    flag: string,
    value: string | undefined,
    max: number,
  ): string | undefined => {
    if (value && value.length > max)
      throw new Error(
        `${flag}: too big: expected string to have at most ${max} characters`,
      );
    return value;
  };
  const filters: Filters = {
    channel: channel || undefined,
    re: last("re")?.replace(/^#/, ""),
    by: last("by")?.replace(/^@/, ""),
    mentions: last("mentions")?.replace(/^@/, ""),
    label: flags.get("label")?.map(labelFilter),
    from: upTo("--from", last("source"), 165),
    text: upTo("--text", last("text"), 200),
  };
  return { filters, all: flags.has("all") };
}

/** The tail of watcher `id`, or an error that names the watcher and says what is wrong with it. */
export function parseTail(id: string, expression: string): Tail {
  try {
    const { filters, all } = filtersOf(expression);
    if (filters.mentions === "me")
      throw new Error('a watcher has no "me": use --mentions @handle');
    return { filters, hasCriteria: hasCriteria(filters), all };
  } catch (e) {
    throw new Error(`watch ${id}: ${messageOf(e)}`, { cause: e });
  }
}
