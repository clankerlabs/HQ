// The fields of a form an outside system asks a person to fill: a JSON Schema object, as the short list the web
// app draws. One reading for both places that have one: connecting an account (src/integrations) and what an
// agent's tool asks (src/tools/routes.ts).
//
// Field {name, label, hint, kind, required, options?, value?}; kind is text, secret, number, integer, yesno,
// choice or choices. `value` is what the asker suggests, never something held. What a schema says that this cannot draw makes the whole list null: a
// form with a field missing would be filled in wrong.

import { isObject } from "@clankerlabs/common/core/values";
import { type JsonObject } from "./json.ts";

const MAX_FORM_FIELDS = 40;
const MAX_OPTIONS = 200;

type Scalar = string | number | boolean;
interface FieldOption {
  readonly value: Scalar;
  readonly label: string;
}
export interface FormField {
  readonly name: string;
  readonly label: string;
  readonly hint: string;
  readonly kind:
    | "text"
    | "secret"
    | "number"
    | "integer"
    | "yesno"
    | "choice"
    | "choices";
  readonly required: boolean;
  readonly options?: readonly FieldOption[];
  readonly value?: unknown;
}

const isScalar = (v: unknown): v is Scalar =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** Printable text on one line, capped; "" for anything else. */
export const clean = (v: unknown, max: number): string =>
  typeof v === "string"
    ? v
        .replace(/[\p{Cc}\s]+/gu, " ")
        .trim()
        .slice(0, max)
    : "";

function optionsOf(definition: JsonObject): FieldOption[] | null {
  const titled = definition.oneOf ?? definition.anyOf;
  const options: FieldOption[] = [];
  if (Array.isArray(titled)) {
    for (const option of titled) {
      if (!isObject(option) || !isScalar(option.const)) return null;
      options.push({
        value: option.const,
        label: clean(option.title, 200) || String(option.const),
      });
    }
    return options;
  }
  if (!Array.isArray(definition.enum)) return null;
  const names = Array.isArray(definition.enumNames) ? definition.enumNames : [];
  for (const [i, value] of definition.enum.entries()) {
    if (!isScalar(value)) return null;
    options.push({ value, label: clean(names[i], 200) || String(value) });
  }
  return options;
}

const PLAIN_KINDS = new Map<unknown, FormField["kind"]>([
  ["string", "text"],
  ["number", "number"],
  ["integer", "integer"],
  ["boolean", "yesno"],
]);

function kindOf(
  definition: JsonObject,
): Pick<FormField, "kind" | "options"> | null {
  if (definition.type === "array") {
    const options = isObject(definition.items)
      ? optionsOf(definition.items)
      : null;
    return options && { kind: "choices", options };
  }
  const options = optionsOf(definition);
  if (options) return { kind: "choice", options };
  const kind = PLAIN_KINDS.get(definition.type);
  return kind ? { kind } : null;
}

/** A value that may be left empty (`anyOf` the value and null) is read as the value. */
function withoutNull(definition: JsonObject): JsonObject {
  if (!Array.isArray(definition.anyOf)) return definition;
  const [only, ...others] = definition.anyOf.filter(
    (d) => !isObject(d) || d.type !== "null",
  );
  return others.length === 0 && definition.anyOf.length > 1 && isObject(only)
    ? { ...only, ...definition, anyOf: undefined }
    : definition;
}

/** The fields of a JSON Schema object, or null when one of them cannot be drawn. `secret(name)`: is this text hidden. */
export function fieldsOf(
  schema: unknown,
  secret: (name: string) => boolean = () => false,
): FormField[] | null {
  if (!isObject(schema) || !isObject(schema.properties)) return null;
  const entries = Object.entries(schema.properties);
  if (entries.length > MAX_FORM_FIELDS) return null;
  const required = new Set<unknown>(
    Array.isArray(schema.required) ? schema.required : [],
  );
  const fields: FormField[] = [];
  for (const [name, raw] of entries) {
    const definition = isObject(raw) ? withoutNull(raw) : {};
    const found = kindOf(definition);
    if (!found || (found.options?.length ?? 0) > MAX_OPTIONS) return null;
    const kind = found.kind === "text" && secret(name) ? "secret" : found.kind;
    fields.push({
      name,
      label: clean(definition.title, 80) || name,
      hint: clean(definition.description, 1000),
      kind,
      required: required.has(name),
      ...(found.options ? { options: found.options } : {}),
      ...(definition.default !== undefined && kind !== "secret"
        ? { value: definition.default }
        : {}),
    });
  }
  return fields;
}
