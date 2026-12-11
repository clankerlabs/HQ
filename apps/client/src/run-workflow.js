// src/run-workflow.js -- running a workflow at a connected service from the chat, as
// the sheet reads it: the input fields of a workflow, the object they become,
// what a refusal says, and whether the chat offers the action at all.  Plain
// JavaScript with no React or DOM, so `node --test` drives it
// (run-workflow.test.js); the rendering is chat/RunWorkflow.jsx.
//
// The input's shape comes from gateway's summary of the workflow's schema
// (`input: {fields: [{name, type, description, required}]}` or null).  Every
// field is typed as text; a `number` field becomes a number, a `boolean` one
// true or false, an object or array is read as JSON, and the rest stay text.

import { RUN } from './copy.js';
import { report } from './errors.js';

const BOOLEAN_YES = new Set(['true', 'yes', 'on', '1']);

/** A workflow's input fields as the sheet draws them: [] when it takes none. */
function fieldsOf(workflow) {
  const f = workflow && workflow.input && Array.isArray(workflow.input.fields) ? workflow.input.fields : [];
  return f.filter((x) => x && typeof x.name === 'string' && x.name);
}

/** The shape of a field's control: `text` (a line), `area` (the only field of a workflow, or JSON), `boolean`. */
function kindOf(field, count) {
  const t = String(field.type || 'string');
  if (t === 'boolean') return 'boolean';
  if (t === 'object' || t === 'array') return 'area';
  return count === 1 && t === 'string' ? 'area' : 'text';
}

/**
 * The `input` object for a run from what was typed: {input} or {error}.  An
 * empty optional field is left out; an empty required one is an error.
 */
function buildInput(fields, values) {
  const input = {};
  for (const f of fields) {
    const raw = values && values[f.name] !== undefined ? values[f.name] : '';
    const text = typeof raw === 'string' ? raw.trim() : raw;
    const t = String(f.type || 'string');
    if (t === 'boolean') {
      if (raw === undefined || raw === '') {
        if (f.required) input[f.name] = false;
        continue;
      }
      input[f.name] = raw === true || BOOLEAN_YES.has(String(raw).toLowerCase());
      continue;
    }
    if (text === '' || text === undefined) {
      if (f.required) return { error: RUN.required(f.name) };
      continue;
    }
    if (t === 'number' || t === 'integer') {
      const n = Number(text);
      if (!Number.isFinite(n)) return { error: RUN.badNumber(f.name) };
      input[f.name] = n;
    } else if (t === 'object' || t === 'array') {
      try {
        input[f.name] = JSON.parse(text);
      } catch {
        return { error: RUN.badJson(f.name) };
      }
    } else input[f.name] = text;
  }
  return { input };
}

/** A refusal in words: the sheet's own sentence for gateway's code, never the server's text beyond what gateway already shortened. */
function errorText(err, service, host) {
  if (!err) return RUN.errorOther;
  // No access: worded with the connection's own display name (the row's label) and its host, plain without a name.
  if (err.code === 'access_required' && typeof service === 'string' && service.trim()) return RUN.accessRefused(service.trim(), typeof host === 'string' && host.trim() ? host.trim() : null);
  const known = err.code && RUN.errors[err.code];
  return known || (report('run', err), RUN.errorOther);
}

/** Does this refusal send the person to connect (or connect again)? 'connect' | 'reconnect' | null. */
function connectNeed(err) {
  if (!err) return null;
  if (err.code === 'not_connected') return 'connect';
  if (err.code === 'scope_missing') return 'reconnect';
  return null;
}

/** The row of `GET /connect` that offers the action: the app-only `clanker-chat` one, or null (the server does not offer it). */
function offeredBy(rows) {
  return (Array.isArray(rows) ? rows : []).find((r) => r && r.name === 'clanker-chat' && r.appOnly === true) || null;
}

export { fieldsOf, kindOf, buildInput, errorText, connectNeed, offeredBy };
