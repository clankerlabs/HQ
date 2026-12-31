// The official definition of an A2A Agent Card, for the tests that must not call something a card by accident.
//
// The definition is the protocol's own a2a.proto, kept byte for byte under tests/standards/a2a/ (its README says
// which version and where from). A field marked `field_behavior = REQUIRED` must be present; the specification
// (section 5.7) adds that a required list holds at least one entry. This reads those marks from the file itself,
// so the check moves with the definition and no list of fields is written down here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { projectRoot } from "./helpers.ts";

const PROTO = path.resolve(
  projectRoot,
  "..",
  "..",
  "tests",
  "standards",
  "a2a",
  "a2a.proto",
);
const FIELD =
  /^\s*(repeated\s+|optional\s+)?([A-Za-z_][\w.]*)\s+([a-z_][a-z0-9_]*)\s*=\s*\d+\s*(?:\[([^\]]*)\])?\s*;/;
const SCALARS = new Set([
  "string",
  "bool",
  "bytes",
  "int32",
  "int64",
  "uint32",
  "uint64",
  "float",
  "double",
]);

// The fields of each message written at the top level, by its name.
interface Field {
  name: string;
  json: string;
  type: string;
  repeated: boolean;
  required: boolean;
}

function messages(source: string) {
  const out = new Map<string, Field[]>();
  const lines = source.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = /^message (\w+) \{$/.exec(lines[i]!);
    if (!open) continue;
    const fields: Field[] = [];
    let depth = 0;
    for (i++; i < lines.length && !(depth === 0 && lines[i] === "}"); i++) {
      const code = lines[i]!.replace(/\/\/.*$/, "");
      if (/\b(oneof|message|enum)\b.*\{/.test(code)) depth++;
      else if (depth > 0 && /^\s*\}/.test(code)) depth--;
      const f = depth === 0 ? FIELD.exec(code) : null;
      if (f)
        fields.push({
          name: f[3]!,
          json: f[3]!.replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
          type: f[2]!,
          repeated: Boolean(f[1]?.startsWith("repeated")),
          required: /field_behavior\)\s*=\s*REQUIRED/.test(f[4] ?? ""),
        });
    }
    out.set(open[1]!, fields);
  }
  return out;
}

export function officialAgentCard() {
  const defs = messages(readFileSync(PROTO, "utf8"));
  // What is wrong with `value` as the named message: one line per missing required field, by its JSON name.
  const problems = (type: string, value: unknown, at: string): string[] => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return [`${at} must be an object`];
    const found: string[] = [];
    for (const f of defs.get(type)!) {
      const v = (value as Record<string, unknown>)[f.json];
      const here = `${at}${f.json}`;
      if (v === undefined || v === null) {
        if (f.required) found.push(`${here} is required`);
        continue;
      }
      if (f.repeated) {
        if (!Array.isArray(v)) found.push(`${here} must be a list`);
        else if (f.required && v.length === 0)
          found.push(`${here} must hold at least one entry`);
        else if (defs.has(f.type))
          v.forEach((x, i) =>
            found.push(...problems(f.type, x, `${here}[${i}].`)),
          );
      } else if (f.type === "string") {
        if (typeof v !== "string") found.push(`${here} must be a string`);
        else if (f.required && v === "") found.push(`${here} is required`);
      } else if (defs.has(f.type))
        found.push(...problems(f.type, v, `${here}.`));
      else if (
        !SCALARS.has(f.type) &&
        typeof v !== "object" &&
        typeof v !== "string"
      )
        found.push(`${here} has the wrong type`);
    }
    return found;
  };
  return {
    // The fields the definition requires of an AgentCard and of the messages inside it.
    required: Object.fromEntries(
      ["AgentCard", "AgentInterface", "AgentProvider", "AgentSkill"].map(
        (m) => [
          m,
          defs
            .get(m)!
            .filter((f) => f.required)
            .map((f) => f.json),
        ],
      ),
    ),
    // [] when `card` is a valid Agent Card as far as required fields go, else what is missing.
    check: (card: unknown) => problems("AgentCard", card, ""),
  };
}
