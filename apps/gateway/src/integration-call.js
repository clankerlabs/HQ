// One call to an outside system's own API with a person's connection to it, and what its answer means
// (src/integrations.js, src/integrations-manage.js; the rules of both are at the top of the first).

import { isObject } from "./fields.js";
import { upstreamCode, isAccessRefusal } from "./connect.js";

const CALL_TIMEOUT_MS = 15_000;
const LIST_MAX_BYTES = 2 * 1024 * 1024;
/** An id of the integration's (an app, an account, a run, a workflow's name): printable, one segment, never `.` or `..`. */
export const ID_RE = /^(?!\.{1,2}$)[\x21-\x7e]{1,256}$/;
export const NAME_MAX = 80;

export const enc = new TextEncoder();
const dec = new TextDecoder();
export const seg = encodeURIComponent;
export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data, null, 2) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
export const fail = (status, code, detail, extra = {}, headers = {}) => json({ error: detail, code, detail, ...extra }, status, headers);

export const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

/** What the app needs to send the person to connect (or reconnect): the connection's name and where it starts. */
export const connectHint = (server) => ({ name: server.name, label: server.label, start: `/connect/${server.name}/start` });

export function audit(name, login, outcome, extra = {}) {
  // One line per outcome: who, what, the result. Never a credential, never the integration's text.
  console.log(JSON.stringify({ integration: name, login, outcome, ...extra }));
}

// ---- the calls ----------------------------------------------------------------------

export class Upstream extends Error {
  constructor(status, code, detail, extra = {}) {
    super(detail);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

async function readCapped(res, LIST_MAX_BYTES) {
  if (Number(res.headers.get("content-length") ?? 0) > LIST_MAX_BYTES) {
    res.body?.cancel?.();
    throw new Upstream(502, "bad_upstream", "the service answered more than this server reads");
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > LIST_MAX_BYTES) {
      reader.cancel().catch(() => {});
      throw new Upstream(502, "bad_upstream", "the service answered more than this server reads");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    bytes.set(c, o);
    o += c.byteLength;
  }
  return dec.decode(bytes);
}

/**
 * One call to an integration: under its declared API address and nothing else
 * (`path` is ours, the host never is), the person's token as the bearer. Resolves {status, ok, body} for any answer; throws Upstream for a
 * network failure, a timeout, a redirect or an answer that is not JSON.
 */
export async function call(conn, method, path, { body } = {}) {
  const headers = { authorization: `Bearer ${conn.token}`, accept: "application/json", "user-agent": "gateway" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CALL_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(conn.server.api + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: ac.signal });
    } catch (e) {
      throw ac.signal.aborted ? new Upstream(504, "upstream_timeout", `${conn.server.label} did not answer in time`) : new Upstream(502, "upstream_unreachable", `${conn.server.label} could not be reached`);
    }
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel?.();
      throw new Upstream(502, "bad_upstream", `${conn.server.label} answered with a redirect`);
    }
    if (res.status === 204) return { status: 204, ok: true, body: null };
    if (!/^application\/([a-z0-9.+-]*\+)?json\s*(;|$)/i.test(res.headers.get("content-type") ?? "")) {
      res.body?.cancel?.();
      // A non-JSON failure is still a failure of the right KIND; only a 2xx must be JSON.
      return { status: res.status, ok: res.ok, body: null };
    }
    let text;
    try {
      text = await readCapped(res, LIST_MAX_BYTES);
    } catch (e) {
      if (ac.signal.aborted) throw new Upstream(504, "upstream_timeout", `${conn.server.label} did not answer in time`);
      throw e;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    return { status: res.status, ok: res.ok, body: parsed && typeof parsed === "object" ? parsed : null };
  } finally {
    clearTimeout(timer);
  }
}

/** What a call was for: decides what its 403 and its 404 mean. */
export const READ = { denied: "scope_missing", missing: "not_found" };
export const CHANGE = { denied: "manager_only", missing: "not_found" };
export const RUN = { denied: "scope_missing", missing: "workflow_not_found" };

/** A non-2xx answer as the short gateway error it becomes (an Upstream, thrown). */
export function refuse(conn, r, kind) {
  const { server } = conn;
  const code = upstreamCode(r.body);
  const said = code ? { upstream: code } : {};
  const hint = { connect: connectHint(server) };
  if (r.status === 401) throw new Upstream(409, "not_connected", `${server.label} no longer accepts this connection: connect it again`, { reason: "revoked", ...hint });
  if (isAccessRefusal(r.status, r.body)) throw new Upstream(403, "access_required", `${server.label} has not given this team access`, said);
  if (r.status === 403 && kind.denied === "manager_only") throw new Upstream(403, "manager_only", `${server.label} lets only an owner or admin there change this`, said);
  if (r.status === 403) throw new Upstream(403, "scope_missing", `${server.label} refused: connect again and allow what it asks for`, { ...said, ...hint });
  if (r.status === 402) throw new Upstream(403, "upstream_refused", `${server.label} did not accept this run`, said);
  if (r.status === 404) throw new Upstream(404, kind.missing, `${server.label} has no such thing`, said);
  if (r.status === 409) throw new Upstream(409, "upstream_conflict", `${server.label} says this was already done differently`, said);
  if (r.status === 400 || r.status === 422) throw new Upstream(400, "invalid_input", `${server.label} did not accept that`, said);
  if (r.status === 429) throw new Upstream(429, "upstream_rate_limited", `${server.label} is limiting requests; try again shortly`);
  throw new Upstream(502, "upstream_unavailable", `${server.label} answered ${r.status >= 500 ? "with an error" : r.status}`);
}

/** The body of a 2xx answer; any other answer is thrown as its refusal. */
export async function ask(conn, method, path, kind, opts) {
  const r = await call(conn, method, path, opts);
  if (!r.ok) refuse(conn, r, kind);
  if (!r.body) throw unreadable(conn);
  return r.body;
}

const unreadable = (conn) => new Upstream(502, "bad_upstream", `${conn.server.label} answered something this server cannot read`);

// ---- shaping what comes back ----------------------------------------------------------

export const idOf = (v) => (typeof v === "string" && ID_RE.test(v) ? v : null);
/** The value, or an unreadable answer: for what an answer cannot be used without. */
export const need = (conn, v) => {
  if (v === null || v === undefined) throw unreadable(conn);
  return v;
};
export const listOf = (conn, v) => need(conn, Array.isArray(v) ? v : null).filter(isObject);
