// Who is in the GitHub teams a fleet's `place` rules name. The membership is
// read ONCE per run, before any host is opened, with the same GitHub App
// installation token the engine reads organisation membership with
// (`container/org-token.ts`: `members: read`, minted per organisation, never
// stored). `placementFor` then stays synchronous: it only looks the login up.

import type { OrgTokenSource } from "../container/org-token.js";
import { orgAppSecretNames, orgTokenSource } from "../container/org-token.js";
import type { HostEngineDeps } from "../host/engine.js";
import { openState, secretsProvider } from "../host/engine.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import type { HostRefResolvers } from "../hostref.js";
import type { Fleet } from "../schema/fleet.js";
import { resolveFleetHost } from "./read.js";
import { fleetHostNames, fleetView } from "./placement.js";

const GITHUB_API = "https://api.github.com";
const PER_PAGE = 100;
const MAX_PAGES = 100;

/** `org/slug` (lowercase) of every team a fleet's `place` rules name, to the lowercase logins in it. */
export type PlacementTeams = ReadonlyMap<string, ReadonlySet<string>>;

/** The key a team has in `PlacementTeams`: lowercase, as GitHub treats login and slug. */
export function teamKey(team: string): string {
  return team.toLowerCase();
}

/** The distinct teams the `place` rules name, in rule order (none when no rule names one). */
export function placementTeamNames(fleet: Fleet): string[] {
  const seen = new Set<string>();
  for (const r of fleet.place ?? [])
    if (r.team !== undefined) seen.add(teamKey(r.team));
  return [...seen];
}

/** What a team read needs: the HTTP seam and a source of installation tokens. */
export interface TeamMembershipDeps {
  fetch: FetchLike;
  orgToken: OrgTokenSource;
}

/** Why a team's members could not be read, naming the team and what is missing. */
function unreadable(team: string, why: string, permission: boolean): string {
  return permission
    ? `the members of team \`${team}\` could not be read (${why}): the GitHub App needs the organisation permission "Members: read" and must be installed on ${team.split("/")[0]}`
    : `the members of team \`${team}\` could not be read (${why})`;
}

async function readTeam(team: string, deps: TeamMembershipDeps) {
  const [org, slug] = team.split("/") as [string, string];
  let token: string;
  try {
    token = await deps.orgToken(org);
  } catch (e) {
    throw new Error(unreadable(team, (e as Error).message, true));
  }
  const members = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await deps.fetch(
        `${GITHUB_API}/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/members?per_page=${PER_PAGE}&page=${page}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "factory-engine",
          },
        },
      );
    } catch (e) {
      throw new Error(unreadable(team, (e as Error).message, false));
    }
    if (!res.ok) {
      const denied = res.status === 403 || res.status === 404;
      throw new Error(
        unreadable(
          team,
          denied
            ? `GitHub answered ${res.status}: no such team, or the App cannot see it`
            : `GitHub answered ${res.status}`,
          denied,
        ),
      );
    }
    let list: unknown;
    try {
      list = JSON.parse(await res.text());
    } catch {
      throw new Error(unreadable(team, "GitHub's answer was not JSON", false));
    }
    if (!Array.isArray(list))
      throw new Error(
        unreadable(team, "GitHub's answer was not a list", false),
      );
    for (const m of list) {
      const login = (m as { login?: unknown }).login;
      if (typeof login === "string") members.add(login.toLowerCase());
    }
    if (list.length < PER_PAGE) return members;
  }
  throw new Error(
    unreadable(team, `more than ${MAX_PAGES * PER_PAGE} members`, false),
  );
}

/**
 * Read every team the fleet's `place` rules name, once. A fleet whose rules
 * name no team makes no call and answers an empty map. A team that cannot be
 * read refuses the whole read (every team is tried, and the refusal names each
 * one that failed): placement is a fact about the whole fleet, so a guess for
 * one team would put a person's pod on the wrong host.
 */
export async function resolvePlacementTeams(
  fleet: Fleet,
  deps: TeamMembershipDeps,
): Promise<PlacementTeams> {
  const teams = placementTeamNames(fleet);
  const out = new Map<string, Set<string>>();
  const failures: string[] = [];
  for (const team of teams) {
    try {
      out.set(team, await readTeam(team, deps));
    } catch (e) {
      failures.push((e as Error).message);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
  return out;
}

/** Where the engine finds the App: the host specs' stored values (opened lazily, only when a team rule needs them). */
export interface PlacementTeamSource {
  deps?: Pick<HostEngineDeps, "env" | "fetch" | "infra" | "root"> | undefined;
  baseDir: string;
  label: string;
  resolvers?: HostRefResolvers | undefined;
  /** A token source of the caller's own (tests); absent, the one built from the first host's stored App. */
  orgToken?: OrgTokenSource | undefined;
}

/**
 * The teams of a fleet read for a run, or `undefined` when no rule names one
 * (nothing is read, no host is touched). The App's id and key are the stored
 * values of the first host in `hosts` (`gateway.appFrom` or the defaults),
 * read from its secrets provider and never from a host's machine.
 */
export async function placementTeamsFor(
  fleet: Fleet,
  source: PlacementTeamSource,
): Promise<PlacementTeams | undefined> {
  if (placementTeamNames(fleet).length === 0) return undefined;
  const deps = source.deps;
  if (!deps)
    throw new Error(
      "a `place` rule names a team, but this verb was given no GitHub access to read its members with",
    );
  let orgToken = source.orgToken;
  if (!orgToken) {
    const first = fleetHostNames(fleet)[0];
    if (first === undefined)
      throw new Error(
        "a `place` rule names a team, but the fleet names no host to read the GitHub App from",
      );
    try {
      const { spec } = await resolveFleetHost(fleetView(fleet, first), {
        baseDir: source.baseDir,
        label: source.label,
        ...(source.resolvers ? { resolvers: source.resolvers } : {}),
      });
      const names = orgAppSecretNames(spec);
      const provider = secretsProvider(spec, deps, await openState(spec, deps));
      const secrets = await provider.resolve([names.appId, names.privateKey]);
      orgToken = orgTokenSource(spec, secrets, deps.fetch);
    } catch (e) {
      throw new Error(
        `a \`place\` rule names a team, and its members are read with the GitHub App stored with host \`${first}\`: ${(e as Error).message}`,
      );
    }
  }
  return resolvePlacementTeams(fleet, {
    fetch: deps.fetch,
    orgToken,
  });
}
