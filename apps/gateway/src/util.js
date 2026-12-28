// Small helpers two modules share. Import-free on purpose: `broker.js` is also run
// under Node by the engine's broker-contract test, so what it reaches must not pull
// the sign-in stack in.

/** A pod agent's identity: the owner's login, then `.<label>` for a named agent. */
export const agentIdFor = (login, label) => (label ? `${login}.${label}` : login);

/** What an agent's label may be: letters, digits, `_` and `-`, at most 64. */
export const AGENT_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A GitHub login as a list of managers holds it: lower case. */
export const MANAGER_LOGIN = /^[a-z0-9][a-z0-9-]{0,38}$/;

/**
 * The logins of a comma (or space) separated list (`GATEWAY_DEFAULT_MANAGERS`), lower case, each once. What is not a
 * GitHub login is left out and named in `problems`, so a typo is seen in the log and never makes someone a manager.
 */
export function parseManagers(text) {
  const logins = [];
  const problems = [];
  for (const part of String(text ?? "").split(/[,\s]+/)) {
    const login = part.toLowerCase();
    if (!login) continue;
    if (!MANAGER_LOGIN.test(login)) problems.push(login);
    else if (!logins.includes(login)) logins.push(login);
  }
  return { logins, problems };
}

/** Constant-time comparison of two 64-character hex digests. */
export function sameHex(a, b) {
  if (typeof a !== "string" || a.length !== b.length || !/^[0-9a-f]{64}$/.test(a)) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** The most a request body may hold on the JSON routes (boards and the hook ingress have their own limits). */
export const BODY_MAX_BYTES = 2 * 1024 * 1024;

/** The most a request to a board may hold: a file is at most 4 MB (the protocol's own limit) and its envelope a little more. */
export const BOARD_BODY_MAX_BYTES = 8 * 1024 * 1024;

/**
 * The request with its body bounded: `{ request }` (the same one when its declared length is within
 * the limit; a buffered copy when it declared none, read no further than the limit) or `{ over: true }`
 * when it is larger. A body is read only after this has said yes, so a caller that streams megabytes
 * into JSON.parse is told 413 first.
 */
export async function boundedBody(request, max = BODY_MAX_BYTES) {
  if (request.method === "GET" || request.method === "HEAD" || !request.body) return { request };
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared)) return Number(declared) > max ? { over: true } : { request };
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return { over: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return { request: new Request(request, { body: bytes }) };
}
