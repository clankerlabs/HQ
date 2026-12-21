// Whether the creator of a scheduled send may still act, asked when the send is due.
//
// A live request passes the Worker: the token is verified, the person is checked against every gate
// of the gateway (the user list, the organisations, push access to the gate repositories: `accessStillOk`),
// a board tied to a team asks the team (`teamRefusal`), a guest is let in by the setting that names them,
// and a peer's person by the peer's team. A scheduled send passes none of that: the board's alarm
// makes it with the creator's stored principal, and the board's own grants were all that was asked
// (`accessNow`). So a person who was removed from the organisation or the team, or whose invitation was
// taken out, kept posting for as long as the schedule lived (up to a year, as often as every minute).
//
// This file asks the same questions, through the same functions, for a principal the board stored:
//
//   { ok: true }            still admitted: the send is made (the board's grants decide the rest)
//   { ok: false, reason }   a definite no: the schedule ends as `revoked`
//   throws                  the answer is not known (the sign-in store or GitHub could not be asked): the
//                           send waits and is tried again, and is never made without the answer
//
// Nothing here grants anything: it can only say no to what the board would have allowed.
import { authCall, accessStillOk, githubSettings } from "../auth.js";
import { teamRefusal } from "../board-teams.js";
import { guestBoardsOf, peerGuests } from "../board-guests.js";
import { peerSettings } from "../../lib/peers/config.mjs";

const USER = /^gateway:user:([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;
const PEER = /^gateway:peer:([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?):([A-Za-z0-9][A-Za-z0-9-]{0,38})$/;

const yes = Object.freeze({ ok: true });
const no = (reason) => ({ ok: false, reason });

/**
 * `principal` is what the schedule stored of its creator (`{ id, kind, ... }`); `token` is `{ id, exp }` of the token the
 * schedule was made with, or null. `board` is the board's name.
 */
export async function creatorAdmitted(env, board, principal, token = null) {
  const gh = githubSettings(env);
  // A server without sign-in has nobody to ask: the board's grants are all there is.
  if (gh.mode !== "github") return yes;

  const peer = PEER.exec(String(principal?.id ?? ""));
  if (peer) {
    // A person of a peer: the entry that lists the peer's team for this board, and the peer's own word that they are still in it.
    const decided = await peerGuests.decide(env, peer[2], board, peer[1]);
    return decided.ok ? yes : no(decided.reason);
  }
  const user = USER.exec(String(principal?.id ?? ""));
  if (!user) return principal?.kind === "person" ? no("the schedule's creator is not a person of this gateway") : yes;
  const login = user[1].toLowerCase();

  let person;
  try {
    person = await authCall(env, { op: "person", login });
  } catch (error) {
    // The sign-in store answers 404 for a login it has never seen: not a person who can be admitted, a definite no.
    if (/auth store: 404$/.test(String(error?.message))) return no(`${login} is not known to this gateway`);
    throw error;
  }

  if (person.person_guest) {
    // A guest is let in by the invitation (the setting, or a peer's team), asked now, and by nothing else: the gates refused them.
    if (guestBoardsOf(env, login).includes(board)) return yes;
    if (peerSettings(env).boards.size) {
      const decided = await peerGuests.decide(env, login, board, null);
      return decided.ok ? yes : no(decided.reason);
    }
    return no(`${login} is no longer a guest of this board`);
  }

  const admitted = await accessStillOk(env, gh, person);
  if (!admitted.ok && admitted.unanswered) throw new Error(admitted.detail ?? `the gates could not be asked about ${login}`);
  if (!admitted.ok) return no(admitted.detail ?? `${login} is no longer admitted by this gateway's gates`);

  // A board tied to a team is for the people in it. 403: not in it. 503: GitHub could not say, which is not a no.
  const closed = await teamRefusal(env, board, login);
  if (closed) {
    if (closed.status === 403) return no(`${login} is not in the team this board is tied to`);
    throw new Error(`the team of ${board} could not be asked (${closed.status})`);
  }

  // The token the schedule was made with, while it was still due to stand: one that was signed out or revoked since is the person
  // saying this is not theirs to send any more. (One that simply ran out is not asked about: a schedule is meant to outlive it.)
  if (token && typeof token.id === "string" && Number.isFinite(token.exp) && Date.now() < token.exp) {
    const live = await authCall(env, { op: "list", login });
    if (!Array.isArray(live)) throw new Error("the sign-in store did not list the person's tokens");
    if (!live.some((t) => t.id === token.id)) return no("the token this schedule was made with was revoked");
  }
  return yes;
}
