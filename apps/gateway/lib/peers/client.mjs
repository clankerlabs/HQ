// This gateway's calls to a peer: one signed request, answered or failed in a bounded time.
//
// A token is made for ONE peer (its name is the audience) and sent to that peer's configured origin only: the
// origin comes from the host spec, never from a redirect or from anything a peer said, so a token never reaches a
// host the operator did not name. A redirect is not followed. The answer is read up to a bound. Nothing here logs a
// token, a key or a body; what it hands back is a status, a reason and the parsed answer.
import { verifyToken } from "./token.mjs";

/** How long a peer has to answer before it is "not answering". */
const PEER_TIMEOUT_MS = 3000;
/** The most of an answer that is read: a summary is a few kilobytes. */
const ANSWER_MAX_BYTES = 1024 * 1024;

async function readBounded(response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > ANSWER_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * One call to `peer` (a parsed peer entry): `{ ok, status, body, reason, detail }`.
 * `claims` are what the token says besides `aud` (`act` and, as the route needs them, `sub`, `team`, `board`,
 * `label`); `lifetimeS` is how long it lives (60 unless it is a membership question). `reason` is `timeout`,
 * `unreachable`, `too_large`, `redirect` or `refused` (the peer answered 401/403: its own code is in `detail`).
 */
export async function callPeer(identity, peer, { method = "GET", path, search = "", claims, lifetimeS, body, headers = {}, timeoutMs = PEER_TIMEOUT_MS, fetchImpl = fetch }) {
  const token = await identity.sign({ aud: peer.id, ...claims }, { lifetimeS });
  let response;
  try {
    response = await fetchImpl(`${peer.origin}${path}${search}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, authorization: `Peer ${token}`, accept: "application/json" },
      body,
    });
  } catch (e) {
    const timed = e?.name === "TimeoutError" || e?.name === "AbortError";
    return { ok: false, status: 0, reason: timed ? "timeout" : "unreachable", detail: timed ? `no answer in ${timeoutMs / 1000} s` : "could not connect" };
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, status: response.status, reason: "redirect", detail: "the peer answered with a redirect, which is not followed" };
  }
  const text = await readBounded(response).catch(() => null);
  if (text === null) return { ok: false, status: response.status, reason: "too_large", detail: "the answer was larger than this gateway reads" };
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (response.ok) return { ok: true, status: response.status, body: parsed, raw: text };
  const code = parsed?.code ?? parsed?.error?.code ?? null;
  const reason = response.status === 401 || response.status === 403 ? "refused" : response.status >= 500 ? "unavailable" : "failed";
  return { ok: false, status: response.status, reason, detail: code ? String(code).slice(0, 64) : `status ${response.status}`, body: parsed };
}

/**
 * Asks a peer whether `login` is in `team` (as the peer knows it): `{ answered: true, member }` with `member` true, false
 * or "unknown", or `{ answered: false, reason, detail }` when the peer could not be asked or its statement did not hold.
 * The statement is a token the peer signed for this gateway: it is verified against the peer's pinned keys here, and one
 * about another person or team than asked is refused (a statement is never taken for a question it did not answer).
 */
export async function askMembership({ identity, peer, peers, login, team, now = Date.now(), fetchImpl }) {
  const r = await callPeer(identity, peer, { method: "POST", path: "/peers/v1/membership", claims: { act: "membership" }, lifetimeS: 60, body: JSON.stringify({ login, team }), headers: { "content-type": "application/json" }, fetchImpl });
  if (!r.ok) return { answered: false, reason: r.reason, detail: r.detail };
  const statement = typeof r.body?.statement === "string" ? r.body.statement : "";
  const v = await verifyToken(statement, { peers, self: identity.id, expect: { kind: "statement", issuer: peer.id }, now });
  if (!v.ok) return { answered: false, reason: "bad_statement", detail: v.reason };
  if (v.claims.sub.toLowerCase() !== login.toLowerCase() || v.claims.team.toLowerCase() !== team.toLowerCase()) return { answered: false, reason: "bad_statement", detail: "answers another question" };
  return { answered: true, member: v.claims.member };
}
