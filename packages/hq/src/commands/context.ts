// What every verb of hq's own is.
import { UsageError } from "../shared/errors.ts";
import type { Env } from "../launch/programs.ts";
import { printable } from "../shared/text.ts";

export interface OwnVerb {
  usage: string;
  /** -> the exit code. */
  run: (args: readonly string[], env: Env) => number | Promise<number>;
}

/** The flags given, every one of them known. */
export function flagsOf(
  verb: string,
  args: readonly string[],
  known: readonly string[],
  usage: string,
): ReadonlySet<string> {
  const unknown = args.find((a) => !known.includes(a));
  if (unknown !== undefined)
    throw new UsageError(
      `hq ${verb} takes ${known.join(" or ")}, not \`${printable(unknown)}\``,
      usage,
    );
  return new Set(args);
}

export const print = (lines: readonly string[]) =>
  void process.stdout.write(`${lines.join("\n")}\n`);
export const printJson = (value: unknown) =>
  print([JSON.stringify(value, null, 2)]);
