// src/chat/chat-store.ts -- the boards as the app holds them: one pure reducer.
//
// Everything that changes what a board shows is an ACTION here: the list of
// boards, a board's channels, a page of a channel's threads, a thread, a send
// (optimistic, then confirmed or failed), and every event of the board's feed
// (src/api/board-feed.ts).  The reducer never fetches; the provider
// (src/chat/chat-provider.tsx) does, and dispatches what it got.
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
// agent runner writes them (packages/coordinator/src/agent/runner.ts). A run is a reply
// labelled `run`; a long answer continues in replies labelled `run.part`; a question is a
// reply to the run labelled `ask`, and it is answered once it carries `answer`.
//
// Plain TypeScript (chat-store.test.ts).

import type {
  ActorInfo,
  Attachment,
  Board,
  BoardEvent,
  BoardThread,
  ChannelInfo,
  Labels,
  Message,
  WorkspaceAgent,
  Share,
} from "../api/answers.ts";
import { activityOf, isMine, listCurrent } from "./board-reads.ts";
import type {
  AgentRow,
  ChannelList,
  ChatState,
  Me,
  PendingPost,
  ReplyList,
  Threads,
  Views,
} from "./board-state.ts";
import { type OutboxEvent, moveOf } from "./outbox-lifecycle.ts";

/** Every way the state changes: the provider dispatches what it read, the feed brings the rest. */
export type Action =
  | { type: "me"; me: Me | null }
  | { type: "boards"; list?: Board[] | null }
  | { type: "boardAdded"; board: Board }
  | { type: "board"; name: string | null }
  | { type: "channels"; list?: ChannelInfo[] | null }
  | { type: "channel"; path: string }
  | { type: "actors"; list?: readonly (ActorInfo | null | undefined)[] | null }
  | { type: "people"; people: string[] | null }
  | { type: "shares"; shares: readonly Share[] }
  | {
      type: "threads";
      channel: string;
      threads?: Threads;
      older?: boolean;
      next?: string | null;
    }
  | { type: "summaries"; threads?: Threads; asked?: readonly string[] }
  | { type: "mentions"; threads?: Threads; now?: number }
  | { type: "page"; messages?: Views | null }
  | {
      type: "thread";
      message?: Message | null;
      replies?: Views | null;
      full?: boolean;
    }
  | {
      type: "olderReplies";
      root: string;
      replies?: Views | null;
      complete?: boolean;
    }
  | {
      type: "sending";
      board?: string | null;
      key: string;
      channel: string;
      re?: string | null;
      text: string;
      attachments?: readonly Attachment[];
      labels?: Labels;
      now: number;
    }
  | {
      type: "sent";
      board?: string | null;
      key: string | null;
      message: Message;
    }
  | {
      type: "sendRefused";
      board?: string | null;
      key: string;
      error?: string | null;
    }
  | { type: "sendLost"; board?: string | null; key: string }
  | { type: "loginHanded"; ask: string }
  | { type: "discard"; key: string }
  | { type: "outbox"; board?: string | null; items?: readonly unknown[] | null }
  | { type: "event"; event: BoardEvent | null | undefined }
  | { type: "events"; events: readonly (BoardEvent | null | undefined)[] }
  | { type: "patch"; id: string; change: Partial<Message> }
  | {
      type: "agents";
      list?: readonly (WorkspaceAgent | null | undefined)[] | null;
    }
  | {
      type: "seen";
      seen?: Record<string, number> | null;
      since?: number | null;
      threads?: Record<string, number> | null;
    }
  | { type: "baseline" }
  | { type: "markSeen"; channel: string }
  | { type: "threadSeen"; root: string };

// ---- state -----------------------------------------------------------------------

function boardState(): Omit<ChatState, "me" | "boards" | "board" | "agents"> {
  return {
    channels: {}, // path -> {path, messages?, threads?}
    channelsLoaded: false,
    actors: {}, // actor id -> {id, kind, handle, name}
    people: null, // the logins of the board's GitHub team, or null: it is for everyone here
    shares: [], // the channels another company reads
    messages: {}, // id -> the newest view known
    summaries: {}, // root id -> {replies (the board's count), last (an id or null)}
    lists: {}, // channel -> {ids: [root ids], older (the next page's cursor or null), loaded}
    replies: {}, // root id -> {ids: [reply ids, oldest first], loaded, more (older ones unread), walked (they were read)}
    stale: {}, // root id -> true: a thread whose summary must be read again
    // Posts of mine not yet on the board, each a lifecycle (src/chat/outbox-lifecycle.ts):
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

export function initial(me: Me | null = null): ChatState {
  return {
    me, // {login, principal, actor, handle} or null
    boards: null, // [{name, creator, createdAt}], null until read
    board: null, // the board shown
    agents: {}, // workspace agent id -> {id, member, state, auth, harness, card, pod, task, last_seen, repos}
    ...boardState(),
  };
}

export const at = (m: Pick<Message, "createdAt"> | null | undefined): number =>
  m && m.createdAt ? Date.parse(m.createdAt) || 0 : 0;
export const labelsOf = (
  m: Pick<Message, "labels"> | null | undefined,
): Labels => (m && m.labels) || {};

/** Takes views in, keeping the newer of each. -> {messages, fresh: the ids not known before} */
export function merge(
  known: Record<string, Message>,
  views: Views,
): { messages: Record<string, Message>; fresh: string[] } {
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

function sortedReplies(
  ids: string[],
  messages: Record<string, Message>,
): string[] {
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
    replies[v.re] = Object.assign({}, t, {
      ids: sortedReplies(t.ids.concat(v.id), state.messages),
    });
  }
  return replies === state.replies
    ? state
    : Object.assign({}, state, { replies });
}

function withChannel(
  state: ChatState,
  path: string,
  change: Partial<ChannelInfo> | null = null,
): ChatState {
  const prev = state.channels[path];
  if (prev && !change) return state;
  return Object.assign({}, state, {
    channels: Object.assign({}, state.channels, {
      [path]: { path, ...prev, ...change },
    }),
  });
}

// A thread in its channel's list. A list that is not read yet takes only a thread posted just now (`posted`):
// the read under way may have been answered before it was written, and the page that lands is added to it.
function listed(
  state: ChatState,
  channel: string,
  rootId: string,
  { posted = false }: { posted?: boolean } = {},
): ChatState {
  const l: ChannelList = state.lists[channel] || {
    ids: [],
    older: null,
    loaded: false,
  };
  if ((!l.loaded && !posted) || l.ids.includes(rootId)) return state;
  return Object.assign({}, state, {
    lists: Object.assign({}, state.lists, {
      [channel]: Object.assign({}, l, { ids: l.ids.concat(rootId) }),
    }),
  });
}

// A text with each mention as a bare `@`: the board writes a typed `@ada` that
// names one actor as `@[their id]`, so a post and the message it became differ there.
const unmentioned = (text: unknown): string =>
  String(text || "").replace(/@(\[[^\]\s]*\]|[\w./-]*)/g, "@");

// My post on its way that this message is. The board's message carries the post's own key as its
// id, so that is the match; a post still in flight is also matched by its words (the feed can bring
// the message before the board answers, with a mention rewritten), whichever comes first.
function dropLanded(state: ChatState, m: Message): ChatState {
  if (
    !state.pending.length ||
    !state.me ||
    !m.by ||
    m.by.actor !== state.me.actor
  )
    return state;
  const said = unmentioned(m.text);
  let i = state.pending.findIndex((p) => p.key === m.id);
  if (i < 0)
    i = state.pending.findIndex(
      (p) =>
        (p.state === "sending" || p.state === "unknown") &&
        p.channel === m.channel &&
        (p.re || null) === (m.replyTo || m.re || null) &&
        unmentioned(p.text) === said,
    );
  if (i < 0) return state;
  return Object.assign({}, state, {
    pending: state.pending.filter((_, j) => j !== i),
  });
}

// One pending post moved by an event of its lifecycle, or the state unchanged when the lifecycle refuses
// the pair (a second tap, a late event for a post that is gone).
function moved(
  state: ChatState,
  key: string,
  event: OutboxEvent,
  change: Partial<PendingPost> = {},
): ChatState {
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
const otherBoard = (state: ChatState, a: { board?: string | null }): boolean =>
  a.board !== undefined && a.board !== state.board;

const isAttachment = (f: unknown): f is Attachment =>
  !!f &&
  typeof f === "object" &&
  typeof (f as { id?: unknown }).id === "string";

// A pending post as storage gave it back: only what a post is made of, and never "in flight" (the
// request that was is gone with the page).
const isLabels = (v: unknown): v is Labels =>
  !!v &&
  typeof v === "object" &&
  Object.values(v).every((x) => typeof x === "string");

function restored(value: unknown): PendingPost | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>; // storage's own words: every field is checked below
  if (
    typeof raw.key !== "string" ||
    !raw.key ||
    typeof raw.channel !== "string" ||
    !raw.channel
  )
    return null;
  return {
    key: raw.key,
    channel: raw.channel,
    re: typeof raw.re === "string" && raw.re ? raw.re : null,
    text: typeof raw.text === "string" ? raw.text : "",
    attachments: Array.isArray(raw.attachments)
      ? raw.attachments.filter(isAttachment)
      : [],
    ...(isLabels(raw.labels) ? { labels: raw.labels } : {}),
    createdAt:
      typeof raw.createdAt === "string" &&
      Number.isFinite(Date.parse(raw.createdAt))
        ? raw.createdAt
        : new Date(0).toISOString(),
    state: raw.state === "failed" ? "failed" : "unknown",
    failed:
      raw.state === "failed" && typeof raw.failed === "string"
        ? raw.failed
        : null,
    tries:
      typeof raw.tries === "number" && Number.isInteger(raw.tries)
        ? raw.tries
        : 0,
  };
}

// One view arriving by itself (an event, or the answer to my own post): merged,
// placed in its thread or its channel, and counted where it is new.
function arrive(
  state: ChatState,
  view: Message | null | undefined,
  { live = false }: { live?: boolean } = {},
): ChatState {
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
  if (!ch)
    s = withChannel(
      s,
      m.channel,
      isNew && live ? { messages: 1, threads: m.re ? 0 : 1 } : {},
    );
  else if (isNew && live && typeof ch.messages === "number") {
    s = withChannel(s, m.channel, {
      messages: ch.messages + 1,
      ...(!m.re && typeof ch.threads === "number"
        ? { threads: ch.threads + 1 }
        : {}),
    });
  }
  // What I wrote myself I have seen, wherever I wrote it from.
  if (
    isNew &&
    live &&
    s.seen !== null &&
    isMine(s, m) &&
    typeof s.channels[m.channel]?.messages === "number"
  ) {
    s = Object.assign({}, s, {
      seen: Object.assign({}, s.seen, {
        [m.channel]: (s.seen[m.channel] || 0) + 1,
      }),
    });
  }
  if (!m.re) {
    if (!s.summaries[m.id])
      s = Object.assign({}, s, {
        summaries: Object.assign({}, s.summaries, {
          [m.id]: { replies: 0, last: null },
        }),
      });
    return listed(s, m.channel, m.id, { posted: isNew && live });
  }
  s = indexReplies(s, [m]);
  const sum = s.summaries[m.re];
  const root = s.messages[m.re];
  // A reply in a thread this browser has not got: its summary is read (the provider's job).
  if (!root || !sum)
    return Object.assign({}, s, {
      stale: Object.assign({}, s.stale, { [m.re]: true }),
    });
  s = listed(s, m.channel, m.re);
  const lastAt = sum.last ? at(s.messages[sum.last]) : 0;
  if (isNew && !m.deleted && at(m) >= lastAt && sum.last !== m.id) {
    // Newer than the newest reply the summary knew: one more, and the newest now.
    s = Object.assign({}, s, {
      summaries: Object.assign({}, s.summaries, {
        [m.re]: { replies: sum.replies + 1, last: m.id },
      }),
    });
  } else if (m.deleted && (!before || !before.deleted)) {
    // A reply gone. Known and counted: one fewer. Not known before: whether the
    // summary counted it cannot be told from here, so it is read again.
    if (before) {
      const rest = (s.replies[m.re]?.ids ?? []).filter(
        (id) => id !== m.id && s.messages[id] && !s.messages[id]?.deleted,
      );
      s = Object.assign({}, s, {
        summaries: Object.assign({}, s.summaries, {
          [m.re]: {
            replies: Math.max(0, sum.replies - 1),
            last: sum.last === m.id ? rest.at(-1) || null : sum.last,
          },
        }),
      });
    } else
      s = Object.assign({}, s, {
        stale: Object.assign({}, s.stale, { [m.re]: true }),
      });
  }
  return s;
}

// Thread summaries as the board answers them: [{message, replies, last}].
// The threads of a read that are there at all.
const threadsIn = (threads: Threads): BoardThread[] =>
  (threads || []).filter((t): t is BoardThread => !!t && !!t.message);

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
    if (!loaded && !older)
      summaries[t.message.id] = {
        replies: Number(t.replies) || 0,
        last: t.last ? t.last.id : null,
      };
    delete stale[t.message.id];
  }
  return indexReplies(
    Object.assign({}, state, { messages, summaries, stale }),
    views,
  );
}

function agentRow(a: WorkspaceAgent): AgentRow {
  const info: NonNullable<WorkspaceAgent["info"]> = a.info || {};
  return {
    id: a.id,
    member: a.id,
    state: !a.online ? "offline" : info.working ? "working" : "active",
    auth: info.auth || "unknown",
    harness: info.harness || null,
    copies: info.copies || null,
    models: info.models?.offered?.length ? info.models : null,
    task: info.task || "",
    pod: info.pod || null,
    trial: info.trial || null,
    card: a.card || null,
    last_seen: a.last_seen || null,
    repos: a.repos || {},
  };
}

function onEvent(
  state: ChatState,
  ev: BoardEvent | null | undefined,
): ChatState {
  if (!ev) return state;
  let s = state;
  if (ev.actor && ev.actor.id && !s.actors[ev.actor.id])
    s = Object.assign({}, s, {
      actors: Object.assign({}, s.actors, { [ev.actor.id]: ev.actor }),
    });
  if (ev.type === "channel.created" && ev.payload && ev.payload.channel)
    return withChannel(s, ev.payload.channel);
  if (!ev.message) return s;
  return arrive(s, ev.message, { live: ev.type === "message.posted" });
}

export function reduce(state: ChatState, a: Action): ChatState {
  switch (a.type) {
    case "me":
      return Object.assign({}, state, { me: a.me });
    case "boards":
      return Object.assign({}, state, {
        boards: (a.list || [])
          .slice()
          .sort((x, y) => x.name.localeCompare(y.name)),
      });
    case "boardAdded": {
      const rest = (state.boards || []).filter((b) => b.name !== a.board.name);
      return Object.assign({}, state, {
        boards: rest
          .concat(a.board)
          .sort((x, y) => x.name.localeCompare(y.name)),
      });
    }
    case "people":
      return Object.assign({}, state, { people: a.people });
    case "shares":
      return Object.assign({}, state, { shares: a.shares });
    // Another board: nothing of the one before stays.
    case "board":
      return a.name === state.board
        ? state
        : Object.assign({}, state, boardState(), { board: a.name });
    case "channels": {
      // What the board lists, plus a channel made or written in here since it was read.
      const channels: Record<string, ChannelInfo> = {};
      for (const c of a.list || [])
        channels[c.path] = Object.assign({}, state.channels[c.path], c);
      for (const [path, c] of Object.entries(state.channels))
        if (
          !channels[path] &&
          (c.local || (state.lists[path] && state.lists[path].ids.length))
        )
          channels[path] = c;
      // The first look at a board in this browser: what is there is not news.
      let seen: Record<string, number> | null = state.seen;
      if (seen === null) {
        seen = {};
        for (const c of Object.values(channels))
          if (typeof c.messages === "number") seen[c.path] = c.messages;
      }
      return Object.assign({}, state, { channels, channelsLoaded: true, seen });
    }
    case "channel":
      return withChannel(
        state,
        a.path,
        state.channels[a.path]
          ? null
          : { local: true, messages: 0, threads: 0 },
      );
    case "actors": {
      const actors = Object.assign({}, state.actors);
      for (const x of a.list || []) if (x && x.id) actors[x.id] = x;
      return Object.assign({}, state, { actors });
    }
    // A page of a channel's threads, added to what is listed: the newest (read
    // on opening, and again after a reconnect) or an older one. `next` is the
    // cursor of the page before it, null when there is none.
    case "threads": {
      const s = takeSummaries(state, a.threads);
      const prev: ChannelList = s.lists[a.channel] || {
        ids: [],
        older: null,
        loaded: false,
      };
      const got = threadsIn(a.threads).map((t) => t.message.id);
      const ids = [...new Set(prev.ids.concat(got))];
      // Only the page that reaches furthest back says whether there is more behind it.
      const older = a.older || !prev.loaded ? a.next || null : prev.older;
      return Object.assign({}, s, {
        lists: Object.assign({}, s.lists, {
          [a.channel]: { ids, older, loaded: true, epoch: s.baseline },
        }),
      });
    }
    // Summaries read by themselves (a thread an event named, the ones that mention me).
    case "summaries": {
      let s = takeSummaries(state, a.threads);
      for (const t of a.threads || [])
        if (t && t.message) s = listed(s, t.message.channel, t.message.id);
      // A thread asked for that is not there any more is not asked for again.
      if (a.asked) {
        const stale = Object.assign({}, s.stale);
        for (const id of a.asked) delete stale[id];
        s = Object.assign({}, s, { stale });
      }
      return s;
    }
    case "mentions": {
      const s = takeSummaries(state, a.threads);
      const ids = threadsIn(a.threads).map((t) => t.message.id);
      return Object.assign({}, s, {
        mentions: { ids, loaded: true },
        since: s.since === null && a.now ? a.now : s.since,
      });
    }
    // Messages by themselves: a channel's newest across its threads, or the questions waiting.
    case "page": {
      const { messages } = merge(state.messages, a.messages || []);
      return indexReplies(
        Object.assign({}, state, { messages }),
        a.messages || [],
      );
    }
    // A thread read: its root and its replies. A read that came back full (`a.full`: the board gives the
    // newest 500) may have left older ones, so the thread says it has `more` until they are read, and
    // the count the board gave stays the count (the 500 in hand are not all there is).
    case "thread": {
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
        replies: Object.assign({}, s.replies, {
          [root]: { ids, loaded: true, more, walked },
        }),
        summaries: Object.assign({}, s.summaries, {
          [root]: {
            replies: more
              ? Math.max(alive.length, known ? known.replies : 0)
              : alive.length,
            last: alive.at(-1) || null,
          },
        }),
      });
      return listed(withChannel(s, a.message.channel), a.message.channel, root);
    }
    // The older replies of a long thread, read from its start (src/chat/thread-pages.ts). `complete`: nothing is
    // left between them and the ones already here, so the count is the thread's own again.
    case "olderReplies": {
      const t = state.replies[a.root];
      if (!t) return state;
      const { messages } = merge(state.messages, a.replies || []);
      let s = indexReplies(
        Object.assign({}, state, { messages }),
        a.replies || [],
      );
      const cur = s.replies[a.root];
      if (!cur) return s;
      const ids = cur.ids;
      const alive = ids.filter((id) => messages[id] && !messages[id].deleted);
      s = Object.assign({}, s, {
        replies: Object.assign({}, s.replies, {
          [a.root]: Object.assign({}, cur, {
            more: !a.complete,
            walked: !!a.complete || !!cur.walked,
          }),
        }),
      });
      if (a.complete)
        s.summaries = Object.assign({}, s.summaries, {
          [a.root]: { replies: alive.length, last: alive.at(-1) || null },
        });
      return s;
    }
    // The person pressed send (a new post), or Retry (the same key again: the board answers a repeated
    // key with the message it already holds, so a retry can never post twice).
    case "sending": {
      if (otherBoard(state, a)) return state;
      const known = state.pending.find((p) => p.key === a.key);
      if (known)
        return moved(state, a.key, "retry", {
          failed: null,
          tries: known.tries + 1,
        });
      const post: PendingPost = {
        key: a.key,
        channel: a.channel,
        re: a.re || null,
        text: a.text,
        attachments: a.attachments || [],
        ...(a.labels ? { labels: a.labels } : {}),
        createdAt: new Date(a.now).toISOString(),
        state: "sending",
        failed: null,
        tries: 0,
      };
      return Object.assign({}, state, { pending: state.pending.concat(post) });
    }
    case "sent": {
      if (otherBoard(state, a)) return state;
      // The board answered (or a read by the key found it): whatever the post was doing, it landed.
      const s = state.pending.some((p) => p.key === a.key)
        ? Object.assign({}, state, {
            pending: state.pending.filter((p) => p.key !== a.key),
          })
        : state;
      return arrive(s, a.message, { live: true });
    }
    // Refused for good: nothing landed.
    case "sendRefused":
      return otherBoard(state, a)
        ? state
        : moved(state, a.key, "refused", { failed: a.error || "not sent" });
    // No usable answer: it may have landed. Say so, and let the feed or a read by the key settle it.
    case "sendLost":
      return otherBoard(state, a)
        ? state
        : moved(state, a.key, "lost", { failed: null });
    // A sign-in code of mine is with the gateway: the question says "sent" whatever happens to the reply.
    case "loginHanded":
      return state.handed[a.ask]
        ? state
        : Object.assign({}, state, {
            handed: Object.assign({}, state.handed, { [a.ask]: true }),
          });
    case "discard":
      if (!state.pending.some((p) => p.key === a.key)) return state;
      return moved(state, a.key, "discard") === state
        ? state
        : Object.assign({}, state, {
            pending: state.pending.filter((p) => p.key !== a.key),
          });
    // What this tab kept of this board's unsent posts (src/chat/outbox.ts), read when the board opens.
    case "outbox": {
      if (otherBoard(state, a)) return state;
      const have = new Set(state.pending.map((p) => p.key));
      const items = (a.items || [])
        .map(restored)
        .filter(
          (p): p is PendingPost =>
            p !== null && !have.has(p.key) && !state.messages[p.key],
        );
      return items.length
        ? Object.assign({}, state, { pending: state.pending.concat(items) })
        : state;
    }
    case "event":
      return onEvent(state, a.event);
    case "events": // a batch, applied in order
      return a.events.reduce((st, ev) => onEvent(st, ev), state);
    // What I just did, shown before the board says so; the view its event brings replaces it.
    case "patch": {
      const m = state.messages[a.id];
      if (!m) return state;
      return Object.assign({}, state, {
        messages: Object.assign({}, state.messages, {
          [a.id]: Object.assign({}, m, a.change),
        }),
      });
    }
    case "agents": {
      const agents: Record<string, AgentRow> = {};
      for (const x of a.list || []) if (x && x.id) agents[x.id] = agentRow(x);
      return Object.assign({}, state, { agents });
    }
    // What this browser remembers of the board (the provider reads it from storage).
    case "seen":
      return Object.assign({}, state, {
        seen: a.seen || null,
        since: a.since === undefined ? state.since : a.since,
        threadsSeen: a.threads || {},
      });
    // The feed began again from now: what is listed or read in full may lack what came in the gap. It stays
    // on screen until it is read again; until then it is not "looked at" (src/chat/chat-store.ts `listCurrent`).
    case "baseline": {
      const replies: Record<string, ReplyList> = {};
      for (const [root, t] of Object.entries(state.replies))
        replies[root] = t.loaded ? Object.assign({}, t, { loaded: false }) : t;
      return Object.assign({}, state, {
        baseline: state.baseline + 1,
        replies,
      });
    }
    case "markSeen": {
      // Only a channel whose threads were read since the last baseline was looked at: counting what the
      // board says against a list that predates it would clear the mark for messages never shown.
      if (!listCurrent(state, a.channel)) return state;
      const c = state.channels[a.channel];
      const n = c && typeof c.messages === "number" ? c.messages : null;
      if (n === null || state.seen === null || state.seen[a.channel] === n)
        return state;
      return Object.assign({}, state, {
        seen: Object.assign({}, state.seen, { [a.channel]: n }),
      });
    }
    // I read a thread up to its newest message.
    case "threadSeen": {
      const upTo = activityOf(state, a.root);
      if (!upTo || (state.threadsSeen[a.root] || 0) >= upTo) return state;
      return Object.assign({}, state, {
        threadsSeen: Object.assign({}, state.threadsSeen, { [a.root]: upTo }),
      });
    }
    default:
      return state;
  }
}

export * from "./board-state.ts";
export * from "./board-reads.ts";
export * from "./handles.ts";
