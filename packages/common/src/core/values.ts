// Small questions every package asks of a value. No dependency and no DOM.

/** Whether `value` is an object with named fields: not null and not a list. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a caught value says of itself. */
export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** `text` as a regular expression that matches exactly it. */
export const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether two names are the same to GitHub: upper and lower case do not count. */
export const isSameName = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();
