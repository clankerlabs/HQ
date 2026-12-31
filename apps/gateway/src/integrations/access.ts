// Who may use an app of an integration, and the groups one can be kept to.
//
//   Access  {who: "everyone" | "groups" | "creator", groups, revision}
//   Group   {id, name, people, revision}
import { clean } from "../shared/fields.ts";
import { fail, json, noContent } from "../shared/http.ts";
import { at, type JsonObject, list, string } from "../shared/json.ts";
import { toolsAdminEmail } from "../tools/admin.ts";
import { toolsSettings } from "../tools/settings.ts";
import {
  type Asked,
  appPath,
  ask,
  audit,
  CHANGE,
  type Connected,
  idOf,
  NAME_MAX,
  need,
  objectsOf,
  type Organization,
  READ,
} from "./call.ts";

const MAX_PEOPLE = 1000;

type Audience = "everyone" | "groups" | "creator";
/** The integration's word for each audience, and back. */
const KIND_OF: Readonly<Record<Audience, string>> = {
  everyone: "everyone",
  groups: "groups",
  creator: "private",
};
const AUDIENCE_OF = new Map<unknown, Audience>([
  ["everyone", "everyone"],
  ["groups", "groups"],
  ["private", "creator"],
]);
const isAudience = (value: unknown): value is Audience =>
  typeof value === "string" && Object.hasOwn(KIND_OF, value);
const idsIn = (value: unknown): string[] =>
  list(value).flatMap((v) => idOf(v) ?? []);

export interface Access {
  readonly who: Audience;
  readonly groups: readonly string[];
  readonly revision: string;
}
interface Group {
  readonly id: string;
  readonly name: string;
  readonly people: readonly string[];
  readonly revision: string;
}

export function accessOf(from: Connected, body: JsonObject): Access {
  const who = need(from, AUDIENCE_OF.get(at(body, "audience", "kind")));
  return {
    who,
    groups: who === "groups" ? idsIn(at(body, "audience", "groups")) : [],
    revision: need(from, idOf(body.revision)),
  };
}

/** An app is added for the team: until a manager says otherwise, everyone may use it, each with their own account. */
export async function shareWithEveryone(
  to: Connected,
  organization: Organization,
  app: string,
): Promise<void> {
  const path = `${appPath(organization, app)}/access`;
  const { revision } = accessOf(to, await ask(to, "GET", path, READ));
  await ask(to, "PATCH", path, CHANGE, {
    audience: { kind: "everyone" },
    revision,
  });
}

/** Changes who may use an app; the answer is a refusal, or null when it was done. */
export async function setAccess(
  asked: Asked,
  app: string,
): Promise<Response | null> {
  const { who, revision } = asked.body;
  if (!isAudience(who) || !idOf(revision))
    return fail(
      400,
      "invalid_input",
      "`who` is everyone, groups or creator, and `revision` the one it was read with",
    );
  const groups = idsIn(asked.body.groups);
  if (who === "groups" && !groups.length)
    return fail(400, "invalid_input", "name at least one group");
  await ask(
    asked,
    "PATCH",
    `${appPath(asked.organization, app)}/access`,
    CHANGE,
    {
      audience: { kind: KIND_OF[who], ...(who === "groups" ? { groups } : {}) },
      revision,
    },
  );
  audit(asked.server.name, asked.person.login, "access_changed", { app });
  return null;
}

const groupOf = (from: Connected, group: JsonObject): Group => ({
  id: need(from, idOf(group.id)),
  name: clean(group.name, NAME_MAX),
  people: idsIn(group.memberIds),
  revision: need(from, idOf(group.revision)),
});

/** The groups, and the people who can be in one. The tools server's own first administrator (src/tools/admin.ts) is nobody. */
export async function groupsOf(
  asked: Asked,
): Promise<{ groups: Group[]; people: { id: string; name: string }[] }> {
  const body = await ask(
    asked,
    "GET",
    `${asked.organization.path}/groups`,
    READ,
  );
  const tools = toolsSettings(asked.env);
  const nobody =
    tools && new URL(asked.server.api).origin === tools.origin
      ? toolsAdminEmail(tools.publicOrigin)
      : null;
  const people = objectsOf(asked, body.members).filter(
    (m) => m.email !== nobody,
  );
  return {
    groups: objectsOf(asked, body.groups).map((g) => groupOf(asked, g)),
    people: people.map((m) => ({
      id: need(asked, idOf(m.id)),
      name: clean(m.name, NAME_MAX) || clean(m.email, NAME_MAX),
    })),
  };
}

/** A new group, or a change of the one `id` names. */
export async function saveGroup(asked: Asked, id?: string): Promise<Response> {
  const { body, organization, person, server } = asked;
  const name = clean(body.name, NAME_MAX);
  const memberIds = idsIn(body.people);
  if (
    !name ||
    !Array.isArray(body.people) ||
    body.people.length > MAX_PEOPLE ||
    memberIds.length !== body.people.length
  )
    return fail(400, "invalid_input", "`name`, and `people`, who is in it");
  const given = { name, description: "", memberIds };
  const saved = id
    ? await ask(
        asked,
        "PATCH",
        `${organization.path}/groups/${encodeURIComponent(id)}`,
        CHANGE,
        { ...given, revision: string(body.revision) },
      )
    : await ask(asked, "POST", `${organization.path}/groups`, CHANGE, given);
  audit(server.name, person.login, id ? "group_changed" : "group_made");
  return json(groupOf(asked, saved), id ? 200 : 201);
}

export async function removeGroup(asked: Asked, id: string): Promise<Response> {
  const path = `${asked.organization.path}/groups/${encodeURIComponent(id)}`;
  const { revision } = groupOf(asked, await ask(asked, "GET", path, READ));
  await ask(asked, "DELETE", path, CHANGE, { revision });
  audit(asked.server.name, asked.person.login, "group_removed");
  return noContent();
}
