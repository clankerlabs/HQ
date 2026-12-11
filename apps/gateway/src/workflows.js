// Running a workflow at a connected service from the chat, as the person.
//
//   GET  /w/:ws/connect/clanker-chat/workflows[?workspace=<id>]
//        the signed-in person's workflows at the service:
//        {workspace, workspaces: [{id, label}], workflows: [{slug, name,
//        description, category, input}]}, where `input` is a short summary of
//        the workflow's input schema ({fields: [{name, type, description,
//        required}]}) or null when it takes none.
//   POST /w/:ws/connect/clanker-chat/workflows/:slug/run
//        {input?: {..}, channel, threadId?, name?, workspace?}: starts the run
//        with the PERSON'S OWN connection, then posts "Started <name> on
//        <service>" with the run's link in `channel` (in the thread
//        `threadId` when given) on the workspace's board, as that
//        person. Answers {runId, url, posted, message?}.
//
// WHOSE CREDENTIAL, AND WHERE IT MAY GO. The connection is `clanker-chat`: a
// SECOND connection to the same service, declared app-only (src/connect.js,
// `appOnly`), with its own consent and scopes (`library:read`, `workflow:run`).
// It is the person's OAuth access token (refreshed here, never handed out): the
// pod broker does not list it and no pod holds it, so widening what a pod's own
// key may do is never part of this. The token is opened in this module, put in
// one `Authorization` header and dropped; it is not in an answer, a log line or
// an error. The ONLY host it goes to is the origin of the declared server's MCP
// url -- never a URL a request carries.
//
// THE WORKSPACE at the service is the grant's: a connection whose summary
// lists workspaces acts in the first of them unless the request names another
// of that set (an id outside it is refused here, before anything is sent); a
// connection that lists none sends no `x-workspace-id` and the service
// uses the workspace the consent bound the token to.
//
// EVERY CALL has a timeout and a byte cap, follows no redirect, and its answer
// is mapped to a short gateway error (the service's own text is never
// repeated): not connected or a revoked token -> 409 `not_connected` with a
// `connect` hint; the service saying the person's team has no access to it
// (403, error code ACCESS_REQUIRED or ORG_MEMBERSHIP_REQUIRED) -> 403
// `access_required`, NOT a scope problem: reconnecting cannot help, so no
// `connect` hint, and the person's stored connection is cleared (the service no
// longer honours it); any other scope or workspace refusal -> 403
// `scope_missing` with the connect hint; a 402 -> 403
// `upstream_refused`; anything else maps to a gateway 4xx/5xx. Runs are limited per person (RUN_LIMIT in RUN_WINDOW_MS).

import { AuthError } from "./auth.js";
import { KEY_RE } from "./idempotency.machine.js";
import { appConnection, isAccessRefusal, upstreamCode } from "./connect.js";

const CHAT_CONNECTION = "clanker-chat";
export const RUN_LIMIT = 10;
const RUN_WINDOW_MS = 10 * 60 * 1000;
const CALL_TIMEOUT_MS = 15_000;
const LIST_MAX_BYTES = 512 * 1024;
const RUN_MAX_BYTES = 64 * 1024;
const INPUT_MAX_BYTES = 16 * 1024;
const MAX_FIELDS = 20;
const MAX_WORKFLOWS = 200;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// A board's channel: lower-case segments joined by `/`.
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const NAME_MAX = 80;

const enc = new TextEncoder();
const dec = new TextDecoder();
const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const fail = (status, code, detail, extra = {}) => json({ error: detail, code, detail, ...extra }, status);

/** What the app needs to send the person to connect (or reconnect): the connection's name and where it starts. */
const connectHint = (server) => ({ name: server.name, label: server.label, start: `/connect/${server.name}/start` });

function audit(login, outcome, extra = {}) {
  // One line per outcome: who, what, the result. Never a credential, never the service's text.
  console.log(JSON.stringify({ chat_run: CHAT_CONNECTION, login, outcome, ...extra }));
}

// ---- the calls ----------------------------------------------------------------------

class Upstream extends Error {
  constructor(status, code, detail, extra = {}) {
    super(detail);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

async function readCapped(res, max) {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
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
    if (size > max) {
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
 * One call to the server a connection was made against: its origin and
 * nothing else (`path` is ours, the host never is), the person's token as the
 * bearer. Resolves {status, body} for any answer; throws Upstream for a
 * network failure, a timeout, a redirect or an answer that is not JSON.
 */
async function call(conn, method, path, { body, workspace, max }) {
  const origin = new URL(conn.server.url).origin;
  const headers = { authorization: `Bearer ${conn.token}`, accept: "application/json", "user-agent": "gateway" };
  if (workspace) headers["x-workspace-id"] = workspace;
  if (body !== undefined) headers["content-type"] = "application/json";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), CALL_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "manual", signal: ac.signal });
    } catch (e) {
      throw ac.signal.aborted ? new Upstream(504, "upstream_timeout", `${conn.server.label} did not answer in time`) : new Upstream(502, "upstream_unreachable", `${conn.server.label} could not be reached`);
    }
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel?.();
      throw new Upstream(502, "bad_upstream", `${conn.server.label} answered with a redirect`);
    }
    if (res.status === 204) return { status: 204, body: null };
    if (!/^application\/([a-z0-9.+-]*\+)?json\s*(;|$)/i.test(res.headers.get("content-type") ?? "")) {
      res.body?.cancel?.();
      // A non-JSON failure is still a failure of the right KIND; only a 2xx must be JSON.
      return { status: res.status, body: null };
    }
    let text;
    try {
      text = await readCapped(res, max);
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
    return { status: res.status, body: parsed && typeof parsed === "object" ? parsed : null };
  } finally {
    clearTimeout(timer);
  }
}

/** A non-2xx answer as the short gateway error it becomes (an Upstream, thrown). */
function refusal(conn, r) {
  const code = upstreamCode(r.body);
  const hint = { connect: connectHint(conn.server) };
  if (r.status === 401) throw new Upstream(409, "not_connected", `${conn.server.label} no longer accepts this connection: connect it again`, { reason: "revoked", ...hint });
  if (isAccessRefusal(r.status, r.body)) throw new Upstream(403, "access_required", `${conn.server.label} has not given this team access`, { upstream: code });
  if (r.status === 403) throw new Upstream(403, "scope_missing", `${conn.server.label} refused: connect again and allow running workflows`, { ...(code ? { upstream: code } : {}), ...hint });
  if (r.status === 402) throw new Upstream(403, "upstream_refused", `${conn.server.label} did not accept this run`, code ? { upstream: code } : {});
  if (r.status === 404) throw new Upstream(404, "workflow_not_found", "no such workflow there");
  if (r.status === 400 || r.status === 422) throw new Upstream(400, "invalid_input", `${conn.server.label} did not accept that input`, code ? { upstream: code } : {});
  if (r.status === 429) throw new Upstream(429, "upstream_rate_limited", `${conn.server.label} is limiting requests; try again shortly`);
  throw new Upstream(502, "upstream_unavailable", `${conn.server.label} answered ${r.status >= 500 ? "with an error" : r.status}`);
}

// ---- shaping what comes back ----------------------------------------------------------

const clean = (v, max) => {
  if (typeof v !== "string") return "";
  // Printable text only: control characters out, one line, capped.
  return v.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, max);
};

/** A JSON Schema object's fields as a short list; null when it declares none. */
export function inputSummary(schema) {
  if (!schema || typeof schema !== "object" || !schema.properties || typeof schema.properties !== "object" || Array.isArray(schema.properties)) return null;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x) => typeof x === "string") : []);
  const fields = [];
  for (const [name, def] of Object.entries(schema.properties)) {
    if (fields.length >= MAX_FIELDS) break;
    if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) continue;
    const d = def && typeof def === "object" ? def : {};
    const type = Array.isArray(d.type) ? d.type.filter((t) => typeof t === "string").join("|") : typeof d.type === "string" ? d.type : "string";
    fields.push({ name, type: clean(type, 32) || "string", description: clean(d.description, 200), required: required.has(name) });
  }
  return fields.length ? { fields } : null;
}

function workflowsOf(body) {
  const list = Array.isArray(body?.workflows) ? body.workflows : [];
  const out = [];
  for (const w of list.slice(0, MAX_WORKFLOWS)) {
    if (!w || typeof w !== "object" || typeof w.slug !== "string" || !SLUG_RE.test(w.slug)) continue;
    out.push({ slug: w.slug, name: clean(w.name, NAME_MAX) || w.slug, description: clean(w.description, 300), category: clean(w.category, 40), input: inputSummary(w.inputSchema) });
  }
  return out;
}

/** The workspace a request acts in: the named one when it is in the grant's set, the first otherwise, null when the grant lists none. */
export function pickWorkspace(workspaces, asked) {
  if (asked !== undefined && asked !== null && asked !== "") {
    if (typeof asked !== "string" || !workspaces.some((w) => w.id === asked)) return { error: true };
    return { id: asked };
  }
  return { id: workspaces.length ? workspaces[0].id : null };
}

/** A workflow's name as it appears in a chat message: one line, no `@` (a mention would dispatch an agent), no markup that reads as a link. */
export function messageName(name, slug) {
  const t = clean(String(name ?? ""), NAME_MAX).replace(/@/g, "").replace(/[\[\]()<>`*_~|\\]/g, "").trim();
  return t || slug;
}

// ---- the routes -------------------------------------------------------------------

async function storeCall(env, body) {
  const r = await env.AUTH.get(env.AUTH.idFromName("auth")).fetch("https://auth/", { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`auth store: ${r.status}`);
  return r.json();
}

async function readBody(request) {
  const text = await request.text();
  if (enc.encode(text).length > INPUT_MAX_BYTES + 4096) return { error: fail(413, "too_large", "the request is too large") };
  if (!text) return { body: {} };
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) return { error: fail(400, "bad_json", "the body must be a JSON object") };
    return { body: v };
  } catch {
    return { error: fail(400, "bad_json", "the body must be JSON") };
  }
}

/** The connection, or the Response that says why there is none. */
async function connectionFor(env, login) {
  const c = await appConnection(env, login, CHAT_CONNECTION);
  if (c.state === "ok") return { conn: c };
  if (c.state === "off") return { error: fail(503, "not_configured", "connected services are not configured on this server") };
  if (c.state === "unknown") return { error: fail(404, "unknown_server", "this server offers no chat connection to a service") };
  return { error: fail(409, "not_connected", c.state === "expired" ? `the connection to ${c.server.label} ran out: connect it again` : `connect ${c.server.label} first`, { ...(c.state === "expired" ? { reason: "expired" } : {}), connect: connectHint(c.server) }) };
}

const absentOrString = (v, re) => v === undefined || v === null || v === "" || (typeof v === "string" && re.test(v));

/**
 * Posts the announcement of a run that has started, as the person. Never throws: the run exists
 * whether or not the board took the message, so a board that cannot be reached is an unposted
 * announcement beside the run (`posted: false`), never a failed launch that a retry would repeat.
 */
export async function announceRun(board, input) {
  try {
    const post = await board("POST", "/messages", input);
    if (!post.ok) {
      post.body?.cancel?.();
      return { posted: false, status: post.status, message: null };
    }
    const message = await post.json().then((body) => body?.message ?? null, () => null);
    return { posted: true, status: post.status, message };
  } catch {
    return { posted: false, status: 502, message: null };
  }
}

/**
 * Handles `/connect/clanker-chat/workflows[/<slug>/run]` under a workspace.
 * `rest` is the path after `/w/<ws>`; the caller has authenticated the
 * request. A Response, or null when the path is not one of ours.
 */
export async function chatWorkflowRoutes(env, request, url, { ws, rest, principal, board }) {
  const m = /^\/connect\/clanker-chat\/workflows(?:\/([^/]+)\/run)?\/?$/.exec(rest);
  if (!m) return null;
  const slug = m[1] === undefined ? null : decodeURIComponent(m[1]);
  if (!principal) return fail(401, "unauthorized", "sign in first");
  // The connection is a person's: an agent's token never acts as its owner at the service.
  if (principal.agent !== principal.login) return fail(403, "person_only", "only a person's own token runs a workflow");
  const login = principal.login;

  try {
    if (slug === null) {
      if (request.method !== "GET") return fail(405, "method_not_allowed", "the workflow list is read with GET");
      const c = await connectionFor(env, login);
      if (c.error) return c.error;
      const pick = pickWorkspace(c.conn.workspaces, url.searchParams.get("workspace"));
      if (pick.error) return fail(400, "bad_workspace", "that workspace is not one this connection covers");
      const r = await call(c.conn, "GET", "/api/v1/workflows/definitions", { workspace: pick.id, max: LIST_MAX_BYTES });
      if (r.status !== 200) refusal(c.conn, r);
      if (!r.body) throw new Upstream(502, "bad_upstream", `${c.conn.server.label} answered something this server cannot read`);
      audit(login, "listed");
      return json({ workspace: pick.id, workspaces: c.conn.workspaces, workflows: workflowsOf(r.body) });
    }

    // ---- a run
    if (request.method !== "POST") return fail(405, "method_not_allowed", "a run starts with POST");
    if (!SLUG_RE.test(slug)) return fail(400, "bad_workflow", "that is not a workflow's slug");
    const parsed = await readBody(request);
    if (parsed.error) return parsed.error;
    const b = parsed.body;
    if (typeof b.channel !== "string" || b.channel.length > 200 || !CHANNEL_RE.test(b.channel)) return fail(400, "bad_channel", "`channel` names the board channel the run is announced in");
    const threadId = b.threadId ?? b.thread_root;
    if (!absentOrString(threadId, ID_RE)) return fail(400, "bad_thread", "`threadId` names a message of that channel");
    if (!board) return fail(501, "board_unavailable", "this server runs no boards to announce a run on");
    let inputs = {};
    if (b.input !== undefined && b.input !== null) {
      if (typeof b.input !== "object" || Array.isArray(b.input)) return fail(400, "bad_input", "`input` is an object of the workflow's fields");
      if (enc.encode(JSON.stringify(b.input)).length > INPUT_MAX_BYTES) return fail(413, "too_large", `\`input\` is at most ${INPUT_MAX_BYTES} bytes`);
      inputs = b.input;
    }

    // An `Idempotency-Key` makes the request one: a repeat of the same caller's, for the same workflow, within
    // ten minutes is answered with the first run's result, launches nothing and spends no run of the window.
    // Everything below is the first request's work; its result (or its failure) is told to the store.
    const idemKey = request.headers.get("idempotency-key");
    if (idemKey !== null && !KEY_RE.test(idemKey)) return fail(400, "bad_idempotency_key", "`Idempotency-Key` is up to 128 visible characters, no spaces");
    if (idemKey === null) return await launchRun();
    const idem = { login, workflow: slug, key: idemKey };
    const begun = await storeCall(env, { op: "idem_begin", ...idem });
    if (begun.action === "replay") {
      audit(login, "replayed", { workflow: slug });
      return new Response(begun.body, { status: begun.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "idempotency-replayed": "true" } });
    }
    if (begun.action === "wait") {
      return new Response(JSON.stringify({ error: "that request is still being handled; ask again in a moment", code: "in_progress", detail: "that request is still being handled; ask again in a moment" }, null, 2) + "\n", {
        status: 409,
        headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": "2" },
      });
    }
    if (begun.action !== "run") throw new Error(`idempotency store: ${begun.error ?? "no answer"}`);
    let res;
    try {
      res = await launchRun();
    } catch (e) {
      await storeCall(env, { op: "idem_fail", ...idem, nonce: begun.nonce }).catch(() => null);
      throw e;
    }
    // Only a run that started keeps the key; every refusal gives it back, so the retry runs.
    if (res.status === 201) {
      const stored = await storeCall(env, { op: "idem_finish", ...idem, nonce: begun.nonce, status: res.status, body: await res.clone().text() }).catch(() => null);
      if (!stored?.ok) audit(login, "idempotency_unsaved");
    } else await storeCall(env, { op: "idem_fail", ...idem, nonce: begun.nonce }).catch(() => null);
    return res;

    async function launchRun() {
      const c = await connectionFor(env, login);
      if (c.error) return c.error;
      const pick = pickWorkspace(c.conn.workspaces, b.workspace);
      if (pick.error) return fail(400, "bad_workspace", "that workspace is not one this connection covers");

      // The person must be able to post where the run is announced: the board is asked, as them,
      // before anything is started. A board or a channel that is not theirs is the same refusal.
      const seen = await board("GET", `/grants/explain?channel=${encodeURIComponent(b.channel)}`);
      const may = seen.ok ? await seen.json().catch(() => null) : (seen.body?.cancel?.(), null);
      if (!may || !Array.isArray(may.can) || !may.can.includes("post")) {
        return fail(seen.status === 404 ? 404 : 403, seen.status === 404 ? "not_found" : "not_allowed", "no such channel for you");
      }

      // Counted only once a run is really about to start: a refusal above costs nothing.
      const hit = await storeCall(env, { op: "rate_hit", key: `chat-run:${login}`, limit: RUN_LIMIT, window_ms: RUN_WINDOW_MS });
      if (!hit.ok) {
        audit(login, "rate_limited");
        return new Response(JSON.stringify({ error: `at most ${RUN_LIMIT} runs every ${RUN_WINDOW_MS / 60000} minutes`, code: "rate_limited", detail: `at most ${RUN_LIMIT} runs every ${RUN_WINDOW_MS / 60000} minutes`, retry_after_s: hit.retry_after_s }, null, 2) + "\n", {
          status: 429,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "retry-after": String(hit.retry_after_s) },
        });
      }

      // The hit above RESERVED one run of the window (so runs asked for together cannot all find room);
      // it is spent only by a run that started, and given back by any launch that did not.
      let runId;
      let r;
      try {
        r = await call(c.conn, "POST", `/api/v1/workflows/${encodeURIComponent(slug)}/launch`, { body: { inputs }, workspace: pick.id, max: RUN_MAX_BYTES });
        if (r.status !== 200 && r.status !== 201 && r.status !== 202) refusal(c.conn, r);
        runId = r.body?.runId;
        if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new Upstream(502, "bad_upstream", `${c.conn.server.label} started nothing this server can follow`);
      } catch (e) {
        await storeCall(env, { op: "rate_release", key: `chat-run:${login}`, id: hit.id }).catch(() => null);
        throw e;
      }
      const appUrl = c.conn.server.appUrl;
      const url2 = appUrl ? `${appUrl}/workflows/runs/${encodeURIComponent(runId)}` : null;
      audit(login, "started", { workflow: slug, run: runId });

      // The announcement, authored by the person through the board's own message path. The run is
      // already started: a failure to post is reported beside the run, never instead of it.
      const name = messageName(b.name, slug);
      const where = c.conn.server.label;
      const text = url2 ? `Started ${name} on ${where}: [view the run](${url2})` : `Started ${name} on ${where} (run ${runId})`;
      // The run's id is the write's own key: a retry of this request announces it once.
      const key = `run-${runId}`.slice(0, 128);
      const sent = await announceRun(board, threadId ? { re: threadId, text, id: key } : { channel: b.channel, text, id: key });
      if (!sent.posted) audit(login, "announce_failed", { status: sent.status });
      return json({ runId, url: url2, workspace: pick.id, posted: sent.posted, ...(sent.message ? { message: sent.message } : {}), ...(sent.posted ? {} : { post_status: sent.status }) }, 201);
    }
  } catch (e) {
    if (e instanceof Upstream) {
      audit(login, `refused:${e.code}`);
      // Access not granted: the service no longer honours this person's connection, so it is
      // cleared (best effort) and Settings reads Not connected. Nothing of the answer is kept.
      if (e.code === "access_required") {
        await storeCall(env, { op: "connect_delete", login, name: CHAT_CONNECTION, reason: "access_refused" }).catch(() => null);
        await storeCall(env, { op: "connect_refuse", login, name: CHAT_CONNECTION }).catch(() => null);
      }
      return fail(e.status, e.code, e.message, e.extra);
    }
    if (e instanceof AuthError) return fail(e.status, e.code, e.message);
    throw e;
  }
}

