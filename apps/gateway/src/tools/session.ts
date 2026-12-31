// A session at the tools server this host runs (src/tools/settings.ts), as the person who asks and for one errand: what
// its own pages would be opened for, done from the app instead. Those who use it: connecting the app or the person's
// agents to it (`consentHere`, src/connect/routes.ts), and src/tools/{approvals,agents,webhooks}.ts.
//
// AS THE PERSON, AND ONLY AS THEM. The server takes an approval, a consent and the end of a sign-in from a browser's
// session alone, never from a token, so that an agent cannot approve itself. So the gateway opens a session there for the
// person who asks, by the same sign-in their browser would go through (`signInCode`, which takes a person's own token and
// refuses an agent's), makes the one call and lets the session go. Nothing of it is kept, and no request here names whom
// it is for: it is the caller.
import { isObject, messageOf } from "@clankerlabs/common/core/values";
import type { Principal } from "../auth/principal.ts";
import type { Env } from "../shared/env.ts";
import { hex, randomBytes } from "../shared/encoding.ts";
import { at, type JsonObject, list, string } from "../shared/json.ts";
import { type ToolsAnswer, type ToolsCall, toolsCall } from "./admin.ts";
import { type ToolsSettings, toolsSettings } from "./settings.ts";
import { signInCode } from "./sign-in.ts";

/** An id of that server's, as one segment of an address. */
export const ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,256}$/;
export const isId = (value: unknown): value is string =>
  typeof value === "string" && ID_RE.test(value);

/** The tools server did not do its part: what is said about it is ours, never its own text. */
export class ToolsFailure extends Error {}

/** A call as the person, in a session of theirs there. */
export interface Session {
  readonly login: string;
  /** `/api/organizations/<the team's>`: what most of its addresses begin with. */
  readonly organization: string;
  readonly organizationId: string;
  call(path: string, more?: ToolsCall): Promise<ToolsAnswer>;
  end(): Promise<void>;
}

/** What a call answered, when it answered; anything else is that server's failure to do `what`. */
export function took(answer: ToolsAnswer, what: string): unknown {
  if (!answer.ok) throw new ToolsFailure(`did not ${what} (${answer.status})`);
  return answer.data;
}

// The server counts sign-ins by address, and all of these come from this gateway's. Each is given an address of its own
// from the private range, so that one person's never use up another's (the gateway is a proxy it trusts, and nobody is
// here who did not already sign in to it).
function sessionAddress(): string {
  const random = hex(randomBytes(7));
  return `fd${random.slice(0, 2)}:${random.slice(2, 6)}:${random.slice(6, 10)}:${random.slice(10, 14)}::1`;
}

/** Opens a session of the person's there. Throws a ToolsFailure when there is none to be had. */
async function enter(
  env: Env,
  settings: ToolsSettings,
  principal: Principal,
): Promise<Session> {
  const from = { "x-forwarded-for": sessionAddress() };
  const ask = async (path: string, more: ToolsCall = {}) => {
    try {
      return await toolsCall(
        (url, init) => settings.server.fetch(url, init),
        settings.origin,
        settings.origin,
        path,
        { ...more, headers: { ...from, ...more.headers } },
      );
    } catch (e) {
      throw new ToolsFailure(
        `could not be reached: ${messageOf(e).slice(0, 100)}`,
      );
    }
  };
  const begun = await ask("/api/auth/sign-in/social", {
    body: { provider: "sso", callbackURL: "/", disableRedirect: true },
  });
  const asked = begun.ok ? URL.parse(string(at(begun.data, "url"))) : null;
  if (!asked)
    throw new ToolsFailure(`did not begin the sign-in (${begun.status})`);
  const back = new URL(
    await signInCode(env, settings, principal, (name) =>
      asked.searchParams.get(name),
    ),
  );
  const { cookie, status } = await ask(back.pathname + back.search, {
    cookie: begun.cookie,
  });
  const teams = await ask("/api/auth/organization/list", { cookie });
  const organizationId = at(teams.data, 0, "id");
  if (!teams.ok || typeof organizationId !== "string")
    throw new ToolsFailure(`did not sign the person in (${status})`);
  return {
    login: principal.login,
    organizationId,
    organization: `/api/organizations/${organizationId}`,
    call: (path, more) => ask(path, { ...more, cookie }),
    end: async () => {
      await ask("/api/auth/sign-out", { body: {}, cookie }).catch(
        () => undefined,
      );
    },
  };
}

/** Runs `work` in a session of the person's there, and ends it whatever came of it. */
export async function asPerson<T>(
  env: Env,
  settings: ToolsSettings,
  principal: Principal,
  work: (session: Session) => Promise<T>,
): Promise<T> {
  const session = await enter(env, settings, principal);
  try {
    return await work(session);
  } finally {
    await session.end();
  }
}

// ---- connecting ---------------------------------------------------------------------------

/** What marks the list there of the apps a person's agents are held to (src/tools/agents.ts). */
export const AGENTS_LIST = "hq-agents-";
export type AgentsList = JsonObject & { readonly id: string };

/** That list, or null when the person set none: their agents then have every app the person has. */
export async function agentsList({
  call,
  organization,
}: Session): Promise<AgentsList | null> {
  const answer = await call(`${organization}/mcp-connections`);
  if (!answer.ok || !Array.isArray(answer.data))
    throw new ToolsFailure(
      `did not say which apps the agents have (${answer.status})`,
    );
  return (
    list(answer.data).find(
      (c): c is AgentsList =>
        isObject(c) && string(c.id).startsWith(AGENTS_LIST),
    ) ?? null
  );
}

/** What the person's agents are given: the apps of that list or every one, and each approval asked of the person, in a browser. */
const agentsGrant = (held: AgentsList | null): string =>
  JSON.stringify({
    access: held ? { kind: "connection", id: held.id } : { kind: "all" },
    mode: "browser",
  });

/**
 * Gives the consent `authorizeUrl` asks for, as the person, when it is this host's tools server that asks. Resolves the
 * query it answers our callback with, or null when it is another service's page, where the browser goes.
 *
 * This session is not ended here: the connection's first token is good only while it lasts. Its cookie is dropped, so
 * nobody holds it, and it runs out there by itself; by then the connection has renewed its token.
 */
export async function consentHere(
  env: Env,
  principal: Principal,
  authorizeUrl: string,
  { agents }: { agents: boolean },
): Promise<URLSearchParams | null> {
  const settings = toolsSettings(env);
  const page = new URL(authorizeUrl);
  if (page.origin !== settings?.origin) return null;
  const session = await enter(env, settings, principal);
  const grant = agents ? agentsGrant(await agentsList(session)) : null;
  // Asked again every time: an answer given before may have been for other apps than the agents have now.
  if (agents) page.searchParams.set("prompt", "consent");
  const asked = await session.call(page.pathname + page.search);
  const next = asked.ok
    ? URL.parse(string(at(asked.data, "url")) || "about:", settings.origin)
    : null;
  if (!next || next.protocol === "about:")
    throw new ToolsFailure(
      `did not take the authorization request (${asked.status})`,
    );
  // Allowed before, for the same client: the answer is there already.
  if (next.origin !== settings.origin) return next.searchParams;
  const given = await session.call("/api/auth/oauth2/consent", {
    body: { accept: true, oauth_query: next.search.slice(1) },
    headers: {
      "x-executor-organization": session.organizationId,
      ...(grant ? { "x-executor-grant-settings": grant } : {}),
    },
  });
  const answer = given.ok ? URL.parse(string(at(given.data, "url"))) : null;
  if (!answer)
    throw new ToolsFailure(`did not take the consent (${given.status})`);
  return answer.searchParams;
}
