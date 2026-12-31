// The same small questions as in `@clankerlabs/common/core/values`, written here as well: a release runs this folder
// alone, from a checkout with no package installed.
import { createHash } from "node:crypto";

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `text` as a regular expression that matches exactly it. */
export const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether two names are the same to GitHub: upper and lower case do not count. */
export const isSameName = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");
