// The apps of an integration, as the web app reads them:
//
//   App  {id, name, accounts: [{id, label}], needs: [{requirement, name, shared, connected}], starts?}
//
// `shared` is an account everyone there uses, otherwise it is the person's own. `starts` when the app is there to work by
// itself, so connecting it turns its schedules on.
import { isObject } from "@clankerlabs/common/core/values";
import { clean } from "../shared/fields.ts";
import { at, type JsonObject } from "../shared/json.ts";
import {
  type Asked,
  ask,
  idOf,
  type Connected,
  IntegrationError,
  NAME_MAX,
  objectsOf,
  type Organization,
  READ,
} from "./call.ts";

/** The most apps asked for their workflows or runs, and how many at a time. */
const MAX_APPS_ASKED = 100;
const APPS_AT_ONCE = 8;
/** The refusals that are about the person's connection, whatever was asked with it. */
const CONNECTION_REFUSALS: readonly string[] = [
  "not_connected",
  "access_required",
  "scope_missing",
];

interface AccountNeed {
  readonly requirement: string;
  readonly name: string;
  readonly shared: boolean;
  readonly connected: boolean;
}
export interface App {
  readonly id: string;
  readonly name: string;
  readonly accounts: readonly { readonly id: string; readonly label: string }[];
  readonly needs: readonly AccountNeed[];
  readonly starts?: true;
}
/** An account linked to an app. */
interface AccountLink {
  readonly app: string;
  readonly account: string;
  readonly label: string;
  readonly provider: unknown;
  /** Null for a person's own account: its link names only the account. */
  readonly requirement: string | null;
}

/** The account of the release checks that is this server's own key (src/release-check/index.ts): filled in here, nobody's to connect. */
export const OWN_KEY = "hq";
const isOwnKey = (requirement: string, definition: unknown): boolean =>
  requirement === OWN_KEY &&
  at(definition, "scope") === "app" &&
  at(definition, "definition", "name") === "HQ";
const accountsOf = (app: JsonObject): JsonObject => {
  const accounts = at(app, "requirements", "accounts");
  return isObject(accounts) ? accounts : {};
};
const isReleaseChecks = (app: JsonObject): boolean =>
  isOwnKey(OWN_KEY, accountsOf(app)[OWN_KEY]);

/** What an app asks for, with whether each is met. */
function needsOf(
  app: JsonObject,
  links: readonly AccountLink[],
): AccountNeed[] {
  return Object.entries(accountsOf(app)).flatMap(
    ([requirement, definition]) => {
      if (
        !idOf(requirement) ||
        !isObject(definition) ||
        isOwnKey(requirement, definition)
      )
        return [];
      const shared = definition.scope === "app";
      // A shared account's link names its requirement; a person's own names only the account, so its provider says which.
      const connected = links.some((l) =>
        l.requirement === null
          ? !shared && l.provider === definition.provider
          : l.requirement === requirement,
      );
      return [
        {
          requirement,
          name:
            clean(at(definition, "definition", "name"), NAME_MAX) ||
            requirement,
          shared,
          connected,
        },
      ];
    },
  );
}

/** One app as the web app reads it; null for one that carries no id. */
export function appOf(
  app: JsonObject,
  links: readonly AccountLink[] = [],
): App | null {
  const id = idOf(app.id);
  if (!id) return null;
  const accounts = accountsOf(app);
  const mine = links.filter(
    (l) =>
      l.app === id &&
      !(
        l.requirement !== null &&
        isOwnKey(l.requirement, accounts[l.requirement])
      ),
  );
  return {
    id,
    name: clean(app.name, NAME_MAX) || id,
    accounts: mine.map((l) => ({ id: l.account, label: l.label })),
    needs: needsOf(app, mine),
    ...(isReleaseChecks(app) ? { starts: true } : {}),
  };
}

/** Every account linked to an app: the shared ones (`appLinks`), and the person's own (`links`). */
function linksOf(from: Connected, inventory: JsonObject): AccountLink[] {
  const accounts = new Map(
    objectsOf(from, inventory.accounts).map((a) => [a.id, a]),
  );
  const linkOf = (
    link: JsonObject,
    requirement: string | null,
  ): AccountLink[] => {
    const app = idOf(link.app);
    const account = idOf(link.account);
    if (!app || !account) return [];
    const known = accounts.get(account);
    return [
      {
        app,
        account,
        label: clean(link.label ?? known?.label, NAME_MAX) || account,
        provider: link.provider ?? known?.provider ?? null,
        requirement,
      },
    ];
  };
  return [
    ...objectsOf(from, inventory.appLinks).flatMap((l) =>
      linkOf(l, String(l.requirement)),
    ),
    ...objectsOf(from, inventory.links).flatMap((l) => linkOf(l, null)),
  ];
}

/** Is `reference` the integration's own API? What it makes from that is for administering it, which is done here. */
export const isItself = ({ server }: Connected, reference: unknown): boolean =>
  typeof reference === "string" &&
  URL.parse(reference)?.origin === new URL(server.api).origin;

export async function appsOf(
  from: Connected,
  organization: Organization,
): Promise<App[]> {
  const inventory = await ask(
    from,
    "GET",
    `${organization.path}/inventory`,
    READ,
  );
  const links = linksOf(from, inventory);
  // An app with no active version has nothing to connect or to run yet.
  return objectsOf(from, inventory.apps).flatMap((a) =>
    a.activeVersion === null || isItself(from, at(a, "copiedFrom", "reference"))
      ? []
      : (appOf(a, links) ?? []),
  );
}

/** What one app is asked, for every app, a few at a time: the answers, and the names of the apps that gave none. */
export async function fromEachApp<T>(
  asked: Asked,
  read: (app: App) => Promise<readonly T[]>,
): Promise<{ found: T[]; unread: string[] }> {
  const apps = await appsOf(asked, asked.organization);
  const queue = apps.slice(0, MAX_APPS_ASKED);
  const unread = apps.slice(MAX_APPS_ASKED).map((a) => a.name);
  const found: T[] = [];
  const work = async (): Promise<void> => {
    for (let app = queue.shift(); app; app = queue.shift()) {
      try {
        found.push(...(await read(app)));
      } catch (e) {
        // One app that refuses or fails is named; a refusal of the connection itself is everyone's.
        if (
          !(e instanceof IntegrationError) ||
          CONNECTION_REFUSALS.includes(e.code)
        )
          throw e;
        unread.push(app.name);
      }
    }
  };
  await Promise.all(Array.from({ length: APPS_AT_ONCE }, work));
  return { found, unread };
}

/** By app, then by its own name. */
export const byAppAndName = (
  a: { appName: string; name: string },
  b: { appName: string; name: string },
): number => a.appName.localeCompare(b.appName) || a.name.localeCompare(b.name);
