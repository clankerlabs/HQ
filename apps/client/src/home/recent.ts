// src/home/recent.ts -- what my agents were asked: each conversation as one line, with where it stands in one word.
// Plain TypeScript (chat-store.test.ts); src/home/home-list.ts puts them in Home's list.

import type { Message } from "../api/answers.ts";
import * as store from "../chat/chat-store.ts";
import type { RunCardState } from "../chat/run-card-lifecycle.ts";
import type { ChatState } from "../chat/chat-store.ts";
import { firstLine } from "../chat/chat-view.ts";

/** `needs`: a question of the agent's waits for me. `asked`: no agent has taken it up yet. */
export type Standing = RunCardState | "needs" | "asked";
export interface Recent {
  root: string;
  channel: string;
  title: string;
  agent: string;
  standing: Standing;
  /** What the agent does at the moment, in its own words, while it works. */
  doing: string | null;
  /** When the answer that stands there began; the conversation's last word when there is none. */
  since: number;
  at: number;
}

// Comments sent to an agent begin with a word of care for the agent; the review they are of is on this line (apps/gateway/src/workspace/reviews.ts, sendToAgent).
const REVIEWED = /^Review comments on "(.+)" \([^()]*, review [^()]*\):$/m;

/** What a conversation is called: the review whose comments began it, else the first line of what began it, or the file it began with. */
export function titleOfThread(root: Message): string {
  const text = root.text || "";
  const review = root.labels?.review ? REVIEWED.exec(text)?.[1] : null;
  return review || firstLine(text) || (root.attachments?.[0]?.name ?? "");
}

// The runner writes what it does at the moment under the answer so far, in italics (packages/coordinator/src/agent/runner.ts).
const DOING = /(?:^|\n\n)_([^\n]+)…_\s*$/;

/** An answer while it is written: its words, and what the agent does at the moment. */
export function progressOf(text: string): {
  said: string;
  doing: string | null;
} {
  const m = DOING.exec(text);
  return m
    ? { said: text.slice(0, m.index), doing: m[1] ?? null }
    : { said: text, doing: null };
}

/** Each conversation with my `agents`. The newest first; a command (`/new`) is not something asked for. */
export function recentOf(
  state: ChatState,
  agents: readonly string[],
  now: number = Date.now(),
): Recent[] {
  const needs = new Set(store.waitingAsks(state, now).map((a) => a.message.re));
  const out = agents.flatMap((agent) => {
    const channel = store.agentChannel(agent);
    return store
      .threadsOf(state, channel)
      .filter((t) => !t.root.deleted && !/^\/[a-z]/i.test(t.root.text || ""))
      .map((t): Recent => {
        const run = t.run ? store.runOf(state, t.run, now) : null;
        return {
          root: t.root.id,
          channel,
          title: titleOfThread(t.root),
          agent,
          // What an agent wrote by itself waits for no answer of an agent's.
          standing: needs.has(t.root.id)
            ? "needs"
            : run
              ? run.state
              : store.isAgent(store.authorOf(t.root))
                ? "done"
                : "asked",
          doing: run?.running ? progressOf(run.text).doing : null,
          since: t.run ? Date.parse(t.run.createdAt) || t.at : t.at,
          at: t.at,
        };
      });
  });
  return out.sort((a, b) => b.at - a.at);
}
