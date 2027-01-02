// Boards for one GitHub team, chosen by the person who makes the board (the registry keeps it, src/board/registry.ts).
//
// Such a board is used only by the people who are in its team, the person who made it and the ones its grants name
// included. The team decides WHO may use the board; what a person who is in it may do there stays what the board's own
// grants say: nothing here ever grants anything, it only closes the board to everybody else. This is the one place that
// decides it: for every board request a signed-in caller makes, for every call the server makes on a board as a person, for
// the list of boards and for the making of one.
//
// The answer is read through the GitHub App and moves with the admission lifecycle (src/auth/access.ts `teamStillOk`): a
// person who leaves the team loses the board within GATEWAY_ACCESS_RECHECK_S, and when GitHub cannot be asked the last
// answer stands until GATEWAY_ACCESS_UNKNOWN_MS, then it fails closed. A person GitHub has never been able to answer for is
// refused too: `team_unavailable`, a 503, is not a "no" and says why.
import { teamStillOk } from "../auth/access.ts";
import { githubSettings } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { envelope } from "../shared/http.ts";

/** A GitHub team. */
export interface Team {
  readonly org: string;
  /** What GitHub makes of its name: lower case, dashes. */
  readonly slug: string;
  /** `org/slug` */
  readonly key: string;
}

/** The team a key names, or null when it is not `org/slug`. */
export function teamOfKey(key: string): Team | null {
  const [, org = "", slug = ""] =
    /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9][a-z0-9_-]{0,99})$/.exec(
      key.toLowerCase(),
    ) ?? [];
  return slug ? { org, slug, key: `${org}/${slug}` } : null;
}

/** The team a board is for, or null: open to everyone the board's own grants let in. */
export async function teamOfBoard(
  env: Env,
  board: string,
): Promise<Team | null> {
  if (githubSettings(env).mode !== "github") return null;
  const key = await env.BOARD_REGISTRY.getByName("boards").teamOf(board);
  return key === null ? null : teamOfKey(key);
}

/** May this login see the board, as far as its team says? */
export async function teamAdmits(
  env: Env,
  board: string,
  login: string,
): Promise<boolean> {
  const team = await teamOfBoard(env, board);
  return !team || (await teamStillOk(env, githubSettings(env), login, team)).ok;
}

/** The refusal a caller sees, or null when they may use the board. 401 for nobody at all on a team's board. */
export async function teamRefusal(
  env: Env,
  board: string,
  login: string | null,
): Promise<Response | null> {
  const team = await teamOfBoard(env, board);
  if (!team) return null;
  return login
    ? outsideTeam(env, board, team, login)
    : envelope(
        401,
        "unauthorized",
        `the board ${board} is for a team: sign in with \`hq login\`, or use a token from \`hq token create\``,
      );
}

/** The refusal of somebody who is not in `team`, or null when they are. */
export async function outsideTeam(
  env: Env,
  board: string,
  team: Team,
  login: string,
): Promise<Response | null> {
  const access = await teamStillOk(env, githubSettings(env), login, team);
  if (access.ok) return null;
  return access.unanswered
    ? envelope(
        503,
        "team_unavailable",
        `the board ${board} is for the ${team.key} team and GitHub could not say whether ${login} is in it: ${access.detail}`,
      )
    : envelope(
        403,
        "not_in_team",
        `the board ${board} is for the ${team.key} team, and ${login} is not in it; ask a team maintainer to add ${login} on GitHub (the change reaches here within the recheck period)`,
      );
}
