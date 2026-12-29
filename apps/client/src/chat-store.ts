// src/chat-store.ts -- the boards as the app holds them: one pure reducer.
//
// Everything that changes what a board shows is an ACTION here: the list of
// boards, a board's channels, a page of a channel's threads, a thread, a send
// (optimistic, then confirmed or failed), and every event of the board's feed
// (src/board-feed.ts).  The reducer never fetches; the provider
// (src/chat/ChatProvider.tsx) does, and dispatches what it got.
//
// A MESSAGE is the board's own view of it, kept as it came:
//   {id, channel, text, re, replyTo, labels, reactions, by: {actor, principal,
//    profile}, author: {kind, handle, name}, attachments, createdAt, editedAt,
//    deleted, version}
// Views arrive from everywhere (a page, a thread, an event) in any order and
// more than once, so they all go through one merge: by id, and of two views of
// one message the higher `version` wins.
//
// RUNS and ASKS are not stored: they are derived from labels, the way the
// agent runner writes them (packages/coordinator/src/agent.mjs). A run is a reply
// labelled `run`; a long answer continues in replies labelled `run.part`; a question is a
// reply to the run labelled `ask`, and it is answered once it carries `answer`.
//
// Plain TypeScript (chat-store.test.ts).

import type { ActorInfo, Attachment, Board, BoardEvent, BoardThread, ChannelInfo, Labels, Message, WorkspaceAgent } from './api.ts';
import { moveOf, type OutboxEvent, type OutboxState } from './outbox.machine.ts';
import { askCardState, runCardState, type AskCardState, type RunCardObservation, type RunCardState } from './run-card.machine.ts';

export type { Attachment, BoardEvent, BoardThread, Message };
export type { RunCardState };

// ---- the store's own types ---------------------------------------------------------

/** Me, on this board. */
interface Me {
  login: string;
  principal: string;
  actor: string;
  handle: string;
}

/** An agent's state: where it stands, from the workspace's feed. */
export type AgentState = 'offline' | 'working' | 'active';

/** An agent of the workspace, as the store keeps it. */
export interface AgentRow {
  id: string;
  member: string;
  state: AgentState;
  auth: string;
  harness: string | null;
  /** The code a conversation with it works on unless it asks for a new copy: the main one or the agent's own; null when it can make no copy. */
  copies: 'main' | 'own' | null;
  task: string;
  pod: { project?: string } | null;
  card: { name?: string; description?: string; iconUrl?: string; version?: string } | null;
  last_seen: number | string | null;
  repos: Record<string, unknown>;
}

/** The root ids a channel lists, and where the next page starts. */
interface ChannelList {
  ids: string[];
  older: string | null;
  loaded: boolean;
  epoch?: number;
}

/** A thread's replies, oldest first. */
interface ReplyList {
  ids: string[];
  loaded: boolean;
  more?: boolean;
  walked?: boolean;
}

/** What the board counts of a thread: its replies and the newest of them. */
interface Summary {
  replies: number;
  last: string | null;
}

/** A post of mine on its way (src/outbox.machine.ts). */
export interface PendingPost {
  key: string;
  channel: string;
  re: string | null;
  text: string;
  readonly attachments: readonly Attachment[];
  readonly labels?: Labels;
  createdAt: string;
  state: OutboxState;
  failed: string | null;
  tries: number;
}

/** The whole state of a board as the app holds it. */
export interface ChatState {
  me: Me | null;
  boards: Board[] | null;
  board: string | null;
  agents: Record<string, AgentRow>;
  channels: Record<string, ChannelInfo>;
  channelsLoaded: boolean;
  actors: Record<string, ActorInfo>;
  messages: Record<string, Message>;
  summaries: Record<string, Summary>;
  lists: Record<string, ChannelList>;
  replies: Record<string, ReplyList>;
  stale: Record<string, boolean>;
  pending: PendingPost[];
  baseline: number;
  handed: Record<string, boolean>;
  mentions: { ids: string[]; loaded: boolean };
  seen: Record<string, number> | null;
  since: number | null;
  threadsSeen: Record<string, number>;
}

/** The lists beside the channel. */
export interface SidebarLists {
  myAgents: AgentRow[];
  channels: ChannelInfo[];
  agentChannels: ChannelInfo[];
}

/** A channel's thread as its row: the root, what is under it, and the run answering there. */
export interface ThreadRow {
  root: Message;
  replies: number;
  last: Message | null;
  run: Message | null;
  at: number;
}

/** A question as its card reads it. */
export interface AskView {
  id: string;
  message: Message;
  kind: 'login' | 'permission';
  card: AskCardState;
  answer: string | null;
  pending: boolean;
  sent: boolean;
  mine: boolean;
  known: boolean;
  owner: string;
  agent: string;
  /** The teammate whose question this is, when it asks whether to answer it. */
  from: string | null;
  provider: string | null;
  providerName: string | null;
  secretWanted: boolean;
  url: string | null;
}

/** A run as its card reads it. */
export interface RunView {
  id: string;
  message: Message;
  label: string | undefined;
  state: RunCardState;
  running: boolean;
  stopping: boolean;
  partsMissing: boolean;
  text: string;
  asks: AskView[];
  mine: boolean;
  known: boolean;
  owner: string;
  agent: string;
  asked: Message | null;
}

/** What the thread answers read of a read of a board's threads: any may be missing. */
type Threads = readonly (BoardThread | null | undefined)[] | null | undefined;
type Views = readonly (Message | null | undefined)[];
type Id = string | null | undefined;

/** Every way the state changes: the provider dispatches what it read, the feed brings the rest. */
export type Action =
  | { type: 'me'; me: Me | null }
  | { type: 'boards'; list?: Board[] | null }
  | { type: 'boardAdded'; board: Board }
  | { type: 'board'; name: string | null }
  | { type: 'channels'; list?: ChannelInfo[] | null }
  | { type: 'channel'; path: string }
  | { type: 'actors'; list?: readonly (ActorInfo | null | undefined)[] | null }
  | { type: 'threads'; channel: string; threads?: Threads; older?: boolean; next?: string | null }
  | { type: 'summaries'; threads?: Threads; asked?: readonly string[] }
  | { type: 'mentions'; threads?: Threads; now?: number }
  | { type: 'page'; messages?: Views | null }
  | { type: 'thread'; message?: Message | null; replies?: Views | null; full?: boolean }
  | { type: 'olderReplies'; root: string; replies?: Views | null; complete?: boolean }
  | { type: 'sending'; board?: string | null; key: string; channel: string; re?: string | null; text: string; attachments?: readonly Attachment[]; labels?: Labels; now: number }
  | { type: 'sent'; board?: string | null; key: string | null; message: Message }
  | { type: 'sendRefused'; board?: string | null; key: string; error?: string | null }
  | { type: 'sendLost'; board?: string | null; key: string }
  | { type: 'loginHanded'; ask: string }
  | { type: 'discard'; key: string }
  | { type: 'outbox'; board?: string | null; items?: readonly unknown[] | null }
  | { type: 'event'; event: BoardEvent | null | undefined }
  | { type: 'events'; events: readonly (BoardEvent | null | undefined)[] }
  | { type: 'patch'; id: string; change: Partial<Message> }
  | { type: 'agents'; list?: readonly (WorkspaceAgent | null | undefined)[] | null }
  | { type: 'seen'; seen?: Record<string, number> | null; since?: number | null; threads?: Record<string, number> | null }
  | { type: 'baseline' }
  | { type: 'markSeen'; channel: string }
  | { type: 'threadSeen'; root: string };

/** What a run's message says before the answer has a first word (the runner's own constant). */
const WORKING = '_working…_';
const PRINCIPAL = 'gateway:user:';
// A question nobody answered in this long is dead: its agent stopped waiting. A teammate's question
// (label `ask.from`: who asks) waits for a day (packages/coordinator/src/agent.mjs GUEST_WAIT_MS).
const ASK_FRESH_MS = 60 * 60 * 1000;
const GUEST_FRESH_MS = 25 * 60 * 60 * 1000;
// A run the board calls working, whose agent is offline, is "not responding" after this long (a blip
// of the agent's connection is not a dead agent); one whose agent is there but silent, after this.
const RUN_GONE_MS = 90 * 1000;
const RUN_QUIET_MS = 30 * 60 * 1000;

// ---- who is who ----------------------------------------------------------------
//
// A person is their login. An agent has two spellings of one identity: its
// WORKSPACE id (`ada.pod`, what the agents' routes name) and its BOARD handle
// (`ada/pod`, what a message's author and a mention say). Every helper here
// takes either.

/** `ada`, `ada.pod` or `ada/pod` -> `ada`. */
const ownerOf = (id: Id): string => String(id || '').split(/[./]/)[0] ?? '';
const isAgent = (id: Id): boolean => /[./]/.test(String(id || ''));

/** An agent's label as the board's profile name (the gateway's own rule, src/boards.js `profileOf`). */
function profileOf(label: string): string {
  let name = String(label).replace(/[^A-Za-z0-9-]/g, '-');
  if (!/^[A-Za-z]/.test(name)) name = `a${name}`;
  return name.slice(0, 32);
}

/** A person's principal on a board. */
const principalOf = (login: Id): string => `${PRINCIPAL}${String(login || '').toLowerCase()}`;

/** `ada.pod` -> `ada/pod`; a login or a handle comes back as a handle. */
function handleOf(id: Id): string {
  const s = String(id || '');
  if (s.includes('/')) return s;
  const dot = s.indexOf('.');
  return dot < 0 ? s.toLowerCase() : `${s.slice(0, dot).toLowerCase()}/${profileOf(s.slice(dot + 1))}`;
}
const sameHandle = (a: Id, b: Id): boolean => handleOf(a).toLowerCase() === handleOf(b).toLowerCase();

/** `gateway:user:ada+pod` -> `ada/pod`: an actor's id as the handle it is mentioned by. */
function handleOfActor(actor: Id): string {
  const s = String(actor || '');
  return s.startsWith(PRINCIPAL) ? s.slice(PRINCIPAL.length).replace('+', '/') : s;
}

/** `ada.pod` or `ada/pod` -> `gateway:user:ada+pod`. */
function actorOf(id: Id): string {
  const h = handleOf(id);
  const slash = h.indexOf('/');
  return slash < 0 ? principalOf(h) : `${principalOf(h.slice(0, slash))}+${h.slice(slash + 1)}`;
}

/** An agent's own channel: whatever is written there is addressed to it. */
const agentChannel = (id: Id): string => `agents/${handleOf(id).toLowerCase()}`;

/** The agent a channel belongs to, as a handle, or null: `agents/ada/pod` -> `ada/pod`. */
function channelAgent(path: Id): string | null {
  const m = /^agents\/([^/]+)\/([^/]+)$/.exec(String(path || ''));
  return m ? `${m[1]}/${m[2]}` : null;
}

/** A board's name for a workspace's, or null when the name cannot be one. */
function boardOfWorkspace(ws: Id): string | null {
  const name = String(ws || '').toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name) ? name : null;
}

/** Me, from the login the session says and (when read) what the board says of me. */
function meOf(login: Id, who: Partial<Me> | null = null): Me | null {
  if (!login) return null;
  const principal = (who && who.principal) || principalOf(login);
  return { login, principal, actor: (who && who.actor) || principal, handle: (who && who.handle) || String(login).toLowerCase() };
}

// ---- state -----------------------------------------------------------------------

function boardState(): Omit<ChatState, 'me' | 'boards' | 'board' | 'agents'> {
  return {
    channels: {}, // path -> {path, messages?, threads?}
    channelsLoaded: false,
    actors: {}, // actor id -> {id, kind, handle, name}
    messages: {}, // id -> the newest view known
    summaries: {}, // root id -> {replies (the board's count), last (an id or null)}
    lists: {}, // channel -> {ids: [root ids], older (the next page's cursor or null), loaded}
    replies: {}, // root id -> {ids: [reply ids, oldest first], loaded, more (older ones unread), walked (they were read)}
    stale: {}, // root id -> true: a thread whose summary must be read again
    // Posts of mine not yet on the board, each a machine (src/outbox.machine.ts):
    // {key (the post's id on the board, made at press-send and kept by every retry), channel, re,
    //  text, attachments, createdAt, state: sending|unknown|failed, failed (why, when failed), tries}
    pending: [],
    // How many times the board's feed began a new baseline (it was lost and events in between are not
    // delivered). A list or a thread read before the last one may be missing what happened since.
    baseline: 0,
    // sign-in codes of mine handed to the gateway, by the question's id: the card says "sent" for good
    handed: {},
    mentions: { ids: [], loaded: false }, // the threads that mention me, as root ids
    // channel -> how many messages it held when I last looked (kept in this browser);
    // null until this browser has looked at the board once: nothing is unread then.
    seen: null,
    // The inbox's read positions, kept in this browser: when it first looked at the
    // board (what was there then is not news), and per thread the time of the
    // newest message read there.
    since: null,
    threadsSeen: {},
  };
}

function initial(me: Me | null = null): ChatState {
  return {
    me, // {login, principal, actor, handle} or null
    boards: null, // [{name, creator, createdAt}], null until read
    board: null, // the board shown
    agents: {}, // workspace agent id -> {id, member, state, auth, harness, card, pod, task, last_seen, repos}
    ...boardState(),
  };
}

const at = (m: Pick<Message, 'createdAt'> | null | undefined): number => (m && m.createdAt ? Date.parse(m.createdAt) || 0 : 0);
const labelsOf = (m: Pick<Message, 'labels'> | null | undefined): Labels => (m && m.labels) || {};

/** Takes views in, keeping the newer of each. -> {messages, fresh: the ids not known before} */
function merge(known: Record<string, Message>, views: Views): { messages: Record<string, Message>; fresh: string[] } {
  let next = known;
  const fresh: string[] = [];
  for (const v of views) {
    if (!v || v.id === undefined || v.id === null) continue;
    const prev = next[v.id];
    if (prev && (prev.version ?? -1) > (v.version ?? -1)) continue;
    if (next === known) next = Object.assign({}, known);
    next[v.id] = v;
    if (!prev) fresh.push(v.id);
  }
  return { messages: next, fresh };
}

function sortedReplies(ids: string[], messages: Record<string, Message>): string[] {
  return ids.slice().sort((a, b) => at(messages[a]) - at(messages[b]));
}

// Every reply known is listed under its root, oldest first.
function indexReplies(state: ChatState, views: Views): ChatState {
  let replies = state.replies;
  for (const v of views) {
    if (!v || !v.re) continue;
    const t: ReplyList = replies[v.re] || { ids: [], loaded: false };
    if (t.ids.includes(v.id)) continue;
    if (replies === state.replies) replies = Object.assign({}, state.replies);
    replies[v.re] = Object.assign({}, t, { ids: sortedReplies(t.ids.concat(v.id), state.messages) });
  }
  return replies === state.replies ? state : Object.assign({}, state, { replies });
}

function withChannel(state: ChatState, path: string, change: Partial<ChannelInfo> | null = null): ChatState {
  const prev = state.channels[path];
  if (prev && !change) return state;
  return Object.assign({}, state, { channels: Object.assign({}, state.channels, { [path]: { path, ...prev, ...change } }) });
}

// A thread in its channel's list. A list that is not read yet takes only a thread posted just now (`posted`):
// the read under way may have been answered before it was written, and the page that lands is added to it.
function listed(state: ChatState, channel: string, rootId: string, { posted = false }: { posted?: boolean } = {}): ChatState {
  const l: ChannelList = state.lists[channel] || { ids: [], older: null, loaded: false };
  if ((!l.loaded && !posted) || l.ids.includes(rootId)) return state;
  return Object.assign({}, state, { lists: Object.assign({}, state.lists, { [channel]: Object.assign({}, l, { ids: l.ids.concat(rootId) }) }) });
}

// A text with each mention as a bare `@`: the board writes a typed `@ada` that
// names one actor as `@[their id]`, so a post and the message it became differ there.
const unmentioned = (text: unknown): string => String(text || '').replace(/@(\[[^\]\s]*\]|[\w./-]*)/g, '@');

// My post on its way that this message is. The board's message carries the post's own key as its
// id, so that is the match; a post still in flight is also matched by its words (the feed can bring
// the message before the board answers, with a mention rewritten), whichever comes first.
function dropLanded(state: ChatState, m: Message): ChatState {
  if (!state.pending.length || !state.me || !m.by || m.by.actor !== state.me.actor) return state;
  const said = unmentioned(m.text);
  let i = state.pending.findIndex((p) => p.key === m.id);
  if (i < 0) i = state.pending.findIndex((p) => (p.state === 'sending' || p.state === 'unknown') && p.channel === m.channel && (p.re || null) === (m.replyTo || m.re || null) && unmentioned(p.text) === said);
  if (i < 0) return state;
  return Object.assign({}, state, { pending: state.pending.filter((_, j) => j !== i) });
}

// One pending post moved by an event of its machine, or the state unchanged when the machine refuses
// the pair (a second tap, a late event for a post that is gone).
function moved(state: ChatState, key: string, event: OutboxEvent, change: Partial<PendingPost> = {}): ChatState {
  const i = state.pending.findIndex((p) => p.key === key);
  const post = state.pending[i];
  if (!post) return state;
  const to = moveOf(post.state, event);
  if (!to) return state;
  const pending = state.pending.slice();
  pending[i] = { ...post, ...change, state: to };
  return Object.assign({}, state, { pending });
}

// Something that belongs to another board than the one shown is not applied to this one.
const otherBoard = (state: ChatState, a: { board?: string | null }): boolean => a.board !== undefined && a.board !== state.board;

const isAttachment = (f: unknown): f is Attachment => !!f && typeof f === 'object' && typeof (f as { id?: unknown }).id === 'string';

// A pending post as storage gave it back: only what a post is made of, and never "in flight" (the
// request that was is gone with the page).
const isLabels = (v: unknown): v is Labels => !!v && typeof v === 'object' && Object.values(v).every((x) => typeof x === 'string');

function restored(value: unknown): PendingPost | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>; // storage's own words: every field is checked below
  if (typeof raw.key !== 'string' || !raw.key || typeof raw.channel !== 'string' || !raw.channel) return null;
  return {
    key: raw.key,
    channel: raw.channel,
    re: typeof raw.re === 'string' && raw.re ? raw.re : null,
    text: typeof raw.text === 'string' ? raw.text : '',
    attachments: Array.isArray(raw.attachments) ? raw.attachments.filter(isAttachment) : [],
    ...(isLabels(raw.labels) ? { labels: raw.labels } : {}),
    createdAt: typeof raw.createdAt === 'string' && Number.isFinite(Date.parse(raw.createdAt)) ? raw.createdAt : new Date(0).toISOString(),
    state: raw.state === 'failed' ? 'failed' : 'unknown',
    failed: raw.state === 'failed' && typeof raw.failed === 'string' ? raw.failed : null,
    tries: typeof raw.tries === 'number' && Number.isInteger(raw.tries) ? raw.tries : 0,
  };
}

// One view arriving by itself (an event, or the answer to my own post): merged,
// placed in its thread or its channel, and counted where it is new.
function arrive(state: ChatState, view: Message | null | undefined, { live = false }: { live?: boolean } = {}): ChatState {
  if (!view || view.id === undefined || view.id === null) return state;
  const before = state.messages[view.id];
  const { messages, fresh } = merge(state.messages, [view]);
  if (messages === state.messages) return state; // an older view of what is known
  let s = Object.assign({}, state, { messages });
  const m = messages[view.id];
  if (!m) return s;
  const isNew = fresh.length > 0;
  s = dropLanded(s, m);
  // A message posted just now is one more in its channel (a channel's first makes it).
  const ch = s.channels[m.channel];
  if (!ch) s = withChannel(s, m.channel, isNew && live ? { messages: 1, threads: m.re ? 0 : 1 } : {});
  else if (isNew && live && typeof ch.messages === 'number') {
    s = withChannel(s, m.channel, { messages: ch.messages + 1, ...(!m.re && typeof ch.threads === 'number' ? { threads: ch.threads + 1 } : {}) });
  }
  // What I wrote myself I have seen, wherever I wrote it from.
  if (isNew && live && s.seen !== null && isMine(s, m) && typeof s.channels[m.channel]?.messages === 'number') {
    s = Object.assign({}, s, { seen: Object.assign({}, s.seen, { [m.channel]: (s.seen[m.channel] || 0) + 1 }) });
  }
  if (!m.re) {
    if (!s.summaries[m.id]) s = Object.assign({}, s, { summaries: Object.assign({}, s.summaries, { [m.id]: { replies: 0, last: null } }) });
    return listed(s, m.channel, m.id, { posted: isNew && live });
  }
  s = indexReplies(s, [m]);
  const sum = s.summaries[m.re];
  const root = s.messages[m.re];
  // A reply in a thread this browser has not got: its summary is read (the provider's job).
  if (!root || !sum) return Object.assign({}, s, { stale: Object.assign({}, s.stale, { [m.re]: true }) });
  s = listed(s, m.channel, m.re);
  const lastAt = sum.last ? at(s.messages[sum.last]) : 0;
  if (isNew && !m.deleted && at(m) >= lastAt && sum.last !== m.id) {
    // Newer than the newest reply the summary knew: one more, and the newest now.
    s = Object.assign({}, s, { summaries: Object.assign({}, s.summaries, { [m.re]: { replies: sum.replies + 1, last: m.id } }) });
  } else if (m.deleted && (!before || !before.deleted)) {
    // A reply gone. Known and counted: one fewer. Not known before: whether the
    // summary counted it cannot be told from here, so it is read again.
    if (before) {
      const rest = (s.replies[m.re]?.ids ?? []).filter((id) => id !== m.id && s.messages[id] && !s.messages[id]?.deleted);
      s = Object.assign({}, s, { summaries: Object.assign({}, s.summaries, { [m.re]: { replies: Math.max(0, sum.replies - 1), last: sum.last === m.id ? rest.at(-1) || null : sum.last } }) });
    } else s = Object.assign({}, s, { stale: Object.assign({}, s.stale, { [m.re]: true }) });
  }
  return s;
}

// Thread summaries as the board answers them: [{message, replies, last}].
// The threads of a read that are there at all.
const threadsIn = (threads: Threads): BoardThread[] => (threads || []).filter((t): t is BoardThread => !!t && !!t.message);

function takeSummaries(state: ChatState, threads: Threads): ChatState {
  const views: Message[] = [];
  for (const t of threads || []) {
    if (!t || !t.message) continue;
    views.push(t.message);
    if (t.last) views.push(t.last);
  }
  const { messages } = merge(state.messages, views);
  const summaries = Object.assign({}, state.summaries);
  const stale = Object.assign({}, state.stale);
  for (const t of threads || []) {
    if (!t || !t.message) continue;
    const loaded = state.replies[t.message.id]?.loaded;
    // A thread read in full knows its own count; the board's is for the rest. A read never moves a
    // summary back to an older view: one that crossed a live event on the way keeps the event's count.
    const known = summaries[t.message.id];
    const knownLast = known && known.last ? messages[known.last] : null;
    const older = !!(knownLast && t.last && at(t.last) < at(knownLast));
    if (!loaded && !older) summaries[t.message.id] = { replies: Number(t.replies) || 0, last: t.last ? t.last.id : null };
    delete stale[t.message.id];
  }
  return indexReplies(Object.assign({}, state, { messages, summaries, stale }), views);
}

function agentRow(a: WorkspaceAgent): AgentRow {
  const info: NonNullable<WorkspaceAgent['info']> = a.info || {};
  return {
    id: a.id,
    member: a.id,
    state: !a.online ? 'offline' : info.working ? 'working' : 'active',
    auth: info.auth || 'unknown',
    harness: info.harness || null,
    copies: info.copies || null,
    task: info.task || '',
    pod: info.pod || null,
    card: a.card || null,
    last_seen: a.last_seen || null,
    repos: a.repos || {},
  };
}

function onEvent(state: ChatState, ev: BoardEvent | null | undefined): ChatState {
  if (!ev) return state;
  let s = state;
  if (ev.actor && ev.actor.id && !s.actors[ev.actor.id]) s = Object.assign({}, s, { actors: Object.assign({}, s.actors, { [ev.actor.id]: ev.actor }) });
  if (ev.type === 'channel.created' && ev.payload && ev.payload.channel) return withChannel(s, ev.payload.channel);
  if (!ev.message) return s;
  return arrive(s, ev.message, { live: ev.type === 'message.posted' });
}

function reduce(state: ChatState, a: Action): ChatState {
  switch (a.type) {
    case 'me':
      return Object.assign({}, state, { me: a.me });
    case 'boards':
      return Object.assign({}, state, { boards: (a.list || []).slice().sort((x, y) => x.name.localeCompare(y.name)) });
    case 'boardAdded': {
      const rest = (state.boards || []).filter((b) => b.name !== a.board.name);
      return Object.assign({}, state, { boards: rest.concat(a.board).sort((x, y) => x.name.localeCompare(y.name)) });
    }
    // Another board: nothing of the one before stays.
    case 'board':
      return a.name === state.board ? state : Object.assign({}, state, boardState(), { board: a.name });
    case 'channels': {
      // What the board lists, plus a channel made or written in here since it was read.
      const channels: Record<string, ChannelInfo> = {};
      for (const c of a.list || []) channels[c.path] = Object.assign({}, state.channels[c.path], c);
      for (const [path, c] of Object.entries(state.channels)) if (!channels[path] && (c.local || (state.lists[path] && state.lists[path].ids.length))) channels[path] = c;
      // The first look at a board in this browser: what is there is not news.
      let seen: Record<string, number> | null = state.seen;
      if (seen === null) {
        seen = {};
        for (const c of Object.values(channels)) if (typeof c.messages === 'number') seen[c.path] = c.messages;
      }
      return Object.assign({}, state, { channels, channelsLoaded: true, seen });
    }
    case 'channel':
      return withChannel(state, a.path, state.channels[a.path] ? null : { local: true, messages: 0, threads: 0 });
    case 'actors': {
      const actors = Object.assign({}, state.actors);
      for (const x of a.list || []) if (x && x.id) actors[x.id] = x;
      return Object.assign({}, state, { actors });
    }
    // A page of a channel's threads, added to what is listed: the newest (read
    // on opening, and again after a reconnect) or an older one. `next` is the
    // cursor of the page before it, null when there is none.
    case 'threads': {
      const s = takeSummaries(state, a.threads);
      const prev: ChannelList = s.lists[a.channel] || { ids: [], older: null, loaded: false };
      const got = threadsIn(a.threads).map((t) => t.message.id);
      const ids = [...new Set(prev.ids.concat(got))];
      // Only the page that reaches furthest back says whether there is more behind it.
      const older = a.older || !prev.loaded ? a.next || null : prev.older;
      return Object.assign({}, s, { lists: Object.assign({}, s.lists, { [a.channel]: { ids, older, loaded: true, epoch: s.baseline } }) });
    }
    // Summaries read by themselves (a thread an event named, the ones that mention me).
    case 'summaries': {
      let s = takeSummaries(state, a.threads);
      for (const t of a.threads || []) if (t && t.message) s = listed(s, t.message.channel, t.message.id);
      // A thread asked for that is not there any more is not asked for again.
      if (a.asked) {
        const stale = Object.assign({}, s.stale);
        for (const id of a.asked) delete stale[id];
        s = Object.assign({}, s, { stale });
      }
      return s;
    }
    case 'mentions': {
      const s = takeSummaries(state, a.threads);
      const ids = threadsIn(a.threads).map((t) => t.message.id);
      return Object.assign({}, s, { mentions: { ids, loaded: true }, since: s.since === null && a.now ? a.now : s.since });
    }
    // Messages by themselves: a channel's newest across its threads, or the questions waiting.
    case 'page': {
      const { messages } = merge(state.messages, a.messages || []);
      return indexReplies(Object.assign({}, state, { messages }), a.messages || []);
    }
    // A thread read: its root and its replies. A read that came back full (`a.full`: the board gives the
    // newest 500) may have left older ones, so the thread says it has `more` until they are read, and
    // the count the board gave stays the count (the 500 in hand are not all there is).
    case 'thread': {
      if (!a.message) return state;
      const views: Views = [a.message, ...(a.replies || [])];
      const { messages } = merge(state.messages, views);
      let s = indexReplies(Object.assign({}, state, { messages }), views);
      const root = a.message.id;
      const prev = state.replies[root];
      const ids = s.replies[root] ? s.replies[root].ids : [];
      const alive = ids.filter((id) => messages[id] && !messages[id].deleted);
      // The older ones, once all read, stay read: a later newest-500 read does not bring `more` back.
      const walked = !!(prev && prev.walked);
      const more = !!a.full && !walked;
      const known = state.summaries[root];
      s = Object.assign({}, s, {
        replies: Object.assign({}, s.replies, { [root]: { ids, loaded: true, more, walked } }),
        summaries: Object.assign({}, s.summaries, {
          [root]: { replies: more ? Math.max(alive.length, known ? known.replies : 0) : alive.length, last: alive.at(-1) || null },
        }),
      });
      return listed(withChannel(s, a.message.channel), a.message.channel, root);
    }
    // The older replies of a long thread, read from its start (src/thread-pages.ts). `complete`: nothing is
    // left between them and the ones already here, so the count is the thread's own again.
    case 'olderReplies': {
      const t = state.replies[a.root];
      if (!t) return state;
      const { messages } = merge(state.messages, a.replies || []);
      let s = indexReplies(Object.assign({}, state, { messages }), a.replies || []);
      const cur = s.replies[a.root];
      if (!cur) return s;
      const ids = cur.ids;
      const alive = ids.filter((id) => messages[id] && !messages[id].deleted);
      s = Object.assign({}, s, {
        replies: Object.assign({}, s.replies, { [a.root]: Object.assign({}, cur, { more: !a.complete, walked: !!a.complete || !!cur.walked }) }),
      });
      if (a.complete) s.summaries = Object.assign({}, s.summaries, { [a.root]: { replies: alive.length, last: alive.at(-1) || null } });
      return s;
    }
    // The person pressed send (a new post), or Retry (the same key again: the board answers a repeated
    // key with the message it already holds, so a retry can never post twice).
    case 'sending': {
      if (otherBoard(state, a)) return state;
      const known = state.pending.find((p) => p.key === a.key);
      if (known) return moved(state, a.key, 'retry', { failed: null, tries: known.tries + 1 });
      const post: PendingPost = { key: a.key, channel: a.channel, re: a.re || null, text: a.text, attachments: a.attachments || [], ...(a.labels ? { labels: a.labels } : {}), createdAt: new Date(a.now).toISOString(), state: 'sending', failed: null, tries: 0 };
      return Object.assign({}, state, { pending: state.pending.concat(post) });
    }
    case 'sent': {
      if (otherBoard(state, a)) return state;
      // The board answered (or a read by the key found it): whatever the post was doing, it landed.
      const s = state.pending.some((p) => p.key === a.key) ? Object.assign({}, state, { pending: state.pending.filter((p) => p.key !== a.key) }) : state;
      return arrive(s, a.message, { live: true });
    }
    // Refused for good: nothing landed.
    case 'sendRefused':
      return otherBoard(state, a) ? state : moved(state, a.key, 'refused', { failed: a.error || 'not sent' });
    // No usable answer: it may have landed. Say so, and let the feed or a read by the key settle it.
    case 'sendLost':
      return otherBoard(state, a) ? state : moved(state, a.key, 'lost', { failed: null });
    // A sign-in code of mine is with the gateway: the question says "sent" whatever happens to the reply.
    case 'loginHanded':
      return state.handed[a.ask] ? state : Object.assign({}, state, { handed: Object.assign({}, state.handed, { [a.ask]: true }) });
    case 'discard':
      if (!state.pending.some((p) => p.key === a.key)) return state;
      return moved(state, a.key, 'discard') === state ? state : Object.assign({}, state, { pending: state.pending.filter((p) => p.key !== a.key) });
    // What this tab kept of this board's unsent posts (src/outbox.ts), read when the board opens.
    case 'outbox': {
      if (otherBoard(state, a)) return state;
      const have = new Set(state.pending.map((p) => p.key));
      const items = (a.items || []).map(restored).filter((p): p is PendingPost => p !== null && !have.has(p.key) && !state.messages[p.key]);
      return items.length ? Object.assign({}, state, { pending: state.pending.concat(items) }) : state;
    }
    case 'event':
      return onEvent(state, a.event);
    case 'events': // a batch, applied in order
      return a.events.reduce((st, ev) => onEvent(st, ev), state);
    // What I just did, shown before the board says so; the view its event brings replaces it.
    case 'patch': {
      const m = state.messages[a.id];
      if (!m) return state;
      return Object.assign({}, state, { messages: Object.assign({}, state.messages, { [a.id]: Object.assign({}, m, a.change) }) });
    }
    case 'agents': {
      const agents: Record<string, AgentRow> = {};
      for (const x of a.list || []) if (x && x.id) agents[x.id] = agentRow(x);
      return Object.assign({}, state, { agents });
    }
    // What this browser remembers of the board (the provider reads it from storage).
    case 'seen':
      return Object.assign({}, state, { seen: a.seen || null, since: a.since === undefined ? state.since : a.since, threadsSeen: a.threads || {} });
    // The feed began again from now: what is listed or read in full may lack what came in the gap. It stays
    // on screen until it is read again; until then it is not "looked at" (src/chat-store.ts `listCurrent`).
    case 'baseline': {
      const replies: Record<string, ReplyList> = {};
      for (const [root, t] of Object.entries(state.replies)) replies[root] = t.loaded ? Object.assign({}, t, { loaded: false }) : t;
      return Object.assign({}, state, { baseline: state.baseline + 1, replies });
    }
    case 'markSeen': {
      // Only a channel whose threads were read since the last baseline was looked at: counting what the
      // board says against a list that predates it would clear the mark for messages never shown.
      if (!listCurrent(state, a.channel)) return state;
      const c = state.channels[a.channel];
      const n = c && typeof c.messages === 'number' ? c.messages : null;
      if (n === null || state.seen === null || state.seen[a.channel] === n) return state;
      return Object.assign({}, state, { seen: Object.assign({}, state.seen, { [a.channel]: n }) });
    }
    // I read a thread up to its newest message.
    case 'threadSeen': {
      const upTo = activityOf(state, a.root);
      if (!upTo || (state.threadsSeen[a.root] || 0) >= upTo) return state;
      return Object.assign({}, state, { threadsSeen: Object.assign({}, state.threadsSeen, { [a.root]: upTo }) });
    }
    default:
      return state;
  }
}

// ---- what the screens read --------------------------------------------------

/** Was the channel's list read since the feed last began a new baseline? */
function listCurrent(state: ChatState, channel: string): boolean {
  const l = state.lists[channel];
  return !!l && l.loaded && l.epoch === state.baseline;
}

/** The workspace's row for an agent, by its id or its board handle, or null. */
function agentOf(state: ChatState | null | undefined, id: Id): AgentRow | null {
  if (!state || !id || !isAgent(id)) return null;
  const direct = state.agents[id];
  if (direct) return direct;
  for (const g of Object.values(state.agents)) if (sameHandle(g.id, id)) return g;
  return null;
}

// The coding agents a pod answers with, as a person calls them. An agent reports which it is
// (`info.harness`), and a sign-in card says which it is for (`login.provider`), in these words.
const HARNESS_NAMES: Readonly<Record<string, string | undefined>> = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
// The order a pod's agents are listed in, whatever their ids sort to (one pod's agents stay together).
const HARNESS_ORDER = ['claude', 'codex', 'antigravity'];

/** `claude` -> 'Claude Code'; null for what is not one of the three. */
const harnessName = (harness: Id): string | null => HARNESS_NAMES[String(harness || '')] || null;

/**
 * What a post that came in from outside is signed with: a hook writes as the profile `hook-<name>` of whoever made
 * it (apps/gateway/src/hooks.js), and nothing runs on anybody's computer. `ada/hook-release-checks` -> 'Release checks'.
 */
function hookNameOf(id: Id): string | null {
  const name = /^hook-(.+)$/.exec(handleOf(id).split('/')[1] ?? '')?.[1]?.replaceAll('-', ' ');
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : null;
}

/**
 * What someone is called on screen. A person is their login; an agent is the
 * name in its description (apps/gateway/src/card.js: its `name` field), else
 * the coding agent it says it is (a pod can answer with several, each its own agent), else
 * its label. The id itself stays the identity -- in @mentions -- and never changes.
 */
function nameOf(state: ChatState | null | undefined, id: Id): string {
  if (!isAgent(id)) return String(id || '');
  const g = agentOf(state, id);
  return (g && g.card && g.card.name) || (g && harnessName(g.harness)) || hookNameOf(id) || handleOf(id).split('/')[1] || String(id);
}

/** Whose an agent is, from where I stand: 'your computer' or "ada's computer" (where it runs). `me` is my login. */
function whoseOf(id: Id, me: Id): string {
  const owner = ownerOf(id);
  return owner.toLowerCase() === String(me || '').toLowerCase() ? 'your computer' : `${owner}'s computer`;
}

/** The address an agent's work can be seen at, when its computer has one. */
function previewOf(state: ChatState, id: Id): string | null {
  const pod: { project?: string; hostname?: unknown } | null | undefined = agentOf(state, id)?.pod;
  return pod && typeof pod.hostname === 'string' && pod.hostname ? pod.hostname : null;
}

/** An agent's card summary ({name, description, iconUrl, version}), or null. */
function cardOf(state: ChatState | null | undefined, id: Id): AgentRow['card'] {
  const g = agentOf(state, id);
  return (g && g.card) || null;
}

function agentState(state: ChatState | null | undefined, id: Id): AgentState {
  const g = agentOf(state, id);
  return g ? g.state : 'offline';
}

/** The coding agent an agent of the board is (`claude`, `codex`, `antigravity`), or null when it has not said. */
const harnessOf = (state: ChatState, id: Id): string | null => agentOf(state, id)?.harness ?? null;

/** Whether a pod's agent is signed in to its harness: ok | needed | signing-in | unknown. */
function agentAuth(state: ChatState | null | undefined, id: Id): string {
  const g = agentOf(state, id);
  return (g && g.auth) || 'unknown';
}

const loginOfMe = (state: ChatState): string | null => (state.me ? state.me.login : null);

/** Who wrote a message, as a handle: `ada`, or `ada/pod` for an agent. */
function authorOf(m: Message | null | undefined): string {
  if (m && m.author && m.author.handle) return m.author.handle;
  return m && m.by ? handleOfActor(m.by.actor) : '';
}

/** Did I write it, in person (never one of my agents)? */
const isMine = (state: ChatState, m: Message | null | undefined): boolean => !!(state.me && m && m.by && m.by.actor === state.me.actor);
/**
 * Is it by an agent the workspace lists (of anyone's pod)? A profile is not enough: a board's own
 * frontend writes under its person's principal with a profile too, and what it writes is a stranger's.
 */
function isKnownAgent(state: ChatState, m: Message | null | undefined): boolean {
  return !!(m && m.by && m.by.profile && agentOf(state, authorOf(m)));
}
/** Is it by one of MY agents: my principal, and an agent my pod lists under that profile? */
const isMyAgents = (state: ChatState, m: Message | null | undefined): boolean => !!(state.me && m && m.by && m.by.principal === state.me.principal && isKnownAgent(state, m));

/** A channel's title: `#team`, or for an agent's own channel who it is ("Claude Code · your computer"). */
function titleOf(state: ChatState, path: string): string {
  const agent = channelAgent(path);
  if (agent) return `${nameOf(state, agent)} · ${whoseOf(agent, loginOfMe(state))}`;
  return `#${path}`;
}

/** How many messages a channel got since I last looked (0 when the board does not count them). */
function unreadOf(state: ChatState, path: string): number {
  const c = state.channels[path];
  if (!c || typeof c.messages !== 'number' || state.seen === null) return 0;
  return Math.max(0, c.messages - (state.seen[path] || 0));
}

// The pod an agent reports it runs in (`info.pod.project`, its compose project), '' when it reports none.
const podName = (g: AgentRow): string => String((g.pod && g.pod.project) || '');
const harnessRank = (g: AgentRow): number => {
  const i = g.harness === null ? -1 : HARNESS_ORDER.indexOf(g.harness);
  return i < 0 ? HARNESS_ORDER.length : i;
};

/** The order agents of one person are listed in, whatever they do at the moment. */
const byHarness = (a: AgentRow, b: AgentRow): number => harnessRank(a) - harnessRank(b) || a.id.localeCompare(b.id);

// The channel list: my agents (each opens its own channel), the channels, and
// other people's agents' channels apart.
function sidebar(state: ChatState): SidebarLists {
  const me = loginOfMe(state);
  const mine = (id: string): boolean => !!me && ownerOf(id).toLowerCase() === me.toLowerCase();
  const myAgents = Object.values(state.agents)
    .filter((g) => isAgent(g.id) && mine(g.id))
    .sort((a, b) => podName(a).localeCompare(podName(b)) || byHarness(a, b));
  const all = Object.values(state.channels).sort((a, b) => a.path.localeCompare(b.path));
  const channels = all.filter((c) => !c.path.startsWith('agents/'));
  const agentChannels = all.filter((c) => {
    const agent = channelAgent(c.path);
    return !!agent && !mine(agent);
  });
  return { myAgents, channels, agentChannels };
}

/**
 * Everyone I can @mention, as handles: people first, then agents. Whoever has
 * written on this board, and (`agents`, on the board the pods' agents answer
 * on) every agent of the workspace and its owner.
 */
function mentionable(state: ChatState, { agents = true }: { agents?: boolean } = {}): string[] {
  const me = state.me ? state.me.handle.toLowerCase() : '';
  const set = new Map<string, string>();
  const add = (h: Id): void => {
    const handle = String(h || '');
    if (handle && handle.toLowerCase() !== me && !set.has(handle.toLowerCase())) set.set(handle.toLowerCase(), handle);
  };
  for (const x of Object.values(state.actors)) if (x.handle && (x.kind === 'person' || x.kind === 'agent')) add(x.handle);
  for (const g of agents ? Object.values(state.agents) : []) {
    add(ownerOf(g.id).toLowerCase());
    if (isAgent(g.id)) add(handleOf(g.id));
  }
  return [...set.values()].sort((a, b) => Number(isAgent(a)) - Number(isAgent(b)) || a.localeCompare(b));
}

/** Does this text mention me (or, with `agents`, one of my agents), outside what a handle merely starts? */
function mentionsMe(state: ChatState, text: Id, { agents = false }: { agents?: boolean } = {}): boolean {
  if (!state.me || !text) return false;
  const esc = (s: string): string => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const who: [string, string][] = [[state.me.handle, state.me.actor]];
  if (agents) for (const g of Object.values(state.agents)) if (isAgent(g.id) && sameHandle(ownerOf(g.id), state.me.handle)) who.push([handleOf(g.id), actorOf(g.id)]);
  return who.some(([handle, actor]) => new RegExp(`(^|[^A-Za-z0-9_@/.-])(?:@${esc(handle)}(?![A-Za-z0-9_/-])|@\\[${esc(actor)}\\])`, 'i').test(String(text)));
}

// ---- runs and asks, derived from labels -------------------------------------------

const isRun = (m: Message | null | undefined): boolean => labelsOf(m).run !== undefined;
const isAsk = (m: Message | null | undefined): boolean => labelsOf(m).ask !== undefined;
const isPart = (m: Message | null | undefined): boolean => labelsOf(m)['run.part'] !== undefined;

/** The replies of a thread, as messages, oldest first. */
function repliesOf(state: ChatState, root: Id): Message[] {
  const t = root ? state.replies[root] : undefined;
  return t ? t.ids.map((id) => state.messages[id]).filter((m): m is Message => !!m) : [];
}

/** The first link in a text (an agent's sign-in page), or null. */
function firstLink(text: unknown): string | null {
  const m = /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/.exec(String(text || ''));
  return m ? m[0] : null;
}

// What the run's own card observes (src/run-card.machine.ts folds it into a state). Two cards read
// each other -- a run's questions are expired when the run is not working, a run is waiting on me
// when a question is -- so what a question needs of its run is only this, never its questions' cards.
/** What a run card observes of its thread, with the pieces it was read from. */
interface RunObs extends RunCardObservation {
  all: Message[];
  parts: Message[];
  asks: Message[];
  label: string | undefined;
  quiet: boolean;
  stopping: boolean;
  gap: boolean;
}

const askFresh = (m: Message, now: number): boolean => now - at(m) <= (labelsOf(m)['ask.from'] ? GUEST_FRESH_MS : ASK_FRESH_MS);

function runObs(state: ChatState, m: Message, now: number): RunObs {
  const all = repliesOf(state, m.re);
  const mine = (r: Message): boolean => r.replyTo === m.id && !r.deleted;
  const parts = all.filter((r) => isPart(r) && mine(r));
  const asks = all.filter((r) => isAsk(r) && mine(r));
  const label = labelsOf(m).run;
  const g = agentOf(state, authorOf(m));
  const offline = !!g && g.state === 'offline';
  const stamp = (x: Message): number => Math.max(at(x), x && x.editedAt ? Date.parse(x.editedAt) || 0 : 0);
  const lastActivity = Math.max(stamp(m), ...parts.map(stamp), ...asks.map(stamp));
  // A question that waits for its owner is the agent waiting, not the agent gone.
  const waiting = asks.some((a) => labelsOf(a).answer === undefined && askFresh(a, now));
  const quiet = label === 'running' && ((offline && now - lastActivity > RUN_GONE_MS) || (!waiting && now - lastActivity > RUN_QUIET_MS));
  const stopping = all.some((r) => mine(r) && isMine(state, r) && labelsOf(r).answer === 'cancel');
  // The parts are numbered from 1: a number missing below the highest is part of the answer not here.
  const numbers = new Set(parts.map((p) => Number(labelsOf(p)['run.part'])).filter(Number.isInteger));
  const top = Math.max(0, ...numbers);
  let gap = false;
  for (let n = 1; n <= top; n += 1) if (!numbers.has(n)) gap = true;
  return { all, parts, asks, label, quiet, stopping, gap };
}

/**
 * A question as its card reads it: what it asks, where it stands (`card`: pending, answering,
 * answered, expired or foreign: src/run-card.machine.ts), and whether I am the one who may answer.
 * Only the agent's owner in person answers: `mine` is "this is an agent of MY pod".
 */
function askOf(state: ChatState, m: Message, now: number = Date.now()): AskView {
  const labels = labelsOf(m);
  const mine = isMyAgents(state, m);
  const known = isKnownAgent(state, m);
  // My answer on its way: posted, and the agent has not marked the question yet.
  const posted = mine && repliesOf(state, m.re).some((r) => r.replyTo === m.id && isMine(state, r) && labelsOf(r).answer !== undefined && !r.deleted);
  const handed = !!state.handed[m.id];
  // Past its window, or its run is over without marking it (the agent was stopped, or is gone).
  const run = m.replyTo ? state.messages[m.replyTo] : null;
  const runState = run && isRun(run) ? runCardState(runObs(state, run, now)) : 'running';
  const stale = !askFresh(m, now) || (runState !== 'running' && runState !== 'stopping');
  const card = askCardState({ mine, answer: labels.answer === undefined ? null : labels.answer, posted: posted || handed, stale });
  return {
    id: m.id,
    message: m,
    kind: labels.ask === 'login' ? 'login' : 'permission',
    card,
    answer: labels.answer || null,
    pending: labels.answer === undefined,
    sent: posted || handed,
    mine,
    known,
    owner: ownerOf(authorOf(m)),
    agent: authorOf(m),
    from: labels['ask.from'] ? handleOfActor(labels['ask.from']) : null,
    // a sign-in: what a stranger's question says is never offered as a link or a field
    provider: labels['login.provider'] || null,
    providerName: harnessName(labels['login.provider']),
    secretWanted: mine && labels['login.secret'] === 'wanted',
    url: mine && labels.ask === 'login' ? firstLink(m.text) : null,
  };
}

/**
 * A run as its card reads it: where it stands (`state`: running, stopping, stale, done, failed,
 * canceled, interrupted or truncated: src/run-card.machine.ts; `label` is what the board says), the
 * answer so far (its own text and the parts a long answer continues in), and what it asked.
 */
const askedOf = (state: ChatState, m: Message): Message | null => {
  const id = m.replyTo || m.re;
  return (id ? state.messages[id] : undefined) || null;
};

function runOf(state: ChatState, m: Message, now: number = Date.now()): RunView {
  const o = runObs(state, m, now);
  const parts = o.parts.slice().sort((a, b) => Number(labelsOf(a)['run.part']) - Number(labelsOf(b)['run.part']));
  const own = m.text === WORKING ? '' : String(m.text || '');
  const card = runCardState(o);
  return {
    id: m.id,
    message: m,
    label: o.label,
    state: card,
    running: card === 'running',
    stopping: card === 'stopping',
    partsMissing: o.gap,
    text: own + parts.map((p) => p.text).join(''),
    asks: o.asks.map((r) => askOf(state, r, now)),
    mine: isMyAgents(state, m),
    known: isKnownAgent(state, m),
    owner: ownerOf(authorOf(m)),
    agent: authorOf(m),
    // The message it answers: the one it was posted in reply to.
    asked: askedOf(state, m),
  };
}

// A reply that is a run's own bookkeeping and is drawn inside its card, not as
// a row of its own: a further part of the answer, a question hanging under a
// run that is here, and the reply that answers a question or stops a run.
function isBookkeeping(state: ChatState, m: Message): boolean {
  if (isPart(m)) return true;
  const target = m.replyTo ? state.messages[m.replyTo] : null;
  if (isAsk(m)) return !!(target && isRun(target));
  return labelsOf(m).answer !== undefined && !!target && (isAsk(target) || isRun(target));
}

/** A thread as its rows: the root, then every reply a person reads, oldest first. */
function thread(state: ChatState, root: string): Message[] {
  const r = state.messages[root];
  const list = repliesOf(state, root).filter((m) => !isBookkeeping(state, m));
  return r ? [r].concat(list) : list;
}

/** The newest run in a thread, or null. */
function latestRun(state: ChatState, root: string): Message | null {
  return repliesOf(state, root).filter((m) => isRun(m) && !m.deleted).at(-1) || null;
}

/** How many replies a thread has: the board's count, or the thread's own once it is read in full. */
function replyCount(state: ChatState, root: string): number {
  const t = state.replies[root];
  const s = state.summaries[root];
  if (t && t.loaded) {
    const own = t.ids.filter((id) => state.messages[id] && !state.messages[id].deleted).length;
    // A thread with older replies unread has more than it holds: the board's count stands.
    return t.more && s ? Math.max(own, s.replies) : own;
  }
  return s ? s.replies : 0;
}

/** Are there replies older than the ones held, not yet read (a thread longer than one read)? */
function hasOlderReplies(state: ChatState, root: string): boolean {
  const t = state.replies[root];
  return !!(t && t.loaded && t.more);
}

/** The oldest reply held of a thread, or null: where a read of the older ones must reach. */
function oldestReply(state: ChatState, root: string): string | null {
  const t = state.replies[root];
  const id = t ? t.ids.find((x) => state.messages[x]) : null;
  return id || null;
}

/** When a thread was last written in. */
function activityOf(state: ChatState, root: string): number {
  const s = state.summaries[root];
  const last = s && s.last ? state.messages[s.last] : null;
  return Math.max(at(state.messages[root]), at(last), ...repliesOf(state, root).slice(-1).map(at));
}

/**
 * A channel's threads, the one written in last at the bottom:
 * [{root, replies, last, run, at}]. A deleted root with nothing under it is gone.
 */
function threadsOf(state: ChatState, channel: string): ThreadRow[] {
  const l = state.lists[channel];
  if (!l) return [];
  const out: ThreadRow[] = [];
  for (const id of l.ids) {
    const root = state.messages[id];
    if (!root || root.re) continue;
    const replies = replyCount(state, id);
    if (root.deleted && !replies) continue;
    const s = state.summaries[id];
    const known = repliesOf(state, id).filter((m) => !m.deleted && !isBookkeeping(state, m)).at(-1) || null;
    out.push({ root, replies, last: known || (s && s.last ? state.messages[s.last] : null) || null, run: latestRun(state, id), at: activityOf(state, id) });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** Has a thread something I have not read: written after I last read it, and after this browser first looked? */
function threadUnread(state: ChatState, root: string): boolean {
  if (state.since === null) return false;
  return activityOf(state, root) > Math.max(state.since, state.threadsSeen[root] || 0);
}

/** My posts on their way in one place: a channel's new threads (`re` null) or a thread's replies. */
function pendingIn(state: ChatState, channel: string, re: string | null = null): PendingPost[] {
  return state.pending.filter((p) => p.channel === channel && (p.re || null) === (re || null));
}

/** The questions my agents asked that still wait for me, newest first. */
function waitingAsks(state: ChatState, now: number = Date.now()): AskView[] {
  const out: AskView[] = [];
  for (const m of Object.values(state.messages)) {
    if (!isAsk(m) || m.deleted) continue;
    const a = askOf(state, m, now);
    // Pending only: not answered, not mine to answer, past its window, its run over or its agent gone.
    if (a.card !== 'pending') continue;
    const g = agentOf(state, authorOf(m));
    if (g && g.state === 'offline') continue; // a stopped agent cannot act on an answer
    out.push(a);
  }
  return out.sort((a, b) => at(b.message) - at(a.message));
}

export {
  WORKING,
  ASK_FRESH_MS,
  
  
  initial,
  reduce,
  merge,
  ownerOf,
  isAgent,
  
  principalOf,
  handleOf,
  hookNameOf,
  handleOfActor,
  actorOf,
  
  agentChannel,
  channelAgent,
  boardOfWorkspace,
  meOf,
  agentOf,
  nameOf,
  harnessName,
  harnessOf,
  whoseOf,
  cardOf,
  agentState,
  agentAuth,
  authorOf,
  isMine,
  isMyAgents,
  isKnownAgent,
  listCurrent,
  titleOf,
  unreadOf,
  sidebar,
  mentionable,
  mentionsMe,
  isRun,
  isAsk,
  
  runOf,
  askOf,
  firstLink,
  
  thread,
  
  latestRun,
  previewOf,
  replyCount,
  hasOlderReplies,
  oldestReply,
  
  threadsOf,
  threadUnread,
  pendingIn,
  waitingAsks,
  byHarness,
  at,
};
