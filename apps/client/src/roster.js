// src/roster.js -- one person's boards and what waits on them, across every gateway they are signed in to.
//
// A person in two teams has two gateways. Each has its own boards, and each board has its own questions
// from my agents and its own mentions. This file reads them all into ONE list (the switcher's rows and
// the inbox's rows), each labelled with its gateway when more than one is in the list. It adds nothing a
// gateway does not already say: a board's attention is the same `inboxItems` the open board shows
// (src/inbox.js), computed over a throwaway state of that board's own reads.
//
// Every call goes through the gateway's own `api` (src/api.js over src/gateways.js `scopedFetch`), so what
// a gateway is asked it is asked with its own sign-in and nobody else's. A gateway that cannot be read is
// an entry with its own state and error; the others are still listed.
//
// Plain JavaScript, injected `api`s (roster.test.js).

import * as store from './chat-store.js';
import { firstLine } from './chat-view.js';
import { inboxItems } from './inbox.js';

/** How many boards of one gateway are read at once. */
const AT_ONCE = 4;

/** The key of a board among every gateway's: two teams can each have a board called `ops`. */
const rowKey = (gateway, board) => `${gateway}~${board}`;

/**
 * What waits on me on one board of a gateway: `inboxItems` over that board's own reads, each item carrying
 * the sentence the row shows (`title`, `detail`) and where it is (`gateway`, `board`).
 */
async function peekBoard({ gateway, api, board, login, agents, marks, now }) {
  let s = [
    { type: 'me', me: store.meOf(login) },
    { type: 'board', name: board },
    { type: 'agents', list: agents },
    { type: 'seen', seen: marks ? marks.seen : null, since: marks ? marks.since : null, threads: marks ? marks.threads : {} },
  ].reduce(store.reduce, store.initial(null));
  const [who, mentions, asks, actors] = await Promise.allSettled([api.boardMe(board), api.threads(board, { mentions: 'me', limit: 30 }), api.boardEvents(board, { last: 100, label: 'ask' }), api.actors(board)]);
  if (who.status === 'fulfilled') s = store.reduce(s, { type: 'me', me: store.meOf(login, who.value) });
  if (actors.status === 'fulfilled') s = store.reduce(s, { type: 'actors', list: actors.value.actors || [] });
  if (asks.status === 'fulfilled') s = store.reduce(s, { type: 'page', messages: ((asks.value && asks.value.events) || []).map((e) => e.message).filter(Boolean) });
  if (mentions.status === 'fulfilled') s = store.reduce(s, { type: 'mentions', threads: mentions.value.threads || [], now });
  if (who.status === 'rejected' && mentions.status === 'rejected' && asks.status === 'rejected') throw who.reason;
  return inboxItems(s, now).map((i) => {
    const who = i.agent || i.by;
    const where = store.titleOf(s, i.channel);
    return { ...i, id: `${gateway.id}~${board}~${i.id}`, gateway: gateway.id, gatewayLabel: gateway.label, board, title: who ? store.nameOf(s, who) : where, detail: i.kind === 'mention' && i.text ? `${firstLine(i.text)} · ${where}` : where };
  });
}

/** Runs `fn` over `list`, `AT_ONCE` at a time, each result settled. */
async function inBatches(list, fn) {
  const out = [];
  for (let i = 0; i < list.length; i += AT_ONCE) out.push(...(await Promise.allSettled(list.slice(i, i + AT_ONCE).map(fn))));
  return out;
}

/**
 * One gateway, read: {id, label, home, state, login, boards, items, error}. `state` is `signed_in`,
 * `signed_out` (it does not know this browser) or `error` (it could not be asked: a failure of the network
 * is not a sign-out). `seenFor(gateway, board)` is what this browser remembers of a board (settings.js).
 */
async function readGateway({ gateway, api, seenFor = async () => null, now = Date.now() }) {
  const base = { id: gateway.id, label: gateway.label, home: gateway.home, login: null, boards: [], items: [], error: null };
  let who;
  try {
    who = await api.whoami();
  } catch (e) {
    return { ...base, state: e && e.status === 401 ? 'signed_out' : 'error', error: e && e.message ? e.message : String(e) };
  }
  const login = who && (who.login || who.agent) ? who.login || who.agent : null;
  try {
    const listed = await api.boards();
    const boards = ((listed && listed.boards) || []).map((b) => ({ name: b.name })).sort((x, y) => x.name.localeCompare(y.name));
    // The agents of the gateway's workspace: a question is mine only when one of MY agents asked it.
    let agents = [];
    try {
      const cfg = await api.config();
      const ws = cfg && cfg.workspace;
      if (ws) agents = ((await api.state(ws)) || {}).agents || [];
    } catch (e) {
      agents = [];
    }
    const peeked = await inBatches(boards, async (b) => peekBoard({ gateway, api, board: b.name, login, agents, marks: await seenFor(gateway, b.name, login), now }));
    const items = peeked.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    return { ...base, state: 'signed_in', login, boards, items };
  } catch (e) {
    return { ...base, state: e && e.status === 401 ? 'signed_out' : 'error', login, error: e && e.message ? e.message : String(e) };
  }
}

/**
 * The gateways read together. `gateways` is the worker's list ([{id, label, home, signedIn}]); one it holds no
 * session cookie for is `signed_out` without being asked. `apiFor(id)` is that gateway's own api.
 */
async function readRoster({ gateways, apiFor, seenFor, now = Date.now() }) {
  const entries = await Promise.all(
    gateways.map((g) =>
      g.signedIn || g.home
        ? readGateway({ gateway: g, api: apiFor(g.id), seenFor, now })
        : { id: g.id, label: g.label, home: g.home, state: 'signed_out', login: null, boards: [], items: [], error: null },
    ),
  );
  return snapshotOf(entries);
}

/**
 * The merged view of the entries read:
 *   rows       every board of every signed-in gateway: {key, gateway, label, name}, gateways in order, boards by name
 *   items      what waits on me on any of them, newest first
 *   labelled   true when more than one gateway is in the list: only then does a row name its gateway
 *   count      what wants me (the hot items): the Inbox badge
 */
function snapshotOf(entries) {
  const signed = entries.filter((e) => e.state === 'signed_in');
  const rows = signed.flatMap((e) => e.boards.map((b) => ({ key: rowKey(e.id, b.name), gateway: e.id, label: e.label, name: b.name })));
  const items = signed.flatMap((e) => e.items).sort((a, b) => b.at - a.at);
  return { entries, rows, items, labelled: signed.length > 1, count: items.filter((i) => i.hot).length };
}

/** What waits on other boards than `open` ({gateway, board}), which the page already counts live. */
const elsewhere = (snapshot, open) => (snapshot ? snapshot.items.filter((i) => !(open && i.gateway === open.gateway && i.board === open.board)) : []);

/** The rows of the switcher, each with the label of its gateway when the list spans more than one, else null. */
const rowsOf = (snapshot) => (snapshot ? snapshot.rows.map((r) => ({ ...r, gatewayLabel: snapshot.labelled ? r.label : null })) : []);

export { readGateway, readRoster, snapshotOf, elsewhere, rowsOf };
