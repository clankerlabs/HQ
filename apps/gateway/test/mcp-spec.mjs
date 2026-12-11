// The official schema of an MCP revision, compiled, for the tests that check what a server writes.
//
// The schemas are the specification's own schema.json files, kept byte for byte under
// tests/standards/mcp/<revision>/ (its README says where each came from).
import { readFileSync } from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import { projectRoot } from "./helpers.mjs";

export const STANDARDS = path.resolve(projectRoot, "..", "..", "tests", "standards", "mcp");

// One revision's official definitions, compiled. 2025-06-18 is written in JSON Schema draft-07 (its
// definitions are under `definitions`), 2025-11-25 in 2020-12 (under `$defs`).
export function official(revision) {
  const schema = JSON.parse(readFileSync(path.join(STANDARDS, revision, "schema.json"), "utf8"));
  const draft2020 = String(schema.$schema).includes("2020-12");
  const ajv = new (draft2020 ? Ajv2020 : Ajv)({ strict: false, allErrors: true, validateFormats: false });
  ajv.addSchema(schema, "mcp");
  const defs = draft2020 ? "$defs" : "definitions";
  const names = Object.keys(schema[defs]);
  const def = (name) => {
    assert.ok(names.includes(name), `${revision} defines ${name}`);
    return ajv.getSchema(`mcp#/${defs}/${name}`);
  };
  // What a server may write as an answer: a result or an error. `2025-11-25` names the pair
  // JSONRPCResponse; in `2025-06-18` that name is the result alone and the error is JSONRPCError.
  const answers = draft2020 ? [def("JSONRPCResponse")] : [def("JSONRPCResponse"), def("JSONRPCError")];
  const problems = (validate, value) => (validate(value) ? null : ajv.errorsText(validate.errors, { separator: "; " }));
  return {
    names,
    // null when `value` is valid under the named definition, else what is wrong with it.
    check: (name, value) => problems(def(name), value),
    line(value) {
      const found = answers.map((v) => problems(v, value));
      return found.includes(null) ? null : found.join(" | ");
    },
  };
}
