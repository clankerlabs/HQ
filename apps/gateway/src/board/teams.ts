// Boards tied to GitHub teams (GATEWAY_BOARD_TEAMS, `board=org/team-slug,...`).
//
// A board named there is used only by the people who are in one of its teams, the people who made it and the ones its grants
// name included. The team decides WHO may use the board; what a person who is in it may do there stays what the board's own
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
import type { BoardTeam } from "../shared/gate.ts";
import { envelope } from "../shared/http.ts";

/** The teams a board is tied to, or none: open to everyone the board's own grants let in. */
function teamsOfBoard(env: Env, board: string): readonly BoardTeam[] {
  const github = githubSettings(env);
  return github.mode === "github" ? (github.boardTeams.get(board) ?? []) : [];
}

const inWords = (teams: readonly BoardTeam[]): string =>
  teams.map((t) => t.key).join(" or ");

type TeamDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly unanswered: boolean;
      readonly detail: string;
    };

async function teamDecision(
  env: Env,
  teams: readonly BoardTeam[],
  login: string,
): Promise<TeamDecision> {
  const github = githubSettings(env);
  let unanswered: string | null = null;
  const refused: string[] = [];
  for (const team of teams) {
    const access = await teamStillOk(env, github, login, team);
    if (access.ok) return { ok: true };
    if (access.unanswered) unanswered = access.detail;
    else refused.push(access.detail);
  }
  return unanswered === null
    ? { ok: false, unanswered: false, detail: refused.join("; ") }
    : { ok: false, unanswered: true, detail: unanswered };
}

/** May this login see the board, as far as its teams say? */
export async function teamAdmits(
  env: Env,
  board: string,
  login: string,
): Promise<boolean> {
  const teams = teamsOfBoard(env, board);
  return !teams.length || (await teamDecision(env, teams, login)).ok;
}

/** The refusal a caller sees, or null when they may use the board. 401 for nobody at all on a board tied to a team. */
export async function teamRefusal(
  env: Env,
  board: string,
  login: string | null,
): Promise<Response | null> {
  const teams = teamsOfBoard(env, board);
  if (!teams.length) return null;
  if (!login)
    return envelope(
      401,
      "unauthorized",
      `the board ${board} is for a team: sign in with \`hq login\`, or use a token from \`hq token create\``,
    );
  const decision = await teamDecision(env, teams, login);
  if (decision.ok) return null;
  if (decision.unanswered)
    return envelope(
      503,
      "team_unavailable",
      `the board ${board} is for the ${inWords(teams)} team and GitHub could not say whether ${login} is in it: ${decision.detail}`,
    );
  return envelope(
    403,
    "not_in_team",
    `the board ${board} is for the ${inWords(teams)} team, and ${login} is not in it; ask a team maintainer to add ${login} on GitHub (the change reaches here within the recheck period)`,
  );
}
