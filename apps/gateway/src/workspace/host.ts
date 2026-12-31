// What the parts of a workspace share.
import type { Env } from "../shared/env.ts";
import { Refused } from "../shared/http.ts";
import type { EventLog } from "./event-log.ts";

export interface WorkspaceHost {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly log: EventLog;
  /** The workspace's name: its board is the one of the same name. */
  readonly name: string;
}

/** Who a request acts as. */
export interface Actor {
  /** `<login>`, or `<login>.<label>` for an agent of theirs; "" when an open server is told nothing. */
  readonly id: string;
  /** The token's person; null on an open server, where nobody signs in. */
  readonly login: string | null;
}

/** The token's person and agent, as the Worker states them. */
export interface WorkspacePrincipal {
  readonly login: string;
  readonly agent: string;
}

/**
 * With GitHub sign-in the token decides, and a request that names a different agent is refused rather than quietly
 * rewritten. On an open server it is the agent the request names, if any.
 */
export function actorOf(
  principal: WorkspacePrincipal | null,
  claimed: string | null,
): Actor {
  if (!principal) return { id: claimed ?? "", login: null };
  if (claimed && claimed !== principal.agent)
    throw new Refused(
      403,
      "not_you",
      `this token acts as ${principal.agent}, not ${claimed}`,
    );
  return { id: principal.agent, login: principal.login };
}

/** An agent's id in its parts: the login it belongs to and its own label. Null for a person's id. */
export function agentParts(
  id: string,
): { owner: string; label: string } | null {
  const dot = id.indexOf(".");
  return dot > 0 && dot < id.length - 1
    ? { owner: id.slice(0, dot), label: id.slice(dot + 1) }
    : null;
}

/** The agent `id` names, when the actor is it or the person it belongs to. */
export function ownedAgent(
  id: string,
  actor: Actor,
  what: string,
): { owner: string; label: string } {
  const parts = agentParts(id);
  if (!parts)
    throw new Refused(
      400,
      "bad_name",
      `${what} belongs to an agent (<login>.<name>)`,
    );
  if (actor.id !== id && actor.id !== parts.owner)
    throw new Refused(
      403,
      "not_yours",
      `${what} of ${id} is for that agent and for ${parts.owner}`,
    );
  return parts;
}
