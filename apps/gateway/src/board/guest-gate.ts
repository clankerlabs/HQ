// The guest's side of the request path (rules: src/board/guests.ts): one answer for every route group a guest's token does
// not reach, asked before any route reads the request. The routes that never identify a caller by token (the broker, the
// pod gate, the hook ingress, the connect callbacks) are closed to a guest's token here; the ones that do are closed by
// `authenticate` as well.
import { authStore } from "../auth/client.ts";
import { isGithubMode } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { bearer, refusal } from "../shared/http.ts";
import { GUEST_SCOPE, guestDecision, guestsConfigured } from "./guests.ts";

/**
 * A 403 `guest_scope` for a request that carries a guest's token to a route group a guest does not reach,
 * else null. It asks the sign-in store about the token only when the gateway names guests at all and the
 * path is one a guest does not reach, so a gateway without guests pays nothing.
 */
export async function guestFrontGate(
  env: Env,
  request: Request,
  url: URL,
): Promise<Response | null> {
  if (!isGithubMode(env) || !guestsConfigured(env)) return null;
  if (guestDecision(request.method, url.pathname).decision !== "refused")
    return null;
  const token = bearer(request);
  const row = token ? await authStore(env).tokens.verify(token) : null;
  return row?.guest
    ? refusal(
        403,
        GUEST_SCOPE,
        "this token is a guest's: it reaches the boards its person was invited to and nothing else, and this route is not one of them",
      )
    : null;
}
