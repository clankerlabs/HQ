// Text that somebody else wrote, before it is kept or shown.

/** Does it hold a control character, a line break and a tab included? */
export const hasControls = (text: string): boolean => /\p{Cc}/u.test(text);

/** Without control characters, but for line breaks (one form: `\n`) and tabs. */
export const plainText = (text: string): string =>
  text.replace(/\r\n?/g, "\n").replace(/[^\P{Cc}\n\t]/gu, "");
