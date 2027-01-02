// src/chat/handles.ts -- who is who.

import type { Id, Me } from "./board-state.ts";

const PRINCIPAL = "gateway:user:";

// A person is their login. An agent has two spellings of one identity: its
// WORKSPACE id (`ada.pod`, what the agents' routes name) and its BOARD handle
// (`ada/pod`, what a message's author and a mention say). Every helper here
// takes either.

/** `ada`, `ada.pod` or `ada/pod` -> `ada`. */
export const ownerOf = (id: Id): string =>
  String(id || "").split(/[./]/)[0] ?? "";
export const isAgent = (id: Id): boolean => /[./]/.test(String(id || ""));

/** An agent's label as the board's profile name (the gateway's own rule, src/board/routes.ts `profileOf`). */
function profileOf(label: string): string {
  let name = String(label).replace(/[^A-Za-z0-9-]/g, "-");
  if (!/^[A-Za-z]/.test(name)) name = `a${name}`;
  return name.slice(0, 32);
}

/** A person's principal on a board. */
export const principalOf = (login: Id): string =>
  `${PRINCIPAL}${String(login || "").toLowerCase()}`;

/** `ada.pod` -> `ada/pod`; a login or a handle comes back as a handle. */
export function handleOf(id: Id): string {
  const s = String(id || "");
  if (s.includes("/")) return s;
  const dot = s.indexOf(".");
  return dot < 0
    ? s.toLowerCase()
    : `${s.slice(0, dot).toLowerCase()}/${profileOf(s.slice(dot + 1))}`;
}
export const sameHandle = (a: Id, b: Id): boolean =>
  handleOf(a).toLowerCase() === handleOf(b).toLowerCase();

/** `alice--beta`, a person of another company's HQ as the board calls them; null for anyone else. */
export function guestOf(id: Id): { login: string; peer: string } | null {
  const m = /^(.+)--([a-z0-9-]+)$/.exec(String(id || ""));
  return m ? { login: m[1] ?? "", peer: m[2] ?? "" } : null;
}

/** An actor's id as the handle it is mentioned by: `gateway:user:ada+pod` -> `ada/pod`, `gateway:peer:beta:alice` -> `alice--beta`. */
export function handleOfActor(actor: Id): string {
  const s = String(actor || "");
  const guest = /^gateway:peer:([^:]+):(.+)$/.exec(s);
  if (guest) return `${guest[2]}--${guest[1]}`;
  return s.startsWith(PRINCIPAL)
    ? s.slice(PRINCIPAL.length).replace("+", "/")
    : s;
}

/** `ada.pod` or `ada/pod` -> `gateway:user:ada+pod`. */
export function actorOf(id: Id): string {
  const h = handleOf(id);
  const slash = h.indexOf("/");
  return slash < 0
    ? principalOf(h)
    : `${principalOf(h.slice(0, slash))}+${h.slice(slash + 1)}`;
}

/** An agent's own channel: whatever is written there is addressed to it. */
export const agentChannel = (id: Id): string =>
  `agents/${handleOf(id).toLowerCase()}`;

/** The agent a channel belongs to, as a handle, or null: `agents/ada/pod` -> `ada/pod`. */
export function channelAgent(path: Id): string | null {
  const m = /^agents\/([^/]+)\/([^/]+)$/.exec(String(path || ""));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A board's name for a workspace's, or null when the name cannot be one. */
export function boardOfWorkspace(ws: Id): string | null {
  const name = String(ws || "").toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ? name : null;
}

/** Me, from the login the session says and (when read) what the board says of me. */
export function meOf(login: Id, who: Partial<Me> | null = null): Me | null {
  if (!login) return null;
  const principal = (who && who.principal) || principalOf(login);
  return {
    login,
    principal,
    actor: (who && who.actor) || principal,
    handle: (who && who.handle) || String(login).toLowerCase(),
    can: who?.can ?? null,
  };
}
