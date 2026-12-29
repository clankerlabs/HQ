// src/recent.ts -- what I asked my agents lately, for Home: each thread as one line, with where it stands in one word.
// Plain TypeScript (chat-store.test.ts).

import * as store from './chat-store.ts';
import type { ChatState, RunCardState } from './chat-store.ts';
import { firstLine } from './chat-view.ts';

/** `needs`: a question of the agent's waits for me. `asked`: no agent has taken it up yet. */
export type Standing = RunCardState | 'needs' | 'asked';
export interface Recent {
  root: string;
  channel: string;
  title: string;
  agent: string;
  standing: Standing;
  at: number;
}

const SHOWN = 5;

/** The newest first; a command (`/new`) is not something asked for. */
export function recentOf(state: ChatState, agents: readonly string[], now: number = Date.now(), shown = SHOWN): Recent[] {
  const needs = new Set(store.waitingAsks(state, now).map((a) => a.message.re));
  const out = agents.flatMap((agent) => {
    const channel = store.agentChannel(agent);
    return store.threadsOf(state, channel).filter((t) => store.isMine(state, t.root) && !t.root.deleted && !/^\/[a-z]/i.test(t.root.text || '')).map((t): Recent => ({
      root: t.root.id,
      channel,
      title: firstLine(t.root.text || '') || (t.root.attachments?.[0]?.name ?? ''),
      agent,
      standing: needs.has(t.root.id) ? 'needs' : t.run ? store.runOf(state, t.run, now).state : 'asked',
      at: t.at,
    }));
  });
  return out.sort((a, b) => b.at - a.at).slice(0, shown);
}
