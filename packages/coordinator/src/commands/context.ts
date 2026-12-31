// What every command is given, and how it says that it cannot do what was asked.
import type { Client, ClientOptions } from "../client/client.ts";
import { UsageError, textOption, type Values } from "./table.ts";

export interface Command {
  /** Its path in the verb table (`pod sync`). */
  verb: string;
  flags: Values;
  args: string[];
  client: Client;
  options: ClientOptions;
  version: string;
  log: (line: string) => void;
}

/** Runs a command. -> its exit code, when it is not 0 or the process must not wait for what is still open. */
export type Handler = (command: Command) => Promise<number | void>;

/** A command that ends with a message, and exit code 1. */
export class CommandError extends Error {}

/** A count given on the command line: a whole number, at least `min`. */
export function countOption(
  { flags, verb }: Command,
  name: string,
  fallback: number,
  min = 0,
): number {
  const given = textOption(flags, name);
  if (given === undefined) return fallback;
  const n = Number(given);
  if (!Number.isInteger(n) || n < min)
    throw new UsageError(
      `--${name} is a whole number${min ? ` of at least ${min}` : ""}`,
      verb,
    );
  return n;
}
