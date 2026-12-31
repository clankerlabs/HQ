// The official schema of an MCP revision, compiled, for the tests that check what a server writes.
//
// The schemas are the specification's own schema.json files, kept byte for byte under
// tests/standards/mcp/<revision>/ (its README says where each came from).
import { readFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import { projectRoot } from "./helpers.ts";

export const STANDARDS = path.resolve(
  projectRoot,
  "..",
  "..",
  "tests",
  "standards",
  "mcp",
);
// The skills extension's schema (tests/standards/mcp-skills/README.md says where it came from).
export const SKILLS_SCHEMA = path.resolve(
  projectRoot,
  "..",
  "..",
  "tests",
  "standards",
  "mcp-skills",
  "beta",
  "schema.json",
);

// The notifications this server writes, all on a `subscriptions/listen` stream (from `2026-07-28`): its
// acknowledgement, and with `--skills` a change of the resource list. Under a revision that has no such
// stream, no notification line is valid.
const NOTIFICATIONS = [
  "SubscriptionsAcknowledgedNotification",
  "ResourceListChangedNotification",
];

// One revision's official definitions, compiled. 2025-06-18 is written in JSON Schema draft-07 (its
// definitions are under `definitions`), 2025-11-25 and 2026-07-28 in 2020-12 (under `$defs`).
export function official(revision: string) {
  const schema = JSON.parse(
    readFileSync(path.join(STANDARDS, revision, "schema.json"), "utf8"),
  );
  const draft2020 = String(schema.$schema).includes("2020-12");
  const ajv = new (draft2020 ? Ajv2020 : Ajv)({
    strict: false,
    allErrors: true,
    validateFormats: false,
  });
  ajv.addSchema(schema, "mcp");
  const defs = draft2020 ? "$defs" : "definitions";
  const names = Object.keys(schema[defs]);
  const def = (name: string): ValidateFunction => {
    assert.ok(names.includes(name), `${revision} defines ${name}`);
    return ajv.getSchema(`mcp#/${defs}/${name}`)!;
  };
  // What a server may write as an answer: a result or an error. From `2025-11-25` the pair is named
  // JSONRPCResponse; in `2025-06-18` that name is the result alone and the error is JSONRPCError.
  const answers = draft2020
    ? [def("JSONRPCResponse")]
    : [def("JSONRPCResponse"), def("JSONRPCError")];
  const notifications = names.includes(NOTIFICATIONS[0]!)
    ? NOTIFICATIONS.map(def)
    : [];
  const problems = (validate: ValidateFunction, value: unknown) =>
    validate(value)
      ? null
      : ajv.errorsText(validate.errors, { separator: "; " });
  return {
    names,
    // null when `value` is valid under the named definition, else what is wrong with it.
    check: (name: string, value: unknown) => problems(def(name), value),
    // null when `value` is a line this server may write under the revision: an answer, or one of the
    // notifications it sends.
    line(value: unknown) {
      const found = [...answers, ...notifications].map((v) =>
        problems(v, value),
      );
      return found.includes(null) ? null : found.join(" | ");
    },
  };
}

// The skills extension's definitions, compiled: `check(name, value)` as above.
export function skillsExtension() {
  const schema = JSON.parse(readFileSync(SKILLS_SCHEMA, "utf8"));
  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    validateFormats: false,
  });
  ajv.addSchema(schema, "skills");
  const names = Object.keys(schema.$defs);
  return {
    names,
    check(name: string, value: unknown) {
      assert.ok(names.includes(name), `the skills extension defines ${name}`);
      const validate = ajv.getSchema(`skills#/$defs/${name}`)!;
      return validate(value)
        ? null
        : ajv.errorsText(validate.errors, { separator: "; " });
    },
  };
}
