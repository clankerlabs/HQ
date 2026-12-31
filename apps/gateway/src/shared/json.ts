// Reading JSON that somebody else wrote: it is `unknown` until each value was looked at.

import { isObject } from "@clankerlabs/common/core/values";
export type JsonObject = Record<string, unknown>;

/** The value at `path` inside `value`, or undefined where there is none: `at(body, "app", "id")`. */
export function at(
  value: unknown,
  ...path: readonly (string | number)[]
): unknown {
  let found = value;
  for (const key of path) {
    if (Array.isArray(found) && typeof key === "number") found = found[key];
    else if (isObject(found)) found = found[key];
    else return undefined;
  }
  return found;
}

/** `value` when it is a list, else an empty one. */
export const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

/** `value` when it is text, else "". */
export const string = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** The value of a JSON text, or null when it is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The body of a request or an answer as JSON, or null when it is not JSON. */
export async function readJson(from: Request | Response): Promise<unknown> {
  try {
    return await from.json();
  } catch {
    return null;
  }
}

/** The body of a request or an answer as an object: empty when it is anything else. */
export async function readObject(
  from: Request | Response,
): Promise<JsonObject> {
  const value = await readJson(from);
  return isObject(value) ? value : {};
}

/** Nothing was given: no value, null or an empty text. */
export const isEmpty = (value: unknown): value is undefined | null | "" =>
  value === undefined || value === null || value === "";
