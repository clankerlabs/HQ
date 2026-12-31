// src/composer/run-workflow.ts -- running a workflow at an integration from the chat, as
// the sheet reads it: the input fields of a workflow, the object they become,
// what a refusal says, and which integrations the chat offers it for.  Plain
// TypeScript with no React or DOM, so `node --test` drives it
// (run-workflow.test.ts); the rendering is chat/RunWorkflow.tsx.
//
// The input's shape comes from gateway's summary of the workflow's schema
// (`input: {fields: [{name, type, description, required}]}` or null).  Every
// field is typed as text; a `number` field becomes a number, a `boolean` one
// true or false, an object or array is read as JSON, and the rest stay text.

import { codeOf } from "../api/failure.ts";
import { RUN } from "../copy/index.ts";
import { report } from "../app/errors.ts";
import type { Purpose } from "../copy/index.ts";
import type { Workflow } from "../api/answers.ts";

const BOOLEAN_YES = new Set(["true", "yes", "on", "1"]);

/** One input field of a workflow, as the gateway's summary lists it. */
export interface WorkflowField {
  name: string;
  type?: string;
  description?: string;
  required?: boolean;
}

/** What the sheet takes of a workflow: its input summary is read as it comes. */
interface WorkflowLike {
  input?: unknown;
}

/** The input object of a run, or the sentence that says why there is none. */
type BuiltInput =
  | { input: Record<string, unknown>; error?: undefined }
  | { error: string; input?: undefined };

/** What `connectNeed` answers. */
export type ConnectNeed = "connect" | "reconnect";

/** The sentences of the sheet by refusal code. */
const RUN_ERRORS: Readonly<Record<string, string | undefined>> = RUN.errors;

const isField = (x: unknown): x is WorkflowField =>
  typeof x === "object" &&
  x !== null &&
  "name" in x &&
  typeof x.name === "string" &&
  !!x.name;

/** A workflow's input fields as the sheet draws them: [] when it takes none. */
function fieldsOf(workflow?: WorkflowLike | null): WorkflowField[] {
  const input = workflow && workflow.input;
  const f: unknown[] =
    typeof input === "object" &&
    input !== null &&
    "fields" in input &&
    Array.isArray(input.fields)
      ? input.fields
      : [];
  return f.filter(isField);
}

/** The shape of a field's control: `text` (a line), `area` (the only field of a workflow, or JSON), `boolean`. */
function kindOf(
  field: Pick<WorkflowField, "type">,
  count: number,
): "text" | "area" | "boolean" {
  const t = String(field.type || "string");
  if (t === "boolean") return "boolean";
  if (t === "object" || t === "array") return "area";
  return count === 1 && t === "string" ? "area" : "text";
}

/**
 * The `input` object for a run from what was typed: {input} or {error}.  An
 * empty optional field is left out; an empty required one is an error.
 */
function buildInput(
  fields: readonly WorkflowField[],
  values?: Readonly<Record<string, unknown>> | null,
): BuiltInput {
  const input: Record<string, unknown> = {};
  for (const f of fields) {
    const raw = values && values[f.name] !== undefined ? values[f.name] : "";
    const text = typeof raw === "string" ? raw.trim() : raw;
    const t = String(f.type || "string");
    if (t === "boolean") {
      if (raw === undefined || raw === "") {
        if (f.required) input[f.name] = false;
        continue;
      }
      input[f.name] =
        raw === true || BOOLEAN_YES.has(String(raw).toLowerCase());
      continue;
    }
    if (text === "" || text === undefined) {
      if (f.required) return { error: RUN.required(f.name) };
      continue;
    }
    if (t === "number" || t === "integer") {
      const n = Number(text);
      if (!Number.isFinite(n)) return { error: RUN.badNumber(f.name) };
      input[f.name] = n;
    } else if (t === "object" || t === "array") {
      try {
        input[f.name] = JSON.parse(String(text));
      } catch {
        return { error: RUN.badJson(f.name) };
      }
    } else input[f.name] = text;
  }
  return { input };
}

/** A refusal in words: the sheet's own sentence for gateway's code, never the server's text beyond what gateway already shortened. */
function errorText(err: unknown, service?: unknown, host?: unknown): string {
  if (!err) return RUN.errorOther;
  // No access: worded with the connection's own display name (the row's label) and its host, plain without a name.
  if (
    codeOf(err) === "access_required" &&
    typeof service === "string" &&
    service.trim()
  )
    return RUN.accessRefused(
      service.trim(),
      typeof host === "string" && host.trim() ? host.trim() : null,
    );
  const code = codeOf(err);
  const known = typeof code === "string" ? RUN_ERRORS[code] : undefined;
  return known || (report("run", err), RUN.errorOther);
}

/** Does this refusal send the person to connect (or connect again)? 'connect' | 'reconnect' | null. */
function connectNeed(err: unknown): ConnectNeed | null {
  if (!err) return null;
  if (codeOf(err) === "not_connected") return "connect";
  if (codeOf(err) === "scope_missing") return "reconnect";
  return null;
}

/** The team's integrations, of the rows of `GET /connect`: the action is offered for each of them. */
const integrationsOf = <R extends { readonly purpose: Purpose }>(
  rows: readonly R[],
): R[] => rows.filter((r) => r.purpose === "app");

/** What tells one workflow of an integration from another: two apps may each have one of the same name. */
const workflowKey = (w: Pick<Workflow, "app" | "name">): string =>
  JSON.stringify([w.app, w.name]);

export {
  fieldsOf,
  kindOf,
  buildInput,
  errorText,
  connectNeed,
  integrationsOf,
  workflowKey,
};
