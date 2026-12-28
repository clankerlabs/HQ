// The fields of a form an outside system asks a person to fill: a JSON Schema object, as the short list the web
// app draws. One reading for both places that have one: connecting an account (src/integrations.js) and what an
// agent's tool asks (src/tools-person.js).
//
// Field {name, label, hint, kind, required, options?, value?}; kind is text, secret, number, integer, yesno,
// choice or choices. `value` is what the asker suggests, never something held. What a schema says that this cannot draw makes the whole list null: a
// form with a field missing would be filled in wrong.

const MAX_FORM_FIELDS = 40;
const MAX_OPTIONS = 200;

export const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const scalar = (v) => ["string", "number", "boolean"].includes(typeof v);

/** Printable text on one line, capped; "" for anything else. */
export const clean = (v, max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max) : "");

function optionsOf(def) {
  const titled = def.oneOf ?? def.anyOf;
  if (Array.isArray(titled)) return titled.every((o) => isObject(o) && scalar(o.const)) ? titled.map((o) => ({ value: o.const, label: clean(o.title, 200) || String(o.const) })) : null;
  if (!Array.isArray(def.enum) || !def.enum.every(scalar)) return null;
  return def.enum.map((value, i) => ({ value, label: clean(def.enumNames?.[i], 200) || String(value) }));
}

function kindOf(def) {
  if (def.type === "array") {
    const options = isObject(def.items) ? optionsOf(def.items) : null;
    return options && { kind: "choices", options };
  }
  const options = optionsOf(def);
  if (options) return { kind: "choice", options };
  const kind = { string: "text", number: "number", integer: "integer", boolean: "yesno" }[def.type];
  return kind ? { kind } : null;
}

/** A value that may be left empty (`anyOf` the value and null) is read as the value. */
function withoutNull(def) {
  const rest = Array.isArray(def.anyOf) ? def.anyOf.filter((d) => d?.type !== "null") : [];
  return rest.length === 1 && rest.length < def.anyOf.length && isObject(rest[0]) ? { ...rest[0], ...def, anyOf: undefined } : def;
}

/** The fields of a JSON Schema object, or null when one of them cannot be drawn. `secret(name)`: is this text hidden. */
export function fieldsOf(schema, secret = () => false) {
  if (!isObject(schema) || !isObject(schema.properties)) return null;
  const entries = Object.entries(schema.properties);
  if (entries.length > MAX_FORM_FIELDS) return null;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields = [];
  for (const [name, raw] of entries) {
    const def = isObject(raw) ? withoutNull(raw) : {};
    const found = kindOf(def);
    if (!found || (found.options?.length ?? 0) > MAX_OPTIONS) return null;
    const kind = found.kind === "text" && secret(name) ? "secret" : found.kind;
    fields.push({
      name,
      label: clean(def.title, 80) || name,
      hint: clean(def.description, 1000),
      kind,
      required: required.has(name),
      ...(found.options ? { options: found.options } : {}),
      ...(def.default !== undefined && kind !== "secret" ? { value: def.default } : {}),
    });
  }
  return fields;
}
