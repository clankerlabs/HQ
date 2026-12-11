// What a well-formed admission gate is, for the server's launcher (lib/serve.mjs, which refuses to
// start without one) and for the Worker (src/github-app.js re-exports it, src/auth.js fails closed on
// it). Import-free on purpose: the pod's copy of this package ships bin/ and lib/ only.
import { peerProblems } from "./peers/config.mjs";

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
/** Is this a GitHub `owner/name`? */
export const isRepo = (r) => typeof r === "string" && REPO_RE.test(r);

const GATE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** What a board's name is (the rule `src/boards.js` routes by): lower-case letters, digits and dashes, at most 63. */
export const BOARD_NAME_PATTERN = "[a-z0-9][a-z0-9-]{0,62}";
const BOARD_NAME_RE = new RegExp(`^${BOARD_NAME_PATTERN}$`);
// A GitHub team's slug: what GitHub makes of its name (lower case, dashes), at most 100.
const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/;

/** `GATEWAY_GITHUB_ORG`: one organisation or a comma separated list, lower-cased and without repeats. */
export function gateOrgs(value) {
  return [...new Set(String(value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
}

/**
 * `GATEWAY_BOARD_TEAMS`: `board=org/team-slug` pairs, comma separated. Returns `{ boards, problems }`:
 * `boards` maps a board name to the teams whose members may use it (`{ org, slug, key: "org/slug" }`; a
 * board named twice is open to the members of every team named for it), `problems` says what is wrong
 * with each entry that is not a pair. An entry that is wrong is named, never dropped: a board the owner
 * meant to close to a team must not be open because of a typo.
 */
export function parseBoardTeams(value) {
  const boards = new Map();
  const problems = [];
  for (const entry of String(value ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const m = /^([^=]*)=([^/]*)\/(.*)$/.exec(entry);
    if (!m) {
      problems.push(`GATEWAY_BOARD_TEAMS entry "${entry}" is not board=org/team-slug`);
      continue;
    }
    const [, board, org, slug] = m.map((x) => x.trim());
    if (!BOARD_NAME_RE.test(board)) problems.push(`GATEWAY_BOARD_TEAMS entry "${entry}": "${board}" is not a board name (lower-case letters, digits and dashes, at most 63)`);
    else if (!GATE_NAME_RE.test(org)) problems.push(`GATEWAY_BOARD_TEAMS entry "${entry}": "${org}" is not a GitHub organisation`);
    else if (!TEAM_SLUG_RE.test(slug.toLowerCase())) problems.push(`GATEWAY_BOARD_TEAMS entry "${entry}": "${slug}" is not a GitHub team slug (lower-case letters, digits, dashes and underscores)`);
    else {
      const team = { org: org.toLowerCase(), slug: slug.toLowerCase() };
      const have = boards.get(board) ?? [];
      if (!have.some((t) => t.org === team.org && t.slug === team.slug)) have.push({ ...team, key: `${team.org}/${team.slug}` });
      boards.set(board, have);
    }
  }
  return { boards, problems };
}

/**
 * `GATEWAY_BOARD_GUESTS`: `board=login[,login...]` entries, which name the GitHub logins that may use ONE
 * board of this gateway although none of its gates admits them (a person of another team, on a board two
 * teams share). Boards are separated by `;` (a `,` before a new `board=` also starts one), logins by `,`.
 * Returns `{ boards, problems }`: `boards` maps a board name to its guests' logins (lower case, no repeats),
 * `problems` says what is wrong with each entry that is not well formed. An entry that is wrong is named,
 * never dropped: a typo must not quietly leave a person out, and must not quietly let anyone in.
 */
export function parseBoardGuests(value) {
  const boards = new Map();
  const problems = [];
  let current = null;
  for (const part of String(value ?? "").split(/[;,]/).map((s) => s.trim()).filter(Boolean)) {
    const at = part.indexOf("=");
    let login = part;
    if (at >= 0) {
      const board = part.slice(0, at).trim();
      login = part.slice(at + 1).trim();
      current = null;
      if (!BOARD_NAME_RE.test(board)) {
        problems.push(`GATEWAY_BOARD_GUESTS entry "${part}": "${board}" is not a board name (lower-case letters, digits and dashes, at most 63)`);
        continue;
      }
      current = board;
      if (!boards.has(board)) boards.set(board, []);
      if (!login) {
        problems.push(`GATEWAY_BOARD_GUESTS entry "${part}" names no login for the board ${board}`);
        continue;
      }
    } else if (current === null) {
      problems.push(`GATEWAY_BOARD_GUESTS entry "${part}" is not board=login[,login...]: no board comes before it`);
      continue;
    }
    if (!GATE_NAME_RE.test(login)) {
      problems.push(`GATEWAY_BOARD_GUESTS entry "${part}": "${login}" is not a GitHub login`);
      continue;
    }
    const have = boards.get(current);
    if (!have.includes(login.toLowerCase())) have.push(login.toLowerCase());
  }
  return { boards, problems };
}

/**
 * What is wrong with the admission gate as written, or null when sign-in has a usable one. Sign-in
 * is on for everyone who passes the gates, so a gate that is missing or that silently lost entries
 * is "admit everyone with a GitHub token": every entry must be well formed (a bad one is named, never
 * dropped), GATEWAY_ADMIT must say `any` or `all`, and at least one of GATEWAY_GITHUB_REPOS, _ORG and
 * _USERS must be set. GATEWAY_GITHUB_ORG may list several organisations (a person in any one is admitted).
 * GATEWAY_BOARD_TEAMS ties boards to GitHub teams and asks GitHub through the App, so it needs one
 * (GATEWAY_GITHUB_APP_ID). GATEWAY_BOARD_GUESTS names logins that may use one board without passing a gate:
 * every entry must be well formed too. `env` is any object with the GATEWAY_* names.
 */
export function gateProblem(env) {
  const list = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = [];
  const repos = list(env.GATEWAY_GITHUB_REPOS);
  for (const r of repos) if (!isRepo(r.toLowerCase())) bad.push(`GATEWAY_GITHUB_REPOS entry "${r}" is not an owner/name`);
  const users = list(env.GATEWAY_GITHUB_USERS);
  for (const u of users) if (!GATE_NAME_RE.test(u)) bad.push(`GATEWAY_GITHUB_USERS entry "${u}" is not a GitHub login`);
  const orgs = list(env.GATEWAY_GITHUB_ORG);
  for (const o of orgs) if (!GATE_NAME_RE.test(o)) bad.push(`GATEWAY_GITHUB_ORG entry "${o}" is not a GitHub organisation`);
  const teams = parseBoardTeams(env.GATEWAY_BOARD_TEAMS);
  bad.push(...teams.problems);
  if (teams.boards.size && !String(env.GATEWAY_GITHUB_APP_ID ?? "").trim()) {
    bad.push('GATEWAY_BOARD_TEAMS needs a GitHub App to read team membership (GATEWAY_GITHUB_APP_ID and GATEWAY_GITHUB_APP_KEY), installed on each organisation with the "Members: read" permission');
  }
  bad.push(...parseBoardGuests(env.GATEWAY_BOARD_GUESTS).problems);
  bad.push(...peerProblems(env));
  const admit = String(env.GATEWAY_ADMIT ?? "").trim().toLowerCase();
  if (admit && admit !== "any" && admit !== "all") bad.push(`GATEWAY_ADMIT "${env.GATEWAY_ADMIT}" is neither "any" nor "all"`);
  if (bad.length) return `the admission gate is malformed: ${bad.join("; ")}`;
  if (!repos.length && !users.length && !orgs.length) {
    return "sign-in is on but no admission gate is set, which would admit every GitHub account: set GATEWAY_GITHUB_REPOS (owner/name, comma separated), GATEWAY_GITHUB_ORG (one or several) or GATEWAY_GITHUB_USERS";
  }
  return null;
}

