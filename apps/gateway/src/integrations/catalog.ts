// What can be added to an integration, and adding it.
//
//   Entry  {id, name, description, way?, url?}: `way` is how its account is connected; one with a `url` is added as the
//          server at that address
import { isObject } from "@clankerlabs/common/core/values";
import { clean } from "../shared/fields.ts";
import { fail, json, noContent } from "../shared/http.ts";
import { at } from "../shared/json.ts";
import { shareWithEveryone } from "./access.ts";
import { appOf, isItself } from "./apps.ts";
import {
  type Asked,
  appPath,
  ask,
  askList,
  audit,
  call,
  CHANGE,
  idOf,
  NAME_MAX,
  need,
  READ,
  refusalOf,
} from "./call.ts";
import { addReleaseChecks, releaseChecksEntry } from "./release-checks.ts";

const MAX_ENTRIES = 50;
const MAX_URL_LENGTH = 2048;

/**
 * Services whose catalog app asks for a token while the service itself runs a server people sign in to: added by that
 * address, nobody is asked for a token. Each was read to publish an OAuth sign-in that any client may register with. Keyed
 * by the app's id in the catalog, which is offered beside it.
 */
export const SIGN_IN_SERVERS: ReadonlyMap<string, string> = new Map([
  ["apollo", "https://mcp.apollo.io/mcp"],
  ["customerio", "https://mcp.customer.io/mcp"],
  ["fireflies", "https://api.fireflies.ai/mcp"],
  ["grafana", "https://mcp.grafana.com/mcp"],
  ["incidentio", "https://mcp.incident.io/mcp"],
  ["resend", "https://mcp.resend.com/mcp"],
  ["shortcut", "https://mcp.shortcut.com/mcp"],
  ["stripe", "https://mcp.stripe.com"],
  ["tavily", "https://mcp.tavily.com/mcp"],
  ["vercel", "https://mcp.vercel.com"],
]);

export type Way = "sign-in" | "token" | "either" | "none";
/** How an account of a catalog entry is connected; null when it does not say. */
export function wayOf(auth: unknown): Way | null {
  if (!Array.isArray(auth)) return null;
  const has = (kind: string): boolean =>
    auth.some((a) => at(a, "kind") === kind);
  if (has("oauth2")) return has("secrets") ? "either" : "sign-in";
  return has("secrets") ? "token" : "none";
}

export async function catalog(asked: Asked): Promise<Response> {
  const search = (asked.url.searchParams.get("search") ?? "").slice(0, 100);
  const entries = await askList(
    asked,
    `${asked.organization.path}/catalog?${new URLSearchParams({ search, limit: String(MAX_ENTRIES) })}`,
    READ,
  );
  const own =
    asked.manages && asked.organization.canManage
      ? releaseChecksEntry(asked.env)
      : null;
  const wanted = own?.name.toLowerCase().includes(search.trim().toLowerCase());
  return json({
    entries: [
      ...(wanted ? [own] : []),
      ...entries.flatMap((entry) => {
        const id = idOf(entry.id);
        if (!id || isItself(asked, id)) return [];
        const way = wayOf(entry.auth);
        const shown = {
          id,
          name: clean(entry.name, NAME_MAX) || id,
          description: clean(entry.description, 300),
          ...(way ? { way } : {}),
        };
        const server =
          asked.manages && way === "token"
            ? SIGN_IN_SERVERS.get(id)
            : undefined;
        return server
          ? [{ ...shown, id: server, way: "sign-in", url: server }, shown]
          : [shown];
      }),
    ],
  });
}

/** Adds one from the catalog. `workspace`: whose board gets the tasks of the release checks, the one entry of this server's own. */
export async function addApp(asked: Asked): Promise<Response> {
  const { body, env, manages, organization, person, server } = asked;
  const name = clean(body.name, NAME_MAX);
  const entry = idOf(body.entry);
  if (!entry || !name)
    return fail(
      400,
      "bad_entry",
      "`entry` and `name` are an app of the catalog",
    );
  // This server's own entry is made from its files, and is read again once it has its key.
  const own = manages && entry === releaseChecksEntry(env)?.id;
  const app = own
    ? await ask(
        asked,
        "GET",
        appPath(organization, await addReleaseChecks(asked, body.workspace)),
        READ,
      )
    : await ask(asked, "POST", `${organization.path}/apps/install`, CHANGE, {
        entry,
        name,
      });
  if (manages)
    await shareWithEveryone(asked, organization, need(asked, idOf(app.id)));
  audit(server.name, person.login, "app_added");
  return json(need(asked, appOf(app)), 201);
}

/** Adds the MCP server at `url` as an app everyone may use, when people sign in to it or it asks for nothing. */
export async function addServer(asked: Asked): Promise<Response> {
  const { organization, person, server } = asked;
  const name = clean(asked.body.name, NAME_MAX);
  const { url } = asked.body;
  if (
    !name ||
    typeof url !== "string" ||
    url.length > MAX_URL_LENGTH ||
    URL.parse(url)?.protocol !== "https:"
  )
    return fail(400, "bad_server", "`name`, and `url`, an https address");
  const answer = await call(asked, "POST", `${organization.path}/apps/import`, {
    source: { kind: "mcp", name, url },
  });
  if (
    answer.status === 422 &&
    at(answer.body, "_tag") === "CatalogImportFailed"
  ) {
    return at(answer.body, "detection", "_tag") === "CredentialsRequired"
      ? fail(
          400,
          "needs_token",
          "that server takes a token and offers no sign-in",
        )
      : fail(
          400,
          "unusable_server",
          "no server that people sign in to answered at that address",
        );
  }
  if (!answer.ok) throw refusalOf(asked, answer, CHANGE);
  const app = need(asked, isObject(answer.body) ? answer.body : null);
  await shareWithEveryone(asked, organization, need(asked, idOf(app.id)));
  audit(server.name, person.login, "server_added");
  return json(need(asked, appOf(app)), 201);
}

/** Removes an app, with the accounts only it used. */
export async function removeApp(asked: Asked, app: string): Promise<Response> {
  await ask(asked, "DELETE", appPath(asked.organization, app), CHANGE);
  audit(asked.server.name, asked.person.login, "app_removed");
  return noContent();
}
