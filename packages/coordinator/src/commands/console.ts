// What a command writes: data on stdout, messages on stderr (`hq: ...` for progress, `error: ...` for a failure).
// What reaches the console may come from an agent or a server: text is written without control characters, so it cannot
// move the cursor, set a title or write a status of its own to the developer's terminal.
import { stripControls } from "../agent/status-osc.ts";

export const plain = (text: string): string =>
  stripControls(text, { lines: true });

/** One line of JSON on stdout. */
export const print = (value: unknown): void =>
  console.log(JSON.stringify(value));

/** One line of JSON for each. */
export const printAll = (values: readonly unknown[]): void =>
  values.forEach(print);

export const printError = (message: string): void =>
  console.error(`error: ${plain(message)}`);

/** Progress on stderr, unless it was asked to be quiet. */
export const progressLog =
  (isQuiet: boolean) =>
  (line: string): void => {
    if (!isQuiet) console.error(`hq: ${plain(line)}`);
  };
