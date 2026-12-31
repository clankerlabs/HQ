// src/connectors/connectors.ts -- the list of connectors in Settings, as what each line of it says and offers (src/app/
// connectors-view.tsx). Every state a connector can be in is one of these. Plain TypeScript (connectors.test.ts).
//
//   connect    it needs an account the person may connect: Connect
//   ask        it needs one only a manager can: who that is
//   connected  the accounts it uses
//   ready      it needs no account

import type {
  AccountNeed,
  AgentsApps,
  CatalogEntry,
  Integration,
  IntegrationApp,
} from "../api/answers.ts";

export type Line =
  | { is: "connect"; need: AccountNeed }
  | { is: "ask" }
  | { is: "connected"; as: string }
  | { is: "ready" };

export function lineOf(app: IntegrationApp, canManage: boolean): Line {
  const need = app.needs.find((n) => !n.connected);
  if (need)
    return need.shared && !canManage ? { is: "ask" } : { is: "connect", need };
  return app.needs.length
    ? { is: "connected", as: app.accounts.map((a) => a.label).join(", ") }
    : { is: "ready" };
}

const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** The team's connector that goes by `name`, when it has one. */
export const oneOf = (
  apps: readonly IntegrationApp[],
  name: string,
): IntegrationApp | null => apps.find((a) => same(a.name, name)) ?? null;

/** The ones most teams start with that this team has not added yet. */
export const startersOf = (
  names: readonly string[],
  apps: readonly IntegrationApp[],
): string[] => names.filter((n) => !apps.some((a) => same(a.name, n)));

/** What a connector is good for: lines to ask, and an automation of the catalog that is ready to be added (`entry`, its name there). */
export interface Ideas {
  ask: readonly string[];
  add?: { entry: string; says: string };
}
/** One line of an empty conversation: asked as it reads, or `add`ing the automation of that name. */
export interface Suggestion {
  says: string;
  add?: string;
}

const SUGGESTIONS = 4;

/**
 * What to suggest where a conversation begins: a line of each connector that is connected and that the person's agents may
 * use, the one added last first, then a second of each, and general lines for the room that is left.
 */
export function suggestionsOf({
  general,
  ideas,
  at,
  held,
}: {
  general: readonly string[];
  ideas: Readonly<Record<string, Ideas>>;
  at: Integration | null;
  held: Pick<AgentsApps, "limited" | "apps"> | null;
}): Suggestion[] {
  const usable = (a: IntegrationApp) =>
    a.needs.every((n) => n.connected) &&
    (!held?.limited || held.apps.some((h) => h.id === a.id && h.on));
  const each = (at?.apps ?? [])
    .filter(usable)
    .reverse()
    .map((a): Suggestion[] => {
      const of = ideas[a.name.trim().toLowerCase()];
      if (!of) return [];
      const add =
        at?.manages && at.canManage && of.add && !oneOf(at.apps, of.add.entry)
          ? [{ says: of.add.says, add: of.add.entry }]
          : [];
      return [...of.ask.map((says) => ({ says })), ...add];
    });
  const turns = Math.max(0, ...each.map((l) => l.length));
  const theirs = Array.from({ length: turns }, (_, i) =>
    each.flatMap((l) => l[i] ?? []),
  ).flat();
  return [...theirs, ...general.map((says) => ({ says }))].slice(
    0,
    SUGGESTIONS,
  );
}

/** The one entry of the catalog that is `name`, or null when there is none or it is not clear which: then the person chooses. */
export function entryOf(
  entries: readonly CatalogEntry[],
  name: string,
): CatalogEntry | null {
  const named = entries.filter((e) => same(e.name, name));
  const signIn = named.filter((e) => e.way === "sign-in" || e.way === "either");
  const found = signIn.length ? signIn : named;
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** What a person's agents may use of the connectors: every one, some, or none. */
export type Allowed = "all" | "some" | "none";
export const allowedOf = (held: {
  limited: boolean;
  apps: readonly { on: boolean }[];
}): Allowed =>
  !held.limited ? "all" : held.apps.some((a) => a.on) ? "some" : "none";
