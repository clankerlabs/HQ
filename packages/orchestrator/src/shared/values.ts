import { createHash } from "node:crypto";

/** The texts of a list somebody else wrote: empty when it is no list, without what is no text. */
export const textsOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((x): x is string => typeof x === "string")
    : [];

export const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");
