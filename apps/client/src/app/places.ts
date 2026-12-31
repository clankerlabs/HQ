// src/app/places.ts -- where everything is: the three places of the app, and the ONE table of its addresses.
// The bar, the title and the back arrow all read it, so a screen cannot be in two
// places or in none. Plain TypeScript (places.test.ts); docs/app.md is the same map for people.
//
//   home  what you asked for and what waits on you, as one list, and each conversation with its review
//   team  the people and what their agents do, the channels, the tasks
//   you   your connectors, automations, agent, notifications, appearance and spaces

import { parseBoardPath } from "../team/workspace.ts";

export type Place = "home" | "team" | "you";

export interface Where {
  /** The place that is lit. Null for the sign-in page and an address that is not one. */
  place: Place | null;
  /** Is it the front of a place: the phone's bar shows, and nothing is behind it. */
  root: boolean;
}

const at = (place: Place | null, root = false): Where => ({ place, root });

export const YOU = "/you";
/** The pages behind a line of You. */
export const youPath = (page: "connectors" | "automations" | "agent"): string =>
  `${YOU}/${page}`;
/** One person of the team, and what their agents did. */
export const personPath = (login: string): string =>
  `/team/${encodeURIComponent(login)}`;

export function whereIs(path: string): Where {
  if (path === "/") return at("home", true);
  if (path === "/team") return at("team", true);
  if (path === YOU) return at("you", true);
  if (path.startsWith("/team/")) return at("team");
  if (path.startsWith(`${YOU}/`)) return at("you");
  if (path === "/search" || path.startsWith("/reviews/")) return at("home");
  // Where a link from outside lands: what an agent asks, and an account being connected.
  if (path.startsWith("/approve/")) return at("home");
  if (path.startsWith("/account/") || path.startsWith("/manage/"))
    return at("you");
  const b = parseBoardPath(path);
  if (!b) return at(null);
  // An agent's own channel is its conversations; every other channel is the team's.
  if (b.channel) return at(b.channel.startsWith("agents/") ? "home" : "team");
  if (b.page === null) return at("home", true);
  if (b.page === "team") return at("team", true);
  if (b.page === "access") return at("team");
  return b.page === "search" ? at("home") : at(null);
}

/** The pages that manage an integration's apps, all behind its line in Connectors. */
export const managePath = (integration: string, rest: string): string =>
  `/manage/${encodeURIComponent(integration)}/${rest}`;
