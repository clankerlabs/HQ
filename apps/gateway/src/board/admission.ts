// Whether the creator of a scheduled send may still act, asked when the send is due.
//
// A live request passes the Worker: the token is verified, the person is checked against every gate of the gateway
// (`accessStillOk`), a board tied to a team asks the team, a guest is let in by the setting that names them and a peer's
// person by the peer's team. The board's alarm passes none of that: it makes the send with the creator's stored principal.
// So the same questions are asked here, through the same functions.
//
// Nothing here grants anything: it can only say no to what the board would have allowed. It throws when the answer is not
// known (the sign-in store or GitHub could not be asked): the send then waits, and is never made without the answer.
import { accessStillOk } from "../auth/access.ts";
import { authStore } from "../auth/client.ts";
import { githubSettings } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { peerSettings } from "../peers/config.ts";
import { peerBoardDecision } from "../peers/membership.ts";
import type { TokenReference } from "./caller.ts";
import { guestBoardsOf } from "./guests.ts";
import { teamRefusal } from "./teams.ts";

const USER = /^gateway:user:([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;
const PEER =
  /^gateway:peer:([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?):([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;

/** Let in (the board's grants decide the rest), or a definite no: the schedule then ends as `revoked`. */
export type Admitted =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };
const YES: Admitted = { ok: true };
const no = (reason: string): Admitted => ({ ok: false, reason });

/** `token` is the one the schedule was made with, when it was made with one. */
export async function creatorAdmitted(
  env: Env,
  board: string,
  principal: { readonly id: string; readonly kind: string },
  token: TokenReference | null = null,
): Promise<Admitted> {
  const github = githubSettings(env);
  // A server without sign-in has nobody to ask: the board's grants are all there is.
  if (github.mode !== "github") return YES;

  const [, peer, peerLogin] = PEER.exec(principal.id) ?? [];
  if (peer && peerLogin) return peerBoardDecision(env, peerLogin, board, peer);

  const login = USER.exec(principal.id)?.[1]?.toLowerCase();
  if (!login)
    return principal.kind === "person"
      ? no("the schedule's creator is not a person of this gateway")
      : YES;

  const store = authStore(env);
  const person = await store.people.byLogin(login);
  if (!person) return no(`${login} is not known to this gateway`);

  if (person.person_guest) {
    // A guest is let in by the invitation (the setting, or a peer's team) and by nothing else: the gates refused them.
    if (guestBoardsOf(env, login).includes(board)) return YES;
    return peerSettings(env).boards.size
      ? peerBoardDecision(env, login, board)
      : no(`${login} is no longer a guest of this board`);
  }

  const access = await accessStillOk(env, github, person);
  if (!access.ok && access.unanswered) throw new Error(access.detail);
  if (!access.ok) return no(access.detail);

  // 403: not in the team. 503: GitHub could not say, which is not a no.
  const closed = await teamRefusal(env, board, login);
  if (closed && closed.status !== 403)
    throw new Error(
      `the team of ${board} could not be asked (${closed.status})`,
    );
  if (closed) return no(`${login} is not in the team this board is tied to`);

  // A token that was signed out or revoked while it was still due to stand is the person saying this is not theirs to send
  // any more. One that simply ran out is not asked about: a schedule is meant to outlive it.
  if (
    token &&
    Date.now() < token.exp &&
    !(await store.tokens.list(login)).some((t) => t.id === token.id)
  )
    return no("the token this schedule was made with was revoked");
  return YES;
}
