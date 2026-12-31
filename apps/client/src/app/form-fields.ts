// src/app/form-fields.ts -- a form an outside system asks for, as what was typed: where it starts and the object it
// becomes. Plain TypeScript (form-fields.test.ts); the drawing is app/FormFields.tsx, the fields are gateway's
// (src/fields.js there).
//
// A choice is held by its place in the list, since an option may be a number or a yes; `choices` by their places.

import type { FormField } from "../api/answers.ts";
import { CONNECTORS } from "../copy/index.ts";

export type FormValue = string | boolean | readonly string[];
export type FormValues = Readonly<Record<string, FormValue>>;
export type Content =
  | { content: Record<string, unknown>; error?: undefined }
  | { error: string; content?: undefined };

const placesOf = (field: FormField, wanted: readonly unknown[]) =>
  (field.options ?? []).flatMap((o, i) =>
    wanted.includes(o.value) ? [String(i)] : [],
  );

function startOf(field: FormField): FormValue {
  const { value } = field;
  if (field.kind === "yesno") return value === true;
  if (field.kind === "choices")
    return placesOf(field, Array.isArray(value) ? value : []);
  if (field.kind === "choice") return placesOf(field, [value])[0] ?? "";
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : "";
}

export const startValues = (fields: readonly FormField[]): FormValues =>
  Object.fromEntries(fields.map((f) => [f.name, startOf(f)]));

/** What is sent for the form, or the sentence that says what is missing. A field left empty is left out. */
export function contentOf(
  fields: readonly FormField[],
  values: FormValues,
): Content {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const v = values[field.name] ?? "";
    const pick = (place: string) => field.options?.[Number(place)]?.value;
    if (typeof v === "boolean") {
      // Never touched and not asked for: the asker's own default holds.
      if (v || field.required || field.value !== undefined)
        content[field.name] = v;
      continue;
    }
    if (typeof v !== "string") {
      if (v.length || field.required) content[field.name] = v.map(pick);
      continue;
    }
    if (!v.trim()) {
      if (field.required) return { error: CONNECTORS.needed(field.label) };
      continue;
    }
    if (field.kind === "number" || field.kind === "integer") {
      const n = Number(v);
      if (
        !Number.isFinite(n) ||
        (field.kind === "integer" && !Number.isInteger(n))
      )
        return { error: CONNECTORS.badNumber(field.label) };
      content[field.name] = n;
    } else content[field.name] = field.kind === "choice" ? pick(v) : v;
  }
  return { content };
}

/** A list of what is ticked, after `item` was ticked or not. */
export const toggled = (
  list: readonly string[],
  item: string,
  on: boolean,
): string[] => (on ? [...list, item] : list.filter((x) => x !== item));
