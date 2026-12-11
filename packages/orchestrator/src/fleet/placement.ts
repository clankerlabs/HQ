// Which host holds a person's pod. A fleet names ONE
// `host`, or several `hosts` with `place` rules. Placement is stated, never
// chosen by load: the first rule that names a login wins, a rule with
// `team` names a GitHub team, a rule with neither is the default and is last. A fleet read for ONE host is a "view":
// the same fleet with that host as its `host`, so every verb below the choice
// is the one-host code it always was.

import type { Fleet } from "../schema/fleet.js";
import { teamKey, type PlacementTeams } from "./team-membership.js";

/** True for a fleet that names `hosts` (and so `place`). */
export function isMultiHost(fleet: Fleet): boolean {
  return fleet.hosts !== undefined;
}

/** The names of a multi-host fleet's hosts, in file order; none for a one-host fleet. */
export function fleetHostNames(fleet: Fleet): string[] {
  return fleet.hosts ? Object.keys(fleet.hosts) : [];
}

/**
 * The host a login is placed on. A login no rule names, in a fleet with no default
 * rule, is refused, naming what is missing (before any network call). A rule that
 * names a `team` is decided from `teams`, the membership read once before any host
 * was opened (`resolvePlacementTeams`); a team rule reached without it is refused.
 */
export function placementFor(
  fleet: Fleet,
  login: string,
  teams?: PlacementTeams,
): string {
  const who = login.toLowerCase();
  for (const r of fleet.place ?? []) {
    if (r.users !== undefined) {
      if (r.users.some((u) => u.toLowerCase() === who)) return r.host;
    } else if (r.team !== undefined) {
      const members = teams?.get(teamKey(r.team));
      if (members === undefined)
        throw new Error(
          `a \`place\` rule names team \`${r.team}\`, but its members were not read before placing ${login}: the GitHub App needs the organisation permission "Members: read" and must be installed on ${r.team.split("/")[0]}`,
        );
      if (members.has(who)) return r.host;
    } else return r.host;
  }
  throw new Error(
    `no \`place\` rule names ${login}: add them to a rule's \`users\`, put them in a team a rule names, or end \`place\` with a default rule (one with neither \`users\` nor \`team\`)`,
  );
}

/** The fleet as one host sees it: `host` is that host's entry, `hosts` and `place` are gone. */
export function fleetView(fleet: Fleet, hostName: string): Fleet {
  if (!fleet.hosts) return fleet;
  const entry = fleet.hosts[hostName];
  if (entry === undefined)
    throw new Error(
      `the fleet has no host \`${hostName}\` (hosts: ${fleetHostNames(fleet).join(", ")})`,
    );
  const { hosts: _hosts, place: _place, ...rest } = fleet;
  return { ...rest, host: entry };
}

/** The view for the host a login is placed on. */
export function fleetViewFor(
  fleet: Fleet,
  login: string,
  teams?: PlacementTeams,
): Fleet {
  return fleet.hosts
    ? fleetView(fleet, placementFor(fleet, login, teams))
    : fleet;
}

/** A multi-host fleet read with an explicit host (`--host`): no `hosts`, no `place`, and no `host` either; the caller's host wins. */
export function fleetOneHost(fleet: Fleet): Fleet {
  const { hosts: _hosts, place: _place, ...rest } = fleet;
  return rest;
}
