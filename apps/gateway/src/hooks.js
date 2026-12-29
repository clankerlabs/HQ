// Incoming hooks: a linked app posts into ONE channel of the workspace's board.
//
//   POST   /w/:ws/hooks        {channel, name}  a person who may post in that
//                              channel makes a hook; 201 {id, name, channel, url}
//                              -- the URL, secret included, is shown ONCE
//   GET    /w/:ws/hooks        the hooks you made (never a secret)
//   DELETE /w/:ws/hooks/:id    revoke one of yours
//   POST   /hooks/:id/:secret  PUBLIC, no other credential: {text, title?,
//                              status?, url?, source?} -> 201 {id}; the message
//                              is a post on the board by `hook-<name>`, a
//                              profile of the person who made the hook
//
// The board has no route of this kind (a secret URL that posts), so this stays
// the gateway's. What a hook may do is what its maker may do: each post is made
// as a profile of theirs, and the board judges it as it judges them. A maker who
// lost the channel, or a board that is gone, is the same 404 as a wrong secret.
//
// The secret is `<128 random bits>.<a MAC of the hook's id and those bits>`, the
// MAC under a subkey of GATEWAY_BROKER_SECRET. The Worker (src/index.js) checks
// the MAC before it names any object, so a URL made up by a stranger opens
// nothing; it then hashes the secret, and the workspace object stores and
// compares only that SHA-256 (the second layer: revocation). The object never
// holds a value that could be replayed, and nothing here can log one.
// A hook can post into its one channel and read nothing. An unknown id, a
// revoked hook, a wrong secret and a channel that is gone or archived are the
// same 404; the hash comparison is constant time, and an unknown id is
// compared against a dummy hash so it costs the same.
//
// The hook's id carries its workspace (`<workspace>~h<hex>`): the public URL
// has no `/w/<workspace>` to route by.

import { accessStillOk, authCall, githubSettings, sha256 } from "./auth.js";
import { boardCall, boardOfWorkspace, boardsAvailable } from "./boards.js";
import { verifyWithAny } from "./keys.js";

export const HOOK_BODY_MAX_BYTES = 16 * 1024;
const HOOK_TEXT_MAX = 4000;
const HOOK_TITLE_MAX = 200;
const HOOK_URL_MAX = 500;
const HOOK_SOURCE_MAX = 60;
export const HOOK_RATE_MAX = 30; // posts per hook per window
const HOOK_RATE_WINDOW_MS = 60_000;
const HOOKS_PER_CHANNEL = 20;
// A board's channel, and a person's login (a hook is a person's: its posts are a profile of theirs).
const CHANNEL_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const PERSON_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,59}$/;
const STATUSES = new Set(["running", "succeeded", "failed", "cancelled"]);
export const HOOK_ID_RE = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})~(h[0-9a-f]{16})$/;
// `<32 hex random>.<64 hex MAC>`: the MAC binds the random part to the hook's id
// under a key only this server holds, so the Worker rejects a forged URL before
// it opens any object (hookMacOk).
export const HOOK_SECRET_RE = /^[0-9a-f]{32}\.[0-9a-f]{64}$/;
const DUMMY_HASH = "0".repeat(64);

const HOOKS_SCHEMA = `
CREATE TABLE IF NOT EXISTS hooks (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  conversation TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  secret_hash  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  win_start    INTEGER NOT NULL DEFAULT 0,
  win_count    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS hooks_conversation ON hooks (conversation);
`;

// `error` is an object here (the service's contract: {error: {code, message}}); `code`
// and `detail` stay beside it as on every other gateway answer.
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data, null, 2) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
export const hookError = (status, code, message, headers = {}) => json({ error: { code, message }, code, detail: message }, status, headers);
// The one answer to every way a hook can be wrong.
export const hookNotFound = () => hookError(404, "not_found", "not found");

const bytes = (s) => new TextEncoder().encode(s).length;
export function randomHex(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}
// Compares two equal-length strings without stopping at the first difference.
export function sameHash(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
// Plain text: control characters other than newline and tab are dropped.
// eslint-disable-next-line no-control-regex
const plain = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n");

const enc = new TextEncoder();
const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
async function hmacHex(keyText, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(keyText), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
// The hooks' own subkey of GATEWAY_BROKER_SECRET (domain separated from the pod
// capability and the pod cookie, which derive theirs the same way).
const hooksKey = (secret) => hmacHex(secret, "gateway-incoming-hooks-v1");
const macOf = async (secret, id, rand) => hmacHex(await hooksKey(secret), `hook-secret-v1\n${id}\n${rand}`);
/** A new secret for a hook id: `<rand>.<mac>`, under the current secret alone. */
export async function mintHookSecret(env, id) {
  const rand = randomHex(16);
  return `${rand}.${await macOf(env.GATEWAY_BROKER_SECRET, id, rand)}`;
}
/**
 * True when the secret's MAC is right for the id (constant time), under the secret or, during a rotation,
 * the previous one (src/keys.js). No key, no hook.
 */
export async function hookMacOk(env, id, secret) {
  if (!env?.GATEWAY_BROKER_SECRET || !HOOK_SECRET_RE.test(secret)) return false;
  const [rand, mac] = secret.split(".");
  return (await verifyWithAny(env, async (key) => sameHash(await macOf(key, id, rand), mac), "hook")) !== null;
}

function hookSummary(h) {
  return { id: h.id, name: h.name, channel: h.conversation, createdAt: h.created_at, lastUsedAt: h.last_used_at };
}

export class Hooks {
  constructor(ws) {
    this.ws = ws;
  }
  init() {
    this.ws.sql.exec(HOOKS_SCHEMA);
  }
  q(...a) {
    return this.ws.q(...a);
  }
  one(...a) {
    return this.ws.one(...a);
  }

  /** The workspace's board, as `login` (or as a profile of theirs): a function, or null when there is none to ask. */
  boardAs(ws, login, label = null) {
    const env = this.ws.env;
    const board = boardOfWorkspace(ws);
    if (!board || !boardsAvailable(env)) return null;
    return (method, path, body) => boardCall(env, { login, label }, board, path, { method, body });
  }

  // One post of the hook's window, taken in one statement: the window restarts when it is over, and
  // the count moves only while it holds room. {win_start} of the window it counts in, or null (the
  // hook is gone, or the window is full).
  reserve(id, now) {
    const over = `? - win_start >= ${HOOK_RATE_WINDOW_MS}`;
    return (
      this.q(
        `UPDATE hooks SET win_start = CASE WHEN ${over} THEN ? ELSE win_start END, win_count = CASE WHEN ${over} THEN 1 ELSE win_count + 1 END
          WHERE id = ? AND (${over} OR win_count < ?) RETURNING win_start`,
        now,
        now,
        now,
        id,
        now,
        HOOK_RATE_MAX,
      )[0] ?? null
    );
  }

  // The post it reserved was not made: given back, if the window is still the one it was taken in.
  release(id, winStart) {
    this.q("UPDATE hooks SET win_count = MAX(0, win_count - 1) WHERE id = ? AND win_start = ?", id, winStart);
  }

  /** Is the person who made a hook still admitted under every gate? Always, on a server without sign-in. */
  async makerAdmitted(login) {
    const env = this.ws.env;
    const gh = githubSettings(env);
    if (gh.mode !== "github") return true;
    const who = await authCall(env, { op: "person", login }).catch(() => null);
    if (!who) return false;
    return (await accessStillOk(env, gh, who)).ok;
  }

  async create(body, me, ws, origin) {
    if (!body || typeof body !== "object") return hookError(400, "bad_request", "body is {channel, name}");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!NAME_RE.test(name)) return hookError(400, "bad_name", "a hook name is letters, digits, spaces, - and _, up to 60");
    if (!PERSON_RE.test(me)) return hookError(403, "person_only", "a hook is made by a person: its posts are theirs to answer for");
    const channel = typeof body.channel === "string" ? body.channel.replace(/^#/, "") : "";
    if (channel.length > 200 || !CHANNEL_RE.test(channel)) return hookError(400, "bad_channel", "channel is a channel of the board, such as deploys or ops/alerts");
    const board = this.boardAs(ws, me);
    if (!board) return hookError(501, "board_unavailable", "this server runs no board for this workspace to post on");
    // The board says whether this person may post there; a board that is not theirs is the same answer.
    const seen = await board("GET", `/grants/explain?channel=${encodeURIComponent(channel)}`);
    const may = seen.ok ? await seen.json().catch(() => null) : (seen.body?.cancel?.(), null);
    if (!may || !Array.isArray(may.can) || !may.can.includes("post")) return hookError(seen.status === 404 ? 404 : 403, seen.status === 404 ? "not_found" : "not_allowed", "no such channel for you");
    if (this.one("SELECT COUNT(*) AS n FROM hooks WHERE conversation = ?", channel).n >= HOOKS_PER_CHANNEL) {
      return hookError(409, "too_many", `a channel has at most ${HOOKS_PER_CHANNEL} hooks`);
    }
    if (!this.ws.env?.GATEWAY_BROKER_SECRET) return hookError(501, "no_key", "this gateway holds no broker secret (GATEWAY_BROKER_SECRET), so it cannot sign hook URLs");
    const id = `${ws}~h${randomHex(8)}`;
    const secret = await mintHookSecret(this.ws.env, id);
    // The channel's limit is part of the statement that makes the hook: two makers asking together
    // cannot both be the twentieth (the count above is the quick answer, this the decision).
    const made = this.q(
      "INSERT INTO hooks (id, name, conversation, created_by, secret_hash, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM hooks WHERE conversation = ?) < ? RETURNING id",
      id,
      name,
      channel,
      me,
      await sha256(secret),
      this.ws.now(),
      channel,
      HOOKS_PER_CHANNEL,
    );
    if (made.length === 0) return hookError(409, "too_many", `a channel has at most ${HOOKS_PER_CHANNEL} hooks`);
    return json({ id, name, channel, url: `${origin.replace(/\/+$/, "")}/hooks/${id}/${secret}` }, 201);
  }

  list(me) {
    return json({ hooks: this.q("SELECT * FROM hooks WHERE created_by = ? ORDER BY created_at, id", me).map(hookSummary) });
  }

  revoke(id, me) {
    const h = this.one("SELECT * FROM hooks WHERE id = ?", id);
    // Someone else's hook is not there, as far as this caller may know.
    if (!h || h.created_by !== me) return hookError(404, "not_found", "no such hook");
    this.q("DELETE FROM hooks WHERE id = ?", id);
    return json({ ok: true, id });
  }

  async route_(request, url, parts, method, body, me, ws) {
    if (!me) return hookError(401, "unauthorized", "hooks need an identity: sign in, or pass ?as=<id> on an open server");
    if (!ws) return hookError(500, "internal", "the workspace is unknown");
    if (parts.length === 1) {
      if (method === "POST") return this.create(body, me, ws, this.ws.env?.GATEWAY_PUBLIC_ORIGIN?.trim() || url.origin);
      if (method === "GET") return this.list(me);
    }
    if (parts.length === 2 && method === "DELETE") return this.revoke(parts[1], me);
    return hookError(404, "not_found", "no such hook route");
  }

  // The public ingress, reached only through the Worker (which sets the
  // x-gateway-hook headers and strips them from everything else).
  async ingest(request) {
    const id = request.headers.get("x-gateway-hook-id") ?? "";
    const given = request.headers.get("x-gateway-hook-hash") ?? "";
    const ws = request.headers.get("x-gateway-workspace") ?? "";
    const h = this.one("SELECT * FROM hooks WHERE id = ?", id);
    const right = sameHash(h?.secret_hash ?? DUMMY_HASH, given);
    // A hook made before boards names a conversation of the old chat, which is no channel: gone.
    if (!h || !right || !CHANNEL_RE.test(h.conversation) || !PERSON_RE.test(h.created_by)) return hookNotFound();
    const board = this.boardAs(ws, h.created_by, `hook-${h.name}`);
    if (!board) return hookNotFound();
    // A hook is its maker's: while they are admitted (the same machine as their tokens and their
    // pod cookie, answered from its stored state, GitHub asked only when it is stale) it posts; once
    // they are refused it is the same 404 as a revoked hook.
    if (!(await this.makerAdmitted(h.created_by))) return hookNotFound();

    const raw = await request.text();
    if (bytes(raw) > HOOK_BODY_MAX_BYTES) return hookError(413, "too_large", `the body is at most ${HOOK_BODY_MAX_BYTES} bytes`);
    let b;
    try {
      b = JSON.parse(raw);
    } catch {
      return hookError(400, "bad_json", "body must be JSON");
    }
    if (!b || typeof b !== "object" || Array.isArray(b)) return hookError(400, "bad_request", "body is an object: {text, title?, status?, url?, source?}");
    const str = (k, max) => {
      if (b[k] === undefined || b[k] === null) return { v: "" };
      if (typeof b[k] !== "string") return { err: hookError(400, `bad_${k}`, `${k} is a string`) };
      const v = plain(b[k]).trim();
      if (v.length > max) return { err: hookError(400, `bad_${k}`, `${k} is at most ${max} characters`) };
      return { v };
    };
    const text = str("text", HOOK_TEXT_MAX);
    if (text.err) return text.err;
    if (!text.v) return hookError(400, "bad_text", "text is required");
    const title = str("title", HOOK_TITLE_MAX);
    if (title.err) return title.err;
    const source = str("source", HOOK_SOURCE_MAX);
    if (source.err) return source.err;
    const link = str("url", HOOK_URL_MAX);
    if (link.err) return link.err;
    if (link.v) {
      let u = null;
      try {
        u = new URL(link.v);
      } catch {
        /* checked below */
      }
      if (!u || u.protocol !== "https:" || !u.hostname || u.username || u.password || /\s/.test(link.v)) {
        return hookError(400, "bad_url", "url is an https URL without credentials");
      }
    }
    let status = "";
    if (b.status !== undefined && b.status !== null) {
      if (typeof b.status !== "string" || !STATUSES.has(b.status)) return hookError(400, "bad_status", "status is running, succeeded, failed or cancelled");
      status = b.status;
    }

    // Per hook, after the secret is right: a stranger cannot use up its budget. One post of the
    // window is RESERVED in one statement (the window and the count are read and moved together, so
    // posts that arrive together cannot all see room), and given back below when no post was made.
    const now = this.ws.now();
    const slot = this.reserve(id, now);
    if (!slot) {
      const cur = this.one("SELECT win_start FROM hooks WHERE id = ?", id);
      if (!cur) return hookNotFound(); // revoked while this request was being read
      const wait = Math.max(1, Math.ceil((cur.win_start + HOOK_RATE_WINDOW_MS - now) / 1000));
      return hookError(429, "slow_down", `at most ${HOOK_RATE_MAX} posts a minute`, { "retry-after": String(wait) });
    }

    // The post: what the app said, with what it is about on a first line, and labels a reader
    // or a watcher can filter on. A name in it mentions nobody: a hook sets no agent off.
    const head = [title.v, status, link.v].filter(Boolean).join(" - ");
    const quiet = (t) => t.replace(/@/g, "@\u200b");
    const labels = { hook: h.id.slice(h.id.indexOf("~") + 1), ...(status ? { status } : {}), ...(source.v ? { source: source.v.slice(0, 256) } : {}) };
    let posted;
    try {
      posted = await board("POST", "/messages", { channel: h.conversation, text: quiet(head ? `${head}\n${text.v}` : text.v), labels });
    } catch (e) {
      this.release(id, slot.win_start);
      throw e;
    }
    if (!posted.ok) {
      posted.body?.cancel?.();
      // Nothing was posted: the budget it took is given back.
      this.release(id, slot.win_start);
      // Its maker may no longer post there, or the board is gone: to the sender, a hook that is not there.
      return posted.status === 403 || posted.status === 404 || posted.status === 401 ? hookNotFound() : hookError(502, "board_failed", "the board did not take the message");
    }
    const message = (await posted.json().catch(() => null))?.message;
    // A revoke that landed while the post was in flight wins: the sender is told what any revoked
    // hook is told, and what was posted is taken back (best effort: the board decides).
    if (!this.one("SELECT 1 AS present FROM hooks WHERE id = ? AND secret_hash = ?", id, h.secret_hash)) {
      if (message?.id) await board("POST", `/messages/${encodeURIComponent(message.id)}/delete`, {}).then((r) => r.body?.cancel?.(), () => {});
      return hookNotFound();
    }
    this.q("UPDATE hooks SET last_used_at = ? WHERE id = ?", now, id);
    return json({ id: message?.id ?? null }, 201);
  }
}
