// What a message may hold: how long its text may be, and how many files it may carry.
import { badRequest } from "./support.ts";

export const TEXT_MAX = 10_000;
export const FILES_MAX = 10;

/** Refuses a message that holds too much; `field` is where a request says its files. */
export function checkMessage(
  text: string,
  attachments: readonly string[] = [],
  field = "attachments",
): void {
  if (text.length > TEXT_MAX)
    throw badRequest(
      `A message's text is at most ${TEXT_MAX.toLocaleString("en-US")} characters.`,
      "text_too_long",
    );
  if (attachments.length > FILES_MAX)
    throw badRequest(`${field}: a message carries at most ${FILES_MAX}`);
}
