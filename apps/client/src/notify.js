// src/notify.js -- which news about MY agents deserves a notification, apart
// from a message that mentions me: a question waiting on me, a run that
// failed, a run that finished. Plain JavaScript over the store's state
// (notify.test.js). The text is generic and the link is a channel (and
// thread): what the agent asked or said stays in the app, never in a banner
// another screen could read.

import { inboxItems } from './inbox.js';
import { at, isMyAgents, isRun } from './chat-store.js';

// A run that ended long ago is history (an older page was loaded), not news.
export const NEWS_MS = 2 * 60 * 1000;

export const TEXT = {
  ask: 'An agent is asking permission',
  login: 'An agent needs signing in',
  failed: 'A run failed',
  done: 'A run finished',
};

const endedAt = (m) => Math.max(at(m), m.editedAt ? Date.parse(m.editedAt) || 0 : 0);

/** What is notifiable right now: [{key, kind, channel, root}]. */
export function newsItems(state, now) {
  if (!state.me) return [];
  const out = [];
  for (const i of inboxItems(state, now)) {
    if (!(i.kind in TEXT)) continue;
    if (i.kind === 'failed' && now - i.at > NEWS_MS) continue;
    out.push({ key: i.id, kind: i.kind, channel: i.channel, root: i.root });
  }
  for (const m of Object.values(state.messages)) {
    if (!isRun(m) || m.deleted || m.labels.run !== 'done' || !isMyAgents(state, m)) continue;
    if (now - endedAt(m) > NEWS_MS) continue;
    out.push({ key: `done:${m.id}`, kind: 'done', channel: m.channel, root: m.re || m.id });
  }
  return out;
}

/** The items not announced before; `seen` (a Set) learns them. */
export function fresh(seen, items) {
  const out = [];
  for (const i of items) {
    if (seen.has(i.key)) continue;
    seen.add(i.key);
    out.push(i);
  }
  return out;
}
