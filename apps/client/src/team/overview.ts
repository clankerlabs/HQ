// src/team/overview.ts -- what needs a look in the workspace (gateway GET /overview) as plain
// sentences a person can act on. Pure: no React, no DOM.

import { ownerOf } from "../chat/chat-store.ts";
import { plural } from "./workspace.ts";

/** Something that needs a look: a run that failed, a repository out of step or out of date. */
export interface AttentionEntry {
  readonly kind: string;
  readonly agent: string;
  readonly at?: number;
  readonly where?: string | null;
  readonly error?: string | null;
  readonly repo?: string;
  readonly behind?: number;
  readonly ahead?: number;
  readonly conversation?: string;
}

/** What the app reads of the gateway's `GET /overview`. */
export interface Overview {
  readonly attention?: readonly AttentionEntry[];
}

/** How a line names an agent: `name` is how an agent reads, `me` is my login. */
export interface AgentNameOptions {
  readonly name?: (id: string) => string;
  readonly me?: string | null;
}

/** An attention item as a sentence. */
export interface AttentionLine {
  readonly key: string;
  readonly kind: string;
  readonly agent: string;
  readonly repo?: string;
  readonly tone: "bad" | "warn";
  readonly title: string;
  readonly detail: string | null;
  readonly next?: string;
  readonly at: number | undefined;
}

/** The reader's UTC offset in minutes, the way the gateway wants it (UTC+2 is 120). */
export const tzOffset = (): number => -new Date().getTimezoneOffset();

/** "Your Claude Code" / "ada's Claude Code": whose agent, in words. */
export function agentName(
  id: string,
  { name = (x) => x, me = null }: AgentNameOptions = {},
): string {
  const owner = ownerOf(id);
  return `${owner === me ? "Your" : `${owner}'s`} ${name(id)}`;
}

/** An attention item as a title and a detail; null for a kind this app does not know. */
export function attentionLine(
  a: AttentionEntry,
  opts?: AgentNameOptions,
): AttentionLine | null {
  const who = agentName(a.agent, opts);
  if (a.kind === "failed") {
    return {
      key: `failed-${a.agent}-${a.at}`,
      kind: a.kind,
      agent: a.agent,
      tone: "bad",
      title: `${who} couldn't finish in ${a.where || "a board thread"}`,
      detail: a.error ? `Reason: ${a.error}` : null,
      at: a.at,
    };
  }
  if (a.kind === "diverged") {
    return {
      key: `diverged-${a.agent}-${a.repo}`,
      kind: a.kind,
      agent: a.agent,
      repo: a.repo,
      tone: "warn",
      title: `${a.repo} is out of step with the team's copy`,
      detail: `${who} and the team both changed it. Ask an agent to bring them together.`,
      at: a.at,
    };
  }
  if (a.kind === "behind") {
    return {
      key: `behind-${a.agent}-${a.repo}`,
      kind: a.kind,
      agent: a.agent,
      repo: a.repo,
      tone: "warn",
      title: `${a.repo} is out of date for ${who}`,
      detail: `It is ${plural(a.behind ?? 0, "change")} behind.`,
      next:
        ownerOf(a.agent) === (opts && opts.me)
          ? "Ask it to bring the project up to date."
          : `${ownerOf(a.agent)} can ask it to bring the project up to date.`,
      at: a.at,
    };
  }
  return null;
}
