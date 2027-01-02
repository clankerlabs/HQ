// src/device/notify.ts -- which news about MY agents deserves a notification, apart
// from a message that mentions me: a question waiting on me, a run that
// failed, a run that finished. Plain TypeScript over the store's state
// (notify.test.ts). The text is generic and the link is a channel (and
// thread): what the agent asked or said stays in the app, never in a banner
// another screen could read.

import type { Message } from "../api/answers.ts";
import { boardItems } from "../home/inbox.ts";
import type { ChatState } from "../chat/chat-store.ts";
import { at, isMyAgents, isRun } from "../chat/chat-store.ts";

// A run that ended long ago is history (an older page was loaded), not news.
export const NEWS_MS = 2 * 60 * 1000;

/** The kinds of news: a question waiting, a sign-in wanted, a run that failed, a run that finished. */
export type NewsKind = "ask" | "login" | "failed" | "done";

/** One notifiable thing: `key` names it once, `channel` and `root` are where it opens. */
export interface NewsItem {
  readonly key: string;
  readonly kind: NewsKind;
  readonly channel: string;
  readonly root: string;
}

export const TEXT: Readonly<Record<NewsKind, string>> = {
  ask: "An agent is asking permission",
  login: "An agent needs signing in",
  failed: "A run failed",
  done: "A run finished",
};

const endedAt = (m: Message): number =>
  Math.max(at(m), m.editedAt ? Date.parse(m.editedAt) || 0 : 0);

const isNewsKind = (kind: string): kind is NewsKind => kind in TEXT;

/** What is notifiable right now: [{key, kind, channel, root}]. */
export function newsItems(state: ChatState, now: number): NewsItem[] {
  if (!state.me) return [];
  const out: NewsItem[] = [];
  for (const i of boardItems(state, now)) {
    // New posts wait on Home without a buzz.
    if (i.kind === "news" || !isNewsKind(i.kind)) continue;
    if (i.kind === "failed" && now - i.at > NEWS_MS) continue;
    out.push({ key: i.id, kind: i.kind, channel: i.channel, root: i.root });
  }
  for (const m of Object.values(state.messages)) {
    if (
      !isRun(m) ||
      m.deleted ||
      m.labels?.run !== "done" ||
      !isMyAgents(state, m)
    )
      continue;
    if (now - endedAt(m) > NEWS_MS) continue;
    out.push({
      key: `done:${m.id}`,
      kind: "done",
      channel: m.channel,
      root: m.re || m.id,
    });
  }
  return out;
}

/** The items not announced before; `seen` (a Set) learns them. */
export function fresh<T extends { readonly key: string }>(
  seen: Set<string>,
  items: Iterable<T>,
): T[] {
  const out: T[] = [];
  for (const i of items) {
    if (seen.has(i.key)) continue;
    seen.add(i.key);
    out.push(i);
  }
  return out;
}
