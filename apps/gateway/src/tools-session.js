// A session at the tools server this host runs (src/tools.js), as the person who asks and for one errand: what
// its own pages would be opened for, done from the app instead. Those who use it: connecting the app or the
// person's agents to it (`consentHere`, src/connect.js), src/tools-person.js and src/tools-manage.js.
//
// AS THE PERSON, AND ONLY AS THEM. The server takes an approval, a consent and the end of a sign-in from a
// browser's session alone, never from a token, so that an agent cannot approve itself. So the gateway opens a
// session there for the person who asks, by the same sign-in their browser would go through (`signInCode`, which
// takes a person's own token and refuses an agent's), makes the one call and lets the session go. Nothing of it is kept,
// and no request here names whom it is for: it is the caller.

import { signInCode, toolsSettings } from "./tools.js";
import { toolsCall } from "../lib/tools-admin.mjs";

// ---- answers ------------------------------------------------------------------------------

/** An id of that server's, as one segment of an address. */
export const ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._~-]{1,256}$/;

export const json = (data, status = 200) => new Response(JSON.stringify(data) + "\n", { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
export const fail = (status, code, detail) => json({ error: detail, code, detail }, status);

/** The tools server did not do its part: what is said about it is ours, never its own text. */
export class ToolsFailure extends Error {}

// ---- a session as the person ------------------------------------------------------------

// The server counts sign-ins by address, and all of these come from this gateway's. Each is given an address of
// its own from the private range, so that one person's never use up another's (the gateway is a proxy it trusts,
// and nobody is here who did not already sign in to it).
const sessionAddress = () => {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(7)), (b) => b.toString(16).padStart(2, "0")).join("");
  return `fd${hex.slice(0, 2)}:${hex.slice(2, 6)}:${hex.slice(6, 10)}:${hex.slice(10, 14)}::1`;
};

/** Opens a session of the person `p`'s there: `{call(path, {body, headers, method}), organization, login, end}`. Throws a ToolsFailure when there is none to be had. */
async function enter(env, s, p) {
  const from = { "x-forwarded-for": sessionAddress() };
  const ask = async (path, { body, cookie, headers, method } = {}) => {
    try {
      return await toolsCall((...a) => env.TOOLS.fetch(...a), s.origin, s.origin, path, { body, cookie, headers: { ...from, ...headers }, method });
    } catch (e) {
      throw new ToolsFailure(`could not be reached: ${String(e?.message ?? e).slice(0, 100)}`);
    }
  };
  const begun = await ask("/api/auth/sign-in/social", { body: { provider: "sso", callbackURL: "/", disableRedirect: true } });
  const asked = begun.ok && URL.canParse(begun.data?.url) ? new URL(begun.data.url).searchParams : null;
  if (!asked) throw new ToolsFailure(`did not begin the sign-in (${begun.status})`);
  const back = new URL(await signInCode(env, s, p, (k) => asked.get(k) ?? ""));
  const entered = await ask(back.pathname + back.search, { cookie: begun.cookie });
  const { cookie } = entered;
  const orgs = await ask("/api/auth/organization/list", { cookie });
  const organization = orgs.data?.[0]?.id;
  if (!orgs.ok || typeof organization !== "string") throw new ToolsFailure(`did not sign the person in (${entered.status})`);
  return { login: p.login, organization, call: (path, more) => ask(path, { ...more, cookie }), end: () => ask("/api/auth/sign-out", { body: {}, cookie }).catch(() => null) };
}

/** Runs `work({call, organization, login})` in a session of the person `p`'s there, and ends it whatever came of it. */
export async function asPerson(env, s, p, work) {
  const session = await enter(env, s, p);
  try {
    return await work(session);
  } finally {
    await session.end();
  }
}

// ---- connecting ---------------------------------------------------------------------------

/** What marks the list there of the apps a person's agents are held to (src/tools-manage.js). */
export const AGENTS_LIST = "hq-agents-";

/** That list, or null when the person set none: their agents then have every app the person has. */
export async function agentsList({ call, organization }) {
  const { ok, status, data } = await call(`/api/organizations/${organization}/mcp-connections`);
  if (!ok || !Array.isArray(data)) throw new ToolsFailure(`did not say which apps the agents have (${status})`);
  return data.find((c) => String(c?.id).startsWith(AGENTS_LIST)) ?? null;
}

/** What the person's agents are given: the apps of that list or every one, and each approval asked of the person, in a browser. */
const agentsGrant = (list) => JSON.stringify({ access: list ? { kind: "connection", id: list.id } : { kind: "all" }, mode: "browser" });

/**
 * Gives the consent `authorizeUrl` asks for, as the person, when it is this host's tools server that asks. Resolves
 * the query it answers our callback with, or null when it is another service's page, where the browser goes.
 *
 * This session is not ended here: the connection's first token is good only while it lasts. Its cookie is dropped,
 * so nobody holds it, and it runs out there by itself; by then the connection has renewed its token.
 */
export async function consentHere(env, p, authorizeUrl, { agents }) {
  const s = toolsSettings(env);
  const to = new URL(authorizeUrl);
  if (!s || to.origin !== s.origin) return null;
  const session = await enter(env, s, p);
  const { organization, call } = session;
  const grant = agents ? agentsGrant(await agentsList(session)) : null;
  // Asked again every time: an answer given before may have been for other apps than the agents have now.
  if (agents) to.searchParams.set("prompt", "consent");
  const asked = await call(to.pathname + to.search);
  const next = typeof asked.data?.url === "string" && URL.canParse(asked.data.url, s.origin) ? new URL(asked.data.url, s.origin) : null;
  if (!asked.ok || !next) throw new ToolsFailure(`did not take the authorization request (${asked.status})`);
  // Allowed before, for the same client: the answer is there already.
  if (next.origin !== s.origin) return next.searchParams;
  const given = await call("/api/auth/oauth2/consent", {
    body: { accept: true, oauth_query: next.search.slice(1) },
    headers: { "x-executor-organization": organization, ...(grant ? { "x-executor-grant-settings": grant } : {}) },
  });
  if (!given.ok || !URL.canParse(given.data?.url)) throw new ToolsFailure(`did not take the consent (${given.status})`);
  return new URL(given.data.url).searchParams;
}
