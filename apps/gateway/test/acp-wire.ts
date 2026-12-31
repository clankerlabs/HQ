// Checks every line of an Agent Client Protocol connection against the official schema
// (tests/standards/acp/schema.json, the stable v1 schema of the SDK the pinned adapters speak).
//
// A line is judged by what it is: a request or a notification is checked against the parameters
// of its method, a response against the result of the request it answers (the method comes from
// the request seen earlier with the same id, in the other direction), an error against the schema's
// own error. A method the schema does not have is a violation, except an extension (`_name`),
// which the protocol leaves to its two ends.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import type { Json } from "@clankerlabs/common/testing";

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_FILE = path.join(
  here,
  "..",
  "..",
  "..",
  "tests",
  "standards",
  "acp",
  "schema.json",
);
export const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));

const ajv = new Ajv2020({
  strict: false,
  validateFormats: false,
  allErrors: false,
});
ajv.addSchema(schema, "acp");
const compiled = new Map();
function validatorOf(def: string) {
  if (!compiled.has(def)) compiled.set(def, ajv.getSchema(`acp#/$defs/${def}`));
  return compiled.get(def);
}

// method -> the definitions of its request, response and notification, from the schema's own
// annotations (`x-method`, and its name's last word).
export const METHODS = (() => {
  const out: Record<
    string,
    { request?: string; response?: string; notification?: string }
  > = {};
  for (const [name, def] of Object.entries<Json>(schema.$defs)) {
    const method = def["x-method"];
    if (!method) continue;
    const kind = /Request$/.test(name)
      ? "request"
      : /Response$/.test(name)
        ? "response"
        : /Notification$/.test(name)
          ? "notification"
          : null;
    if (!kind) continue;
    (out[method] ??= {})[kind] = name;
  }
  return out;
})();

const complaint = (
  def: string,
  check: {
    errors: { instancePath: unknown; message: unknown; params: object }[];
  },
) => {
  const e = check.errors?.[0];
  return `${def}: ${e ? `${e.instancePath || "/"} ${e.message}${e.params && Object.keys(e.params).length ? ` ${JSON.stringify(e.params)}` : ""}` : "invalid"}`;
};

/**
 * One connection's judge. `line(text, from)` returns the list of what is wrong with the line
 * (empty: it is valid), `from` being "client" or "agent": who wrote it.
 */
export function wire() {
  // id -> method, for the requests each side has sent and not yet had an answer to.
  const asked = { client: new Map(), agent: new Map() };
  const key = (id: string) => `${typeof id}:${id}`;
  return {
    line(text: string, from: "client" | "agent") {
      const other = from === "client" ? "agent" : "client";
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return ["not JSON"];
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg))
        return ["not a JSON-RPC message"];
      if (msg.jsonrpc !== "2.0") return ['"jsonrpc" is not "2.0"'];
      const bad = [];
      if (typeof msg.method === "string") {
        const isRequest = msg.id !== undefined;
        const defs = METHODS[msg.method];
        // The protocol's own methods are checked; `_name` is an extension; `$/` is protocol-level.
        if (
          !defs &&
          !msg.method.startsWith("_") &&
          !msg.method.startsWith("$/")
        )
          bad.push(`unknown method ${msg.method}`);
        const def = isRequest ? defs?.request : defs?.notification;
        if (defs && !def)
          bad.push(
            `${msg.method} is not ${isRequest ? "a request" : "a notification"}`,
          );
        if (def) {
          const check = validatorOf(def);
          if (!check(msg.params ?? {})) bad.push(complaint(def, check));
        }
        if (isRequest) {
          if (typeof msg.id !== "string" && !Number.isInteger(msg.id))
            bad.push("the request id is neither a string nor an integer");
          asked[from].set(key(msg.id), msg.method);
        }
        return bad;
      }
      if (msg.id === undefined && msg.id !== null)
        return ["neither a request, a notification nor a response"];
      const method = asked[other].get(key(msg.id));
      asked[other].delete(key(msg.id));
      if ((msg.result === undefined) === (msg.error === undefined))
        bad.push("a response has exactly one of result and error");
      if (msg.error !== undefined) {
        const check = validatorOf("Error");
        if (!check(msg.error)) bad.push(complaint("Error", check));
      } else if (msg.result !== undefined) {
        const def = method ? METHODS[method]?.response : null;
        if (!method)
          bad.push(
            `a response to a request nobody sent (id ${JSON.stringify(msg.id)})`,
          );
        else if (!def) bad.push(`${method} has no response in the schema`);
        else {
          const check = validatorOf(def);
          if (!check(msg.result)) bad.push(complaint(def, check));
        }
      }
      return bad;
    },
  };
}

// Every kind of `session/update` of the schema, by its `sessionUpdate` value.
export const SESSION_UPDATE_KINDS = schema.$defs.SessionUpdate.oneOf.map(
  (o: { properties: { sessionUpdate: { const: unknown } } }) =>
    o.properties.sessionUpdate.const,
);
