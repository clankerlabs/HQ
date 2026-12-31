// The apps a person's agents have at the tools server, and what else signed in there by itself.
//
// HOLDING AGENTS TO SOME APPS. The server keeps such a list under a name (AGENTS_LIST) and checks every call against it, so
// a change to a list holds from the next call. An app is in it with the person's own accounts, as it names them.
import { isObject } from "@clankerlabs/common/core/values";
import { clean } from "../shared/fields.ts";
import { fail, json, noContent } from "../shared/http.ts";
import { at, type JsonObject, list, string } from "../shared/json.ts";
import {
  AGENTS_LIST,
  agentsList,
  isId,
  type Session,
  took,
  ToolsFailure,
} from "./session.ts";
import type { ToolsSettings } from "./settings.ts";

const LIST_NAME = "Agents";
const MAX_APPS = 200;

/** What an agent runs an app as: the app's own accounts, or one of the person's. */
type RunsAs =
  | { readonly kind: "app" }
  | { readonly kind: "account"; readonly id: string };
interface App {
  readonly id: string;
  readonly name: string;
  /** Null when the app still needs an account of the person's. */
  readonly runsAs: readonly RunsAs[] | null;
}

/** The person's apps. The one the server makes from its own API is for administering it, and is not among them. */
async function appsOf(
  session: Session,
  settings: ToolsSettings,
): Promise<App[]> {
  const inventory = took(
    await session.call(`${session.organization}/inventory`),
    "list the apps",
  );
  const apps = at(inventory, "apps");
  if (!Array.isArray(apps))
    throw new ToolsFailure("did not list the person's apps");
  const links = list(at(inventory, "links"));
  const provider = new Map(
    list(at(inventory, "accounts")).map((a) => [
      at(a, "id"),
      at(a, "provider"),
    ]),
  );
  return apps.filter(isObject).flatMap((agent): App[] => {
    if (
      agent.activeVersion === null ||
      at(agent, "copiedFrom", "reference") === `${settings.origin}/openapi.json`
    )
      return [];
    const id = string(agent.id);
    const needed = Object.values(
      at(agent, "requirements", "accounts") ?? {},
    ).filter((d: unknown) => at(d, "scope") === "user");
    const mine = links
      .filter((l) => at(l, "app") === id)
      .map((l) => string(at(l, "account")));
    const met = needed.every((d: unknown) =>
      mine.some((account) => provider.get(account) === at(d, "provider")),
    );
    const runsAs: RunsAs[] | null = !needed.length
      ? [{ kind: "app" }]
      : met
        ? mine.map((account) => ({ kind: "account", id: account }))
        : null;
    return [{ id, name: clean(agent.name, 80) || id, runsAs }];
  });
}

/** The person's agents: the apps they have, and who else signed in. */
export async function agentsPage(
  session: Session,
  settings: ToolsSettings,
): Promise<Response> {
  const [held, apps, signedIn] = await Promise.all([
    agentsList(session),
    appsOf(session, settings),
    session.call(`${session.organization}/mcp-agents`),
  ]);
  const policy = new Map(
    list(at(held, "policy", "apps")).map((a) => [
      at(a, "app"),
      list(at(a, "runsAs")),
    ]),
  );
  // An app whose account changed since is not on: the server would refuse the agents there, and says so nowhere else.
  const has = ({ id, runsAs }: App) =>
    runsAs?.every((want) =>
      policy
        .get(id)
        ?.some(
          (r) =>
            at(r, "kind") === want.kind &&
            at(r, "id") === ("id" in want ? want.id : undefined),
        ),
    ) ?? false;
  const { host } = new URL(settings.publicOrigin);
  return json({
    limited: held !== null,
    apps: apps.map((a) => ({
      id: a.id,
      name: a.name,
      on: held ? has(a) : true,
      ready: a.runsAs !== null,
    })),
    // This gateway's own two sign-ins are named after it (their client documents, src/connect/oauth.ts) and are ended in
    // Settings.
    others: list(took(signedIn, "list who signed in"))
      .filter(
        (x) =>
          isId(at(x, "id")) && !String(at(x, "name")).endsWith(` on ${host}`),
      )
      .map((x) => ({ id: at(x, "id"), name: clean(at(x, "name"), 80) })),
  });
}

/** Holds the agents to the apps `apps` names, or to none: they then have every app, those added later too. */
export async function setAgents(
  session: Session,
  settings: ToolsSettings,
  { apps: wanted }: JsonObject,
): Promise<Response> {
  const held = await agentsList(session);
  const listAt = `${session.organization}/mcp-connections`;
  if (wanted === null) {
    if (held)
      took(
        await session.call(`${listAt}/${encodeURIComponent(held.id)}/revoke`, {
          body: {},
        }),
        "end the list",
      );
    return noContent();
  }
  if (
    !Array.isArray(wanted) ||
    wanted.length > MAX_APPS ||
    new Set(wanted).size !== wanted.length ||
    !wanted.every(isId)
  )
    return fail(
      400,
      "invalid_input",
      "`apps` is the ids the agents are held to, or null for every app",
    );
  const known = await appsOf(session, settings);
  const chosen = wanted.flatMap((id) =>
    known.filter((a) => a.id === id && a.runsAs),
  );
  if (chosen.length !== wanted.length)
    return fail(
      400,
      "invalid_input",
      "one of those apps is not yours yet, or still needs an account",
    );
  const policy = {
    name: LIST_NAME,
    apps: chosen.map((a) => ({
      app: a.id,
      runsAs: a.runsAs,
      tools: { kind: "all" },
    })),
  };
  if (held)
    took(
      await session.call(`${listAt}/${encodeURIComponent(held.id)}`, {
        method: "PUT",
        body: policy,
      }),
      "change the list",
    );
  else
    took(
      await session.call(listAt, {
        body: { id: AGENTS_LIST + crypto.randomUUID(), ...policy },
      }),
      "make the list",
    );
  return noContent();
}

/** Ends the sign-in of something else that signed in there. */
export async function endAgent(
  session: Session,
  id: string,
): Promise<Response> {
  took(
    await session.call(`${session.organization}/mcp-agents/${id}/revoke`, {
      body: {},
    }),
    "end that sign-in",
  );
  return noContent();
}
