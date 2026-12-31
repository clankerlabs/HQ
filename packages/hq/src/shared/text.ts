// Text for a terminal, and files read as text.
import { readFileSync } from "node:fs";

/** Text from the command line or the disk, fit for a terminal: no control character. */
export const printable = (text: string) => text.replace(/\p{Cc}/gu, "?");

export const firstLine = (text: string) => text.trim().split("\n")[0] ?? "";
export const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

export const plural = (n: number, one: string, many = `${one}s`) =>
  n === 1 ? one : many;

/** `'<path>'` for a shell when it needs it, so that the line shown can be pasted. */
const shellWord = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

/** A command line of the HQ, to paste from any folder. */
export const inHq = (root: string, command: string) =>
  `cd ${shellWord(root)} && ${command}`;

export const trustCommand = (root: string) =>
  `hq trust ${printable(shellWord(root))}`;

/** A file's text, or null when it cannot be read. */
export function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Text as JSON, or undefined when it is none. */
export function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
