// src/inbox.ts -- what is waiting on me on a board, in one list: the questions
// my agents ask (a permission, a sign-in), the threads that mention me, and my
// agents' failed runs. Plain TypeScript over the store's state (inbox.test.ts).
//
// `hot` marks what needs ME: an answer, or a thread that mentions me with
// something in it I have not read (the read position is this browser's, per
// board and thread: chat-store.ts `threadUnread`). The rest is for my
// information. Newest first.

import type { Message } from './api.ts';
import { at, authorOf, type ChatState, isMyAgents, isRun, threadUnread, waitingAsks } from './chat-store.ts';

// A run that failed longer ago than this is history, not something to look at.
const FAILED_MS = 24 * 60 * 60 * 1000;

/** A question my agent asks (a permission, a sign-in). */
export interface AskItem {
  readonly kind: 'ask' | 'login';
  readonly id: string;
  readonly ask: string;
  readonly channel: string;
  readonly root: string;
  readonly agent: string;
  readonly at: number;
  readonly hot: true;
}

/** A run of my agent that failed. */
interface FailedItem {
  readonly kind: 'failed';
  readonly id: string;
  readonly channel: string;
  readonly root: string;
  readonly agent: string;
  readonly at: number;
  readonly hot: false;
}

/** A thread that mentions me. */
export interface MentionItem {
  readonly kind: 'mention';
  readonly id: string;
  readonly channel: string;
  readonly root: string;
  readonly by: string;
  readonly text: string;
  readonly at: number;
  readonly hot: boolean;
}

/** One line of the inbox. `hot` marks what needs me. */
export type InboxItem = AskItem | FailedItem | MentionItem;

function inboxItems(state: ChatState, now: number = Date.now()): InboxItem[] {
  const me = state.me;
  if (!me) return [];
  const out: InboxItem[] = [];
  for (const a of waitingAsks(state, now)) {
    const m = a.message;
    out.push({ kind: a.kind === 'login' ? 'login' : 'ask', id: `ask:${m.id}`, ask: m.id, channel: m.channel, root: m.re || m.id, agent: a.agent, at: at(m), hot: true });
  }
  for (const m of Object.values(state.messages)) {
    if (!isRun(m) || m.deleted || m.labels?.run !== 'failed' || !isMyAgents(state, m)) continue;
    const when = Math.max(at(m), m.editedAt ? Date.parse(m.editedAt) || 0 : 0);
    if (now - when > FAILED_MS) continue;
    out.push({ kind: 'failed', id: `failed:${m.id}`, channel: m.channel, root: m.re || m.id, agent: authorOf(m), at: when, hot: false });
  }
  for (const id of state.mentions.ids) {
    const root = state.messages[id];
    if (!root || root.deleted) continue;
    const s = state.summaries[id];
    const last = s && s.last ? state.messages[s.last] : null;
    // A thread only I (and my agents) wrote in is me talking to my own agent, not someone calling me.
    const mine = (m: Message | null | undefined) => !m || !!(m.by && m.by.principal === me.principal);
    if (mine(root) && mine(last)) continue;
    const newest = last || root;
    out.push({ kind: 'mention', id: `mention:${id}`, channel: root.channel, root: id, by: authorOf(mine(root) ? newest : root), text: root.text, at: at(newest), hot: !mine(newest) && threadUnread(state, id) });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** What wants me: the questions waiting and the mentions I have not looked at. */
function attention(state: ChatState, now: number = Date.now()): number {
  return inboxItems(state, now).filter((i) => i.hot).length;
}

export { inboxItems, attention };
