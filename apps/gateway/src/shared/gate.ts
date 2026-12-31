// What a well-formed admission gate is, for the server's launcher (src/server/launcher.ts, which
// refuses to start without one) and for the Worker (src/auth/settings.ts, which fails closed without one).
import type { Settings } from "../env.ts";
import { peerProblems } from "../peers/config.ts";

const REPO_RE =
  /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;
/** Is this a GitHub `owner/name`? */
export const isRepo = (r: string): boolean => REPO_RE.test(r);

const entriesOf = (value: string | undefined): string[] =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** `GATEWAY_GITHUB_REPOS`: the repositories that gate sign-in, lower-cased. Write access to them admits a login. */
export const gateRepos = (env: Settings): string[] =>
  entriesOf(env.GATEWAY_GITHUB_REPOS?.toLowerCase()).filter(isRepo);

/** How they admit a login (`GATEWAY_ADMIT`): write access to `any` one of them (the default), or to `all`. */
export const gateMode = (env: Settings): "any" | "all" =>
  env.GATEWAY_ADMIT?.trim().toLowerCase() === "all" ? "all" : "any";

const GATE_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/** What a board's name is (the rule `src/board/routes.ts` routes by): lower-case letters, digits and dashes, at most 63. */
export const BOARD_NAME_PATTERN = "[a-z0-9][a-z0-9-]{0,62}";
const BOARD_NAME_RE = new RegExp(`^${BOARD_NAME_PATTERN}$`);
// A GitHub team's slug: what GitHub makes of its name (lower case, dashes), at most 100.
const TEAM_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,99}$/;

/** `GATEWAY_GITHUB_ORG`: one organisation or a comma separated list, lower-cased and without repeats. */
export const gateOrgs = (value: string | undefined): string[] => [
  ...new Set(entriesOf(value?.toLowerCase())),
];

/** A GitHub team as a board names it. */
export interface BoardTeam {
  readonly org: string;
  readonly slug: string;
  /** `org/slug` */
  readonly key: string;
}

/** A setting that maps boards to something, and what is wrong with each entry that says nothing. */
interface PerBoard<T> {
  readonly boards: ReadonlyMap<string, readonly T[]>;
  readonly problems: readonly string[];
}

/**
 * `GATEWAY_BOARD_TEAMS`: `board=org/team-slug` pairs, comma separated. Returns `{ boards, problems }`:
 * `boards` maps a board name to the teams whose members may use it (`{ org, slug, key: "org/slug" }`; a
 * board named twice is open to the members of every team named for it), `problems` says what is wrong
 * with each entry that is not a pair. An entry that is wrong is named, never dropped: a board the owner
 * meant to close to a team must not be open because of a typo.
 */
export function parseBoardTeams(
  value: string | undefined,
): PerBoard<BoardTeam> {
  const boards = new Map<string, BoardTeam[]>();
  const problems: string[] = [];
  for (const entry of entriesOf(value)) {
    const m = /^([^=]*)=([^/]*)\/(.*)$/.exec(entry);
    if (!m) {
      problems.push(
        `GATEWAY_BOARD_TEAMS entry "${entry}" is not board=org/team-slug`,
      );
      continue;
    }
    const [board = "", org = "", slug = ""] = m.slice(1).map((x) => x.trim());
    if (!BOARD_NAME_RE.test(board))
      problems.push(
        `GATEWAY_BOARD_TEAMS entry "${entry}": "${board}" is not a board name (lower-case letters, digits and dashes, at most 63)`,
      );
    else if (!GATE_NAME_RE.test(org))
      problems.push(
        `GATEWAY_BOARD_TEAMS entry "${entry}": "${org}" is not a GitHub organisation`,
      );
    else if (!TEAM_SLUG_RE.test(slug.toLowerCase()))
      problems.push(
        `GATEWAY_BOARD_TEAMS entry "${entry}": "${slug}" is not a GitHub team slug (lower-case letters, digits, dashes and underscores)`,
      );
    else {
      const team = { org: org.toLowerCase(), slug: slug.toLowerCase() };
      const have = boards.get(board) ?? [];
      if (!have.some((t) => t.org === team.org && t.slug === team.slug))
        have.push({ ...team, key: `${team.org}/${team.slug}` });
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
export function parseBoardGuests(value: string | undefined): PerBoard<string> {
  const boards = new Map<string, string[]>();
  const problems: string[] = [];
  // The logins of the board the last `board=` named; null before the first, and after a name that is none.
  let current: string[] | null = null;
  for (const part of entriesOf(value?.replaceAll(";", ","))) {
    const at = part.indexOf("=");
    let login = part;
    if (at >= 0) {
      const board = part.slice(0, at).trim();
      login = part.slice(at + 1).trim();
      current = null;
      if (!BOARD_NAME_RE.test(board)) {
        problems.push(
          `GATEWAY_BOARD_GUESTS entry "${part}": "${board}" is not a board name (lower-case letters, digits and dashes, at most 63)`,
        );
        continue;
      }
      current = boards.get(board) ?? [];
      boards.set(board, current);
      if (!login) {
        problems.push(
          `GATEWAY_BOARD_GUESTS entry "${part}" names no login for the board ${board}`,
        );
        continue;
      }
    } else if (current === null) {
      problems.push(
        `GATEWAY_BOARD_GUESTS entry "${part}" is not board=login[,login...]: no board comes before it`,
      );
      continue;
    }
    if (!GATE_NAME_RE.test(login)) {
      problems.push(
        `GATEWAY_BOARD_GUESTS entry "${part}": "${login}" is not a GitHub login`,
      );
      continue;
    }
    if (!current.includes(login.toLowerCase()))
      current.push(login.toLowerCase());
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
export function gateProblem(env: Settings): string | null {
  const bad: string[] = [];
  const repos = entriesOf(env.GATEWAY_GITHUB_REPOS);
  for (const repo of repos)
    if (!isRepo(repo.toLowerCase()))
      bad.push(`GATEWAY_GITHUB_REPOS entry "${repo}" is not an owner/name`);
  const users = entriesOf(env.GATEWAY_GITHUB_USERS);
  for (const user of users)
    if (!GATE_NAME_RE.test(user))
      bad.push(`GATEWAY_GITHUB_USERS entry "${user}" is not a GitHub login`);
  const orgs = entriesOf(env.GATEWAY_GITHUB_ORG);
  for (const org of orgs)
    if (!GATE_NAME_RE.test(org))
      bad.push(
        `GATEWAY_GITHUB_ORG entry "${org}" is not a GitHub organisation`,
      );
  const teams = parseBoardTeams(env.GATEWAY_BOARD_TEAMS);
  bad.push(...teams.problems);
  if (teams.boards.size && !env.GATEWAY_GITHUB_APP_ID?.trim()) {
    bad.push(
      'GATEWAY_BOARD_TEAMS needs a GitHub App to read team membership (GATEWAY_GITHUB_APP_ID and GATEWAY_GITHUB_APP_KEY), installed on each organisation with the "Members: read" permission',
    );
  }
  bad.push(...parseBoardGuests(env.GATEWAY_BOARD_GUESTS).problems);
  bad.push(...peerProblems(env));
  const admit = (env.GATEWAY_ADMIT ?? "").trim().toLowerCase();
  if (admit && admit !== "any" && admit !== "all")
    bad.push(`GATEWAY_ADMIT "${env.GATEWAY_ADMIT}" is neither "any" nor "all"`);
  if (bad.length) return `the admission gate is malformed: ${bad.join("; ")}`;
  if (!repos.length && !users.length && !orgs.length) {
    return "sign-in is on but no admission gate is set, which would admit every GitHub account: set GATEWAY_GITHUB_REPOS (owner/name, comma separated), GATEWAY_GITHUB_ORG (one or several) or GATEWAY_GITHUB_USERS";
  }
  return null;
}
