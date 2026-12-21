// Boards tied to GitHub teams (GATEWAY_BOARD_TEAMS, `board=org/team-slug,...`).
//
// A board named there is used only by the people who are in one of its teams, the people who made
// it and the ones its grants name included. The team feeds WHO may use the board; what a person who
// is in the team may do on it stays what the board's own grants say (src/boards.js, `workspaceAccess`
// and the board's `/me`): this module never grants anything, it only closes the board to everybody else.
//
// This file is the one place that decides it. `src/boards.js` asks it for every board request a
// signed-in caller makes (`boardRoutes`), for every call the server makes on a board as a person
// (`boardCall`: workspace membership, hooks, runs), for the list of boards and for the making of one.
//
// The answer is read through the GitHub App and moves with the admission machine (src/auth.js
// `teamStillOk`): a person who leaves the team loses the board within GATEWAY_ACCESS_RECHECK_S, and
// when GitHub cannot be asked the last answer stands until GATEWAY_ACCESS_UNKNOWN_MS, then it fails
// closed. A person GitHub has never been able to answer for is refused too: `team_unavailable`, a 503,
// is not a "no" and says why.
import { githubSettings, teamStillOk } from "./auth.js";

/** The protocol's own error shape (the same as `refuse` in src/boards.js). */
const refuse = (status, code, message) =>
  new Response(JSON.stringify({ error: { code, message } }) + "\n", {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

/** The teams a board is tied to (`[{ org, slug, key }]`), or none: open to everyone the board's own grants let in. */
export function teamsOfBoard(env, board) {
  const gh = githubSettings(env);
  return gh.mode === "github" ? (gh.boardTeams.get(board) ?? []) : [];
}

/**
 * May this login use this board, as far as its teams say? `{ ok: true }` where the board is tied to no
 * team or the person is in one of its teams, `{ ok: false, refused }` when they are not, and
 * `{ ok: false, unavailable }` when GitHub cannot say and nothing earlier stands. Each carries `detail`.
 */
async function teamDecision(env, board, login) {
  const teams = teamsOfBoard(env, board);
  if (!teams.length) return { ok: true };
  const gh = githubSettings(env);
  const noes = [];
  let unanswered = null;
  for (const team of teams) {
    const r = await teamStillOk(env, gh, login, team);
    if (r.ok) return { ok: true };
    if (r.unanswered) unanswered = r.detail;
    else noes.push(r.detail);
  }
  if (unanswered !== null)
    return { ok: false, unavailable: true, detail: unanswered };
  return {
    ok: false,
    refused: true,
    detail: noes.join("; "),
    teams: teams.map((t) => t.key),
  };
}

/** The refusal a caller sees, or null when they may use the board. 401 for no caller at all on a board tied to a team. */
export async function teamRefusal(env, board, login) {
  // A board tied to a team is for the people in it: nobody is not one of them. (Discovery routes that read no token
  // are answered on an open board only.)
  if (!login) return teamsOfBoard(env, board).length ? refuse(401, "unauthorized", `the board ${board} is for a team: sign in with \`coordinator login\`, or use a token from \`coordinator token\``) : null;
  const d = await teamDecision(env, board, login);
  if (d.ok) return null;
  if (d.unavailable)
    return refuse(
      503,
      "team_unavailable",
      `the board ${board} is for the ${teamsOfBoard(env, board)
        .map((t) => t.key)
        .join(
          " or ",
        )} team and GitHub could not say whether ${login} is in it: ${d.detail}`,
    );
  return refuse(
    403,
    "not_in_team",
    `the board ${board} is for the ${d.teams.join(" or ")} team, and ${login} is not in it; ask a team maintainer to add ${login} on GitHub (the change reaches here within the recheck period)`,
  );
}

/**
 * The list of boards (`GET /b`) as this person may use them: a board tied to a team is dropped for
 * someone outside it. The response is passed through as it is when nothing is tied.
 */
export async function teamFilteredList(env, response, login) {
  const gh = githubSettings(env);
  if (gh.mode !== "github" || !gh.boardTeams.size || !response.ok)
    return response;
  const body = await response
    .clone()
    .json()
    .catch(() => null);
  if (!body || !Array.isArray(body.boards)) return response;
  const kept = [];
  for (const b of body.boards) {
    const tied = typeof b?.name === "string" && gh.boardTeams.has(b.name);
    if (!tied || (await teamDecision(env, b.name, login)).ok) kept.push(b);
  }
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(JSON.stringify({ ...body, boards: kept }), {
    status: response.status,
    headers,
  });
}

/** The name in the body of `POST /b {name}`, or null (the board itself answers a body it cannot read). */
export async function boardNameInBody(request) {
  const body = await request
    .clone()
    .json()
    .catch(() => null);
  return typeof body?.name === "string" ? body.name.toLowerCase() : null;
}
