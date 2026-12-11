// The guest's side of the request path (rules: src/board-guests.js).
//
//   `guestFrontGate`    one answer for every route group a guest's token does not reach, asked before any
//                       route reads the request: the routes that never identify a caller by token (the
//                       broker, the pod gate, the hook ingress, the connect callbacks) are closed to a
//                       guest's token here, the ones that do are closed by `authenticate` as well.
//   `guestFilteredList` `GET /b` for a guest: the boards they are a guest of, and no other.
import { authCall, githubSettings } from "./auth.js";
import { GUEST_SCOPE, guestBoardNames, guestDecision, guestsConfigured } from "./board-guests.js";

/** Both error shapes at once (the protocol's and the gateway's own), so every client reads the code. */
const refusal = (status, code, message) =>
  new Response(JSON.stringify({ error: { code, message }, code, detail: message }) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

/**
 * A 403 `guest_scope` for a request that carries a guest's token to a route group a guest does not reach,
 * else null. It asks the sign-in store about the token only when the gateway names guests at all and the
 * path is one a guest does not reach, so a gateway without guests pays nothing.
 */
export async function guestFrontGate(env, request, url) {
  if (githubSettings(env).mode !== "github" || !guestsConfigured(env)) return null;
  if (guestDecision(request.method, url.pathname).decision !== "refused") return null;
  const header = request.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  const row = await authCall(env, { op: "verify", token });
  return row?.guest ? refusal(403, GUEST_SCOPE, "this token is a guest's: it reaches the boards its person was invited to and nothing else, and this route is not one of them") : null;
}

/** The list of boards as a guest may see it: only the boards the login is a guest of. */
export async function guestFilteredList(env, response, login) {
  if (!response.ok) return response;
  const body = await response
    .clone()
    .json()
    .catch(() => null);
  if (!body || !Array.isArray(body.boards)) return response;
  const mine = await guestBoardNames(env, login);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...body, boards: body.boards.filter((b) => mine.includes(b?.name)) }), { status: response.status, headers });
}
