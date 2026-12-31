// The texts a runner writes: cut, cleaned, and with no credential in them.
import { redactText } from "../board/diff-safety.ts";
import { stripControls, stripInvisible } from "./status-osc.ts";

/** The most characters one message of an answer holds (the board's limit is 10,000). */
export const PART_CHARS = 9000;
/** What a run's message says before the answer has a first word. */
export const WORKING = "_working…_";

export const clip = (s: string, n: number): string =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** One log line as its owner may read it: a credential never leaves the pod, and no control character is in it. */
export function redactLine(m: string): string {
  return clip(redactText(stripControls(m, { lines: true })), 500);
}

// Text an agent wrote, as a card on the board shows it: no control character and no character that
// hides or reorders what is read (direction overrides, zero-width characters, tags). ACP asks a
// client to remove or reveal them in a permission request; they are removed.
export const cardText = (text: string, max: number): string =>
  clip(stripInvisible(stripControls(text)).trim(), max);
// The same for a block of several lines (a tool call's input).
export const cardBlock = (text: string, max: number): string =>
  clip(stripInvisible(stripControls(text, { lines: true })), max);

/**
 * An answer as the messages that hold it: cut at a line end where there is one in the second
 * half of a part. A cut never moves once text follows it, so a part already written stays as it is.
 */
export function splitParts(text: string, size = PART_CHARS): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size / 2) cut = size;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  parts.push(rest);
  return parts;
}
