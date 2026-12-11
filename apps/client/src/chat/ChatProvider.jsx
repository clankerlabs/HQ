// src/chat/ChatProvider.jsx -- the board, live: the store fed by the board's
// feed, the workspace's agents beside it, and every action the screens take.
//
// The ONE place events become state (src/chat-store.js is the reducer). Two
// connections feed it, because two things are served:
//   the board's feed   (src/board-feed.js)  messages, threads, runs, asks
//   the workspace's    (src/socket.js)      agents, repositories, the work feed
// Also here because they are about the tab, not a screen: the document
// title's count, the browser notifications, and what this browser remembers of
// a board (what was seen in each channel, read in each thread).

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { toast } from 'sonner';
import { parseSSEChunk } from '@clankerlabs/common/core';

import { useApp } from '@/app/AppContext.jsx';
import { notificationsAllowed } from '@/app/hooks.js';
import { looking } from '@/attention.js';
import { follow } from '@/board-feed.js';
import { createOutbox, newPostKey } from '@/outbox.js';
import { createAccess } from '@/access.js';
import { createIncoming } from '@/incoming.js';
import { THREAD_LIMIT, maybeMore, olderReplies } from '@/thread-pages.js';
import { createClaims, createTaskActions, loadTasks, tabStorage } from '@/tasks.js';
import { firstLine } from '@/chat-view.js';
import { fresh, newsItems, TEXT as NEWS_TEXT } from '@/notify.js';
import { CHAT } from '@/copy.js';
import { loadSeen, saveSeen } from '@/settings.js';
import { mergeMarks } from '@/marks.js';
import { boardPath, parseBoardPath } from '@/view.js';
import * as store from '@/chat-store.js';
import { connect, browserSocket } from '@/socket.js';
import { gatewayBase } from '@/gateways.js';

const Ctx = createContext(null);
const THREADS_PAGE = 50;
// A channel's newest messages across its threads: the runs and questions under what is listed.
const MESSAGES_PAGE = 200;
// The claims this tab made on tasks (src/tasks.js): in this tab's session storage, never anywhere else.
const CLAIMS = createClaims(tabStorage());
const REFRESH_MS = 1500;
const STALE_MS = 300;
// A run is a burst of work events (steps, status, diffs); the screens that read
// again on them wait for the burst to settle.
const WORK_TICK_QUIET_MS = 1500;
// What an agent changed or did, and what happened to the repositories.
const WORK_EVENTS = new Set(['agent.activity', 'agent.state', 'head', 'repo.added', 'repo.removed']);
// A review opened, revised, commented on or decided (gateway's src/reviews.js): the review screens read again.
const isReviewEvent = (type) => type.startsWith('review.');
const REVIEW_TICK_QUIET_MS = 300;
// The reply that answers a question, as the agent runner reads it (apps/gateway/lib/agent.mjs).
const ANSWER_TEXT = { allow: 'allow', allow_session: 'always', deny: 'deny' };

const newKey = newPostKey;
// Reading the page for the read rule (src/attention.js is the rule, plain).
const lookingNow = (covered) => looking({ visibility: typeof document === 'undefined' ? 'visible' : document.visibilityState, focused: typeof document === 'undefined' || typeof document.hasFocus !== 'function' || document.hasFocus(), covered });

// The workspace's socket of another gateway is under that gateway's prefix (the Pages worker forwards it
// with that gateway's own token, apps/client/pages/_worker.js).
const gatewaySocket = (open, gateway) => (open && gateway ? (path) => open(`${gatewayBase(gateway)}${path}`) : open);

export function ChatProvider({ children }) {
  const app = useApp();
  const { api, host, workspace, me, settings, signedOut, navigate, remember, gateway } = app;
  const login = me ? me.login || me.agent : null;
  const [path] = useLocation();
  const [state, dispatch] = useReducer(store.reduce, null, () => store.initial(null));
  const [live, setLive] = useState({ live: false, error: null });
  // The board's feed as the machine sees it (src/feed.machine.js): `fatal` is a refusal nothing can mend
  // (no access to the board); and the workspace's socket, which keeps the agents current, may be refused too.
  const [feed, setFeed] = useState({ phase: 'connecting', fatal: null });
  const [side, setSide] = useState({ fatal: null });
  const [snapshot, setSnapshot] = useState(null);
  const [workTick, setWorkTick] = useState(0); // counts work news (WORK_EVENTS)
  const [reviewTick, setReviewTick] = useState(0); // counts review news (review.*)
  const [loadError, setLoadError] = useState(null);
  // A dialog opened from the list and drawn by the shell: 'channel' | 'board' | null.
  const [creating, setCreating] = useState(null);
  // Text put into a composer (edit and resend, "ask about this"): {channel, re, text, nonce}.
  const [compose, setCompose] = useState(null);
  const refs = useRef({ open: { channel: null, thread: null }, covered: false, state, notify: 'on', marks: null });
  refs.current.state = state;
  refs.current.notify = (settings && settings.notifications) || 'on';

  // ---- which board ----------------------------------------------------------
  // The address names it; anywhere else it is the one last open here, or the
  // workspace's own (the board of the same name).
  const route = parseBoardPath(path);
  const defaultBoard = store.boardOfWorkspace(workspace);
  const boards = state.boards;
  const exists = (name) => !!(boards && name && boards.some((b) => b.name === name));
  const remembered = settings && exists(settings.board) ? settings.board : null;
  const board = (route && route.board) || remembered || defaultBoard || (boards && boards[0] ? boards[0].name : null);
  const known = exists(board);
  const missing = boards !== null && !!board && !known;
  const ready = boards !== null && (!board || missing || (state.board === board && state.channelsLoaded));

  // The unsent posts of this person on this board (src/outbox.js): sent with one key each, settled
  // when a response is lost, and kept in this tab so a reload or a sign-out redirect loses nothing.
  const outbox = useMemo(
    () => (api && login && board ? createOutbox({ api, board, login, gateway: gateway || '', dispatch, getPending: () => refs.current.state.pending }) : null),
    [api, login, board, gateway],
  );

  useEffect(() => {
    if (login) dispatch({ type: 'me', me: store.meOf(login) });
  }, [login]);

  // ---- the workspace: agents, repositories, the work feed -------------------

  const loadSide = useCallback(async () => {
    const s = await api.state(workspace);
    setSnapshot(s);
    dispatch({ type: 'agents', list: (s && s.agents) || [] });
  }, [api, workspace]);

  useEffect(() => {
    if (!api || !workspace || !login) return undefined;
    setSnapshot(null);
    let stopped = false;
    let workTimer = null;
    let reviewTimer = null;
    let refreshTimer = null;
    const refreshSoon = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (!stopped) loadSide().catch(() => {});
      }, REFRESH_MS);
    };
    const conn = connect({
      api,
      workspace,
      openSocket: gatewaySocket(browserSocket(globalThis.location, globalThis.WebSocket), gateway),
      onEvent: (ev) => {
        if (stopped || !ev || typeof ev.type !== 'string') return;
        // Work news (what an agent changed or did): the Team and Activity screens read again.
        if (WORK_EVENTS.has(ev.type)) {
          clearTimeout(workTimer);
          workTimer = setTimeout(() => !stopped && setWorkTick((n) => n + 1), WORK_TICK_QUIET_MS);
        }
        if (isReviewEvent(ev.type)) {
          clearTimeout(reviewTimer);
          reviewTimer = setTimeout(() => !stopped && setReviewTick((n) => n + 1), REVIEW_TICK_QUIET_MS);
          return; // nothing of the agents changed
        }
        refreshSoon();
      },
      onStatus: (s) => {
        if (stopped) return;
        if (s.fatal && s.httpStatus === 401) signedOut();
        // Refused for good (no access): the agents' news stops, and the person is told, not left with a list that never moves.
        if (s.fatal && s.httpStatus !== 401) setSide({ fatal: s.error });
        else if (s.live) setSide((v) => (v.fatal ? { fatal: null } : v));
        if (s.live && s.fresh) loadSide().catch(() => {});
      },
    });
    return () => {
      stopped = true;
      clearTimeout(workTimer);
      clearTimeout(reviewTimer);
      clearTimeout(refreshTimer);
      conn.stop();
    };
  }, [api, workspace, login, gateway]);

  // ---- the boards of this server ----------------------------------------------

  const loadBoards = useCallback(async () => {
    try {
      const r = await api.boards();
      dispatch({ type: 'boards', list: (r && r.boards) || [] });
      setLoadError(null);
    } catch (e) {
      if (e.status === 401) signedOut();
      else setLoadError(e.message);
    }
  }, [api]);

  useEffect(() => {
    if (api && login) loadBoards();
  }, [api, login, loadBoards]);

  // Making a board needs no board to be open (the first one is made from nothing).
  const createBoard = useCallback(async (name) => {
    const r = await api.createBoard(name);
    dispatch({ type: 'boardAdded', board: r.board });
    return r.board;
  }, [api]);

  // ---- one board: its reads -----------------------------------------------------

  const loadChannel = useCallback(async (b, channel) => {
    const [t, p] = await Promise.all([api.threads(b, { channel, limit: THREADS_PAGE }), api.messages(b, { channel, limit: MESSAGES_PAGE }).catch(() => ({ messages: [] }))]);
    if (refs.current.state.board !== b) return;
    dispatch({ type: 'page', messages: p.messages || [] });
    dispatch({ type: 'threads', channel, threads: t.threads || [], next: t.older || null });
  }, [api]);

  const loadThread = useCallback(async (b, id) => {
    const r = await api.thread(b, id, { limit: THREAD_LIMIT });
    if (refs.current.state.board !== b) return null;
    dispatch({ type: 'thread', message: r.message, replies: r.replies || [], full: maybeMore(r.replies) });
    return r.message ? r.message.id : null;
  }, [api]);

  const loadMentions = useCallback(async (b) => {
    const r = await api.threads(b, { mentions: 'me', limit: 30 });
    if (refs.current.state.board === b) dispatch({ type: 'mentions', threads: r.threads || [], now: Date.now() });
  }, [api]);

  // Everything a board shows beside the open channel. On (re)connect.
  const loadBoard = useCallback(async (b) => {
    const [who, channels, actors, , asks] = await Promise.allSettled([
      api.boardMe(b),
      api.channels(b, { limit: 500 }),
      api.actors(b),
      loadMentions(b),
      // The questions asked lately, each as it stands now: what waits for me is among them.
      api.boardEvents(b, { last: 100, label: 'ask' }),
    ]);
    if (refs.current.state.board !== b) return;
    if (who.status === 'fulfilled' && login) dispatch({ type: 'me', me: store.meOf(login, who.value) });
    if (actors.status === 'fulfilled') dispatch({ type: 'actors', list: actors.value.actors || [] });
    if (asks.status === 'fulfilled') dispatch({ type: 'page', messages: ((asks.value && asks.value.events) || []).map((e) => e.message).filter(Boolean) });
    if (channels.status === 'fulfilled') {
      dispatch({ type: 'channels', list: channels.value.channels || [] });
      setLoadError(null);
    } else setLoadError(channels.reason && channels.reason.message);
  }, [api, login, loadMentions]);

  // ---- one board: the connection --------------------------------------------------

  useEffect(() => {
    if (!api || !login || !board || !known) return undefined;
    dispatch({ type: 'board', name: board });
    setLive({ live: false, error: null });
    setFeed({ phase: 'connecting', fatal: null });
    refs.current.marks = null;
    refs.current.outboxFor = null; // nothing is written for this board until what it kept is read back
    let stopped = false;
    let conn = null;
    let mentionTimer = null;
    let wasLive = false;
    (async () => {
      // What this browser remembers of the board, before anything is counted against it.
      // `undefined` is "could not be read" (storage refused), which is not the same as "never looked": nothing
      // is counted as news and nothing is written back, so what is stored is not overwritten by a first look.
      const marks = await loadSeen(host.storage, board).catch(() => undefined);
      if (stopped) return;
      dispatch({ type: 'seen', seen: marks ? marks.seen : null, since: marks ? marks.since : null, threads: marks ? marks.threads : {} });
      if (marks !== undefined) refs.current.marks = board;
      // What this tab kept of the unsent posts on this board comes back (and is settled by key).
      if (outbox) {
        outbox.restore().catch(() => {});
        refs.current.outboxFor = outbox;
      }
      conn = follow({
        board,
        parse: parseSSEChunk,
        onEvent: (ev) => {
          if (stopped) return;
          dispatch({ type: 'event', event: ev });
          if (ev.type !== 'message.posted' || !ev.message) return;
          const m = ev.message;
          const s = refs.current.state;
          if (!store.isMine(s, m) && store.mentionsMe(s, m.text)) {
            // A thread that mentions me: the inbox reads its list again, once things settle.
            clearTimeout(mentionTimer);
            mentionTimer = setTimeout(() => !stopped && loadMentions(board).catch(() => {}), REFRESH_MS);
            notifyFor(m);
          }
        },
        onPhase: (phase, detail) => {
          if (stopped) return;
          // No access to this board (403) is a panel, not a banner that says "reconnecting" for ever.
          setFeed(phase === 'fatal' ? { phase, fatal: detail || { reason: 'forbidden', message: '' } } : (v) => (v.fatal ? v : { phase, fatal: null }));
        },
        onStatus: (s) => {
          if (stopped) return;
          setLive(s);
          if (s.fatal && s.httpStatus === 401) signedOut();
          // The board is gone (or was never there): the list of boards says so.
          if (s.fatal && s.httpStatus === 404) loadBoards();
          // Back: a post that got no answer while the connection was down may have landed after all.
          if (s.live && !wasLive && outbox) outbox.settle().catch(() => {});
          wasLive = !!s.live;
          if (s.live && s.fresh) {
            // The feed began again from now: what was listed before may lack what came in the gap.
            dispatch({ type: 'baseline' });
            loadBoard(board).catch((e) => setLoadError(e.message));
            const open = refs.current.open;
            if (open.channel) loadChannel(board, open.channel).catch(() => {});
            if (open.thread) loadThread(board, open.thread).catch(() => {});
          }
        },
      });
    })();
    return () => {
      stopped = true;
      clearTimeout(mentionTimer);
      if (conn) conn.stop();
    };
  }, [api, login, board, known, outbox]);

  // The board last open is where `/` goes next time. (A channel remembers the
  // board together with itself, src/chat/Channel.jsx: two writes at once would
  // each start from the settings as they were, and one would undo the other.)
  const onChannel = !!(route && route.channel);
  useEffect(() => {
    if (known && settings && route && !onChannel && settings.board !== board) remember({ board }).catch(() => {});
  }, [known, board, !!route, onChannel, settings && settings.board]);

  // A thread an event named that this browser has not got: its summary is read, a few at a time.
  const staleIds = Object.keys(state.stale).slice(0, 10).join(' ');
  useEffect(() => {
    if (!api || !staleIds || !state.board) return undefined;
    const b = state.board;
    const ids = staleIds.split(' ');
    const t = setTimeout(async () => {
      const got = await Promise.allSettled(ids.map((id) => api.threads(b, { re: id, limit: 1 })));
      if (refs.current.state.board !== b) return;
      dispatch({ type: 'summaries', asked: ids, threads: got.flatMap((r) => (r.status === 'fulfilled' ? r.value.threads || [] : [])) });
    }, STALE_MS);
    return () => clearTimeout(t);
  }, [api, staleIds, state.board]);

  // The unsent posts are kept as they change, for a reload or a sign-out redirect.
  useEffect(() => {
    if (outbox && refs.current.outboxFor === outbox && state.board === board) outbox.save(state.pending);
  }, [outbox, state.pending, state.board, board]);

  // What this browser remembers of the board is written back when it changes.
  useEffect(() => {
    if (!state.board || refs.current.marks !== state.board || state.seen === null) return;
    // Other tabs of this browser keep marks too: merged by the larger value per channel and thread, never
    // by the last writer replacing the lot.
    const b = state.board;
    const mine = { seen: state.seen, since: state.since, threads: state.threadsSeen };
    (async () => {
      const stored = await loadSeen(host.storage, b).catch(() => undefined);
      if (stored === undefined) return; // unreadable: leave what is there
      await saveSeen(host.storage, b, mergeMarks(stored, mine));
    })().catch(() => {});
  }, [state.board, state.seen, state.since, state.threadsSeen, host]);

  // ---- notifications ------------------------------------------------------------

  const here = (channel, root) => {
    const open = refs.current.open;
    return lookingNow(refs.current.covered) && open.channel === channel && (!open.thread || open.thread === root);
  };

  function show(title, body, tag, to) {
    try {
      const n = new Notification(title, { body, tag });
      n.onclick = () => {
        try {
          globalThis.focus();
        } catch (e) {
          /* ignore */
        }
        navigate(to);
      };
    } catch (e) {
      /* a browser that refuses the constructor (mobile Chrome) */
    }
  }

  // Someone mentioned me: who, where, and their first line.
  function notifyFor(m) {
    if (!notificationsAllowed(refs.current.notify)) return;
    const s = refs.current.state;
    const root = m.re || m.id;
    if (here(m.channel, root)) return;
    show(`${store.nameOf(s, store.authorOf(m))} · ${store.titleOf(s, m.channel)}`, firstLine(m.text).slice(0, 200), `mention:${root}`, boardPath(s.board, { channel: m.channel, thread: root }));
  }

  // News about my agents (a question, a failed or finished run): generic text
  // and a link, once each. What is there when the board first loads is not
  // news, and neither is what came while notifications were off: the seen-set
  // starts again when they come back on. With them off nothing here walks the
  // messages at all.
  const news = useRef(null);
  const notifying = notificationsAllowed(refs.current.notify);
  useEffect(() => {
    if (!ready || !login || !notifying || !state.channelsLoaded) {
      news.current = null;
      return;
    }
    const items = newsItems(state, Date.now());
    if (!news.current || news.current.board !== state.board) {
      news.current = { board: state.board, seen: new Set() };
      fresh(news.current.seen, items);
      return;
    }
    for (const i of fresh(news.current.seen, items)) {
      if (here(i.channel, i.root)) continue;
      show(NEWS_TEXT[i.kind], store.titleOf(state, i.channel), i.key, boardPath(state.board, { channel: i.channel, thread: i.root }));
    }
  }, [state.messages, state.agents, state.channelsLoaded, state.board, ready, login, notifying]);

  // ---- actions ------------------------------------------------------------------

  const actions = useMemo(() => {
    if (!api || !board || !outbox) return null;
    const b = board;
    const cur = () => refs.current.state;
    // Two teams can each have a board of one name: another gateway's claims are kept apart.
    const claims = CLAIMS.at(gateway ? `${gateway}~${b}` : b);
    const calls = createTaskActions({ api, board: b, claims });
    const landed = (m) => {
      if (m) dispatch({ type: 'page', messages: [m] });
      return m;
    };
    const taskCalls = () => ({
      takeTask: async (id) => landed(await calls.take(id)),
      finishTask: async (id, epoch, note) => landed(await calls.finish(id, epoch, note)),
      failTask: async (id, epoch, reason) => landed(await calls.fail(id, epoch, reason)),
      giveBackTask: async (id, epoch) => landed(await calls.giveBack(id, epoch)),
      createTask: async (channel, text) => landed(await calls.create(channel, text, newKey())),
    });
    const a = {
      // What is on screen: the channel, and the thread open beside it.
      setActive(open) {
        refs.current.open = { channel: (open && open.channel) || null, thread: (open && open.thread) || null };
      },
      // A thread on a phone covers the channel: nothing in it is being read.
      setCovered(covered) {
        refs.current.covered = !!covered;
      },
      reload: () => Promise.all([loadBoards(), loadBoard(b), loadSide().catch(() => {})]),
      async openChannel(channel) {
        // Read it when it was never read, or last before the feed began again (a gap may hide messages).
        if (!store.listCurrent(cur(), channel)) await loadChannel(b, channel);
      },
      async older(channel) {
        const l = cur().lists[channel];
        if (!l || !l.older) return;
        const r = await api.threads(b, { channel, limit: THREADS_PAGE, before: l.older });
        dispatch({ type: 'threads', channel, older: true, threads: r.threads || [], next: r.older || null });
      },
      // Any message of a thread opens it; the answer names its root.
      openThread: (id) => loadThread(b, id),
      // A thread longer than one read: its older replies, from its start (src/thread-pages.js).
      async olderReplies(root) {
        const s = cur();
        if (!store.hasOlderReplies(s, root)) return;
        const r = await olderReplies(api, b, root, store.oldestReply(s, root));
        dispatch({ type: 'olderReplies', root, replies: r.replies, complete: r.complete });
      },
      // Tasks (src/tasks.js). Each answer is the task's root as the board now has it, merged into the store;
      // a refusal is thrown on for the screen to word.
      taskClaims: claims,
      async loadTasks(everything) {
        dispatch({ type: 'page', messages: await loadTasks(api, b, { state: everything ? 'all' : null }) });
      },
      ...taskCalls(),
      // Who may read a channel (src/access.js) and the apps that post in it (src/incoming.js).
      access: createAccess({ api, board: b, me: login }),
      incoming: createIncoming({ api, ws: workspace }),
      // files: attachments already uploaded (uploadFile), sent by id. The post has one key for
      // good (src/outbox.js): a retry after a lost response can never post twice.
      send: (post) => outbox.send(post),
      retry: (p) => outbox.retry(p.key),
      discard: (p) => outbox.discard(p.key),
      uploadFile: async (blob, { name } = {}) => (await api.uploadFile(b, blob, { name })).attachment,
      fileUrl: (id) => api.fileUrl(b, id),
      async edit(m, text) {
        await api.edit(b, m.id, text);
        dispatch({ type: 'patch', id: m.id, change: { text, editedAt: new Date().toISOString() } });
      },
      async remove(m) {
        await api.remove(b, m.id);
        dispatch({ type: 'patch', id: m.id, change: { deleted: true, text: '', attachments: [], reactions: {} } });
      },
      // `name` is a reaction's short name; mine is taken back when it is there.
      async react(m, name) {
        const me2 = cur().me;
        const had = ((m.reactions || {})[name] || []).includes(me2 && me2.actor);
        await api.react(b, m.id, name, { remove: had });
        const now = (cur().messages[m.id] || m).reactions || {};
        const list = (now[name] || []).filter((x) => x !== (me2 && me2.actor));
        dispatch({ type: 'patch', id: m.id, change: { reactions: Object.assign({}, now, { [name]: had ? list : list.concat(me2.actor) }) } });
      },
      // An answer is a reply TO the question, labelled: the agent takes it only
      // from its owner in person, which the board vouches for. One key per question,
      // so a second tap (or a second tab) posts nothing more.
      async answer(askId, decision) {
        const r = await api.post(b, { re: askId, text: ANSWER_TEXT[decision] || decision, labels: { answer: decision }, id: `answer-${askId}` });
        dispatch({ type: 'sent', key: null, board: b, message: r.message });
      },
      // Stopping a run is a reply to the run (one key per run: a second Stop is the first).
      async stop(runId) {
        const r = await api.post(b, { re: runId, text: 'stop', labels: { answer: 'cancel' }, id: `stop-${runId}` });
        dispatch({ type: 'sent', key: null, board: b, message: r.message });
      },
      // The code the sign-in page showed goes to the gateway, for the agent to
      // read once -- never onto the board, and it is not kept anywhere here. The
      // reply only says that it was handed over. Once the gateway has it the card says
      // so for good: a reply that does not post (offline just then) is tried again
      // quietly, and never shown as a failed sign-in.
      async submitLogin(askId, secret) {
        // Handed to the agent that asked, where the question names one of my own (the server keeps the
        // code for that agent alone); otherwise to my name, which keeps it for the asking agent of mine.
        const by = store.authorOf(cur().messages[askId]);
        const target = store.isAgent(by) && store.ownerOf(by).toLowerCase() === String(login).toLowerCase() ? by.replace('/', '.') : login;
        await api.agentLogin(workspace, target, askId, secret);
        dispatch({ type: 'loginHanded', ask: askId });
        const post = () => api.post(b, { re: askId, text: 'sent', labels: { answer: 'sent' }, id: `sent-${askId}` });
        try {
          dispatch({ type: 'sent', key: null, board: b, message: (await post()).message });
        } catch (e) {
          setTimeout(() => post().then((r) => dispatch({ type: 'sent', key: null, board: b, message: r.message })).catch(() => {}), 3000);
        }
      },
      async cancelLogin(askId) {
        const r = await api.post(b, { re: askId, text: 'cancel', labels: { answer: 'cancel' }, id: `cancel-${askId}` });
        dispatch({ type: 'sent', key: null, board: b, message: r.message });
      },
      async createChannel(channel) {
        await api.createChannel(b, channel);
        dispatch({ type: 'channel', path: channel });
        return channel;
      },
      // Threads that hold these words, as the board answers them: [{message, replies, last}].
      search: (q) => api.threads(b, { text: q, limit: 50 }),
      markSeen(channel) {
        if (lookingNow(refs.current.covered)) dispatch({ type: 'markSeen', channel });
      },
      threadSeen(root) {
        if (lookingNow(false)) dispatch({ type: 'threadSeen', root });
      },
    };
    // A tap on a message or a run that fails says so once, here, instead of
    // every button catching it in silence; the caller still sees the rejection.
    for (const name of ['edit', 'remove', 'react', 'answer', 'stop', 'cancelLogin']) {
      const run = a[name];
      a[name] = (...args) =>
        Promise.resolve(run.apply(a, args)).catch((e) => {
          toast(CHAT.actionFailed(e.message || String(e)));
          throw e;
        });
    }
    return a;
  }, [api, board, workspace, login, gateway, outbox, loadBoards, loadBoard, loadChannel, loadThread, loadSide]);

  // The lists beside the channel, worked out once per change to the channels
  // or the agents (a word added to an answer changes neither).
  const sidebar = useMemo(() => store.sidebar(state), [state.channels, state.agents, state.me]);
  // The workspace a run started from this board is announced through: the board's own name.
  const boardWorkspace = board && board === defaultBoard ? workspace : board;
  // The pods' agents answer on the workspace's own board and nowhere else: only
  // there are they listed, mentioned from the menu, and their channels offered.
  const agentsHere = !!board && board === defaultBoard;

  // A message for one of my agents, wherever I am: written in its own channel on
  // the workspace's board (the Team screen's dev URL switch).
  const askAgent = useCallback(async (id, text) => {
    if (!api || !defaultBoard) throw new Error('no board');
    const r = await api.post(defaultBoard, { channel: store.agentChannel(id), text, id: newKey() });
    if (refs.current.state.board === defaultBoard) dispatch({ type: 'sent', key: null, message: r.message });
    return r.message;
  }, [api, defaultBoard]);

  // Takes back a request written to an agent that has not acted on it (a `/select` the person gave up on): it
  // is deleted, so an agent that comes back later does not act on it.
  const withdrawAgent = useCallback(async (message) => {
    if (!api || !defaultBoard || !message || !message.id) return;
    await api.remove(defaultBoard, message.id);
    if (refs.current.state.board === defaultBoard) dispatch({ type: 'patch', id: message.id, change: { deleted: true, text: '', attachments: [], reactions: {} } });
  }, [api, defaultBoard]);

  const value = useMemo(
    () => ({ state, sidebar, me: login, board, boards, defaultBoard, missing, boardWorkspace, agentsHere, live, snapshot, ready, loadError, actions, createBoard, askAgent, withdrawAgent, workspace, creating, setCreating, compose, setCompose, workTick, reviewTick, feed, side }),
    [state, sidebar, login, board, boards, defaultBoard, missing, boardWorkspace, agentsHere, live, snapshot, ready, loadError, actions, createBoard, askAgent, withdrawAgent, workspace, creating, compose, workTick, reviewTick, feed, side],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useChat() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useChat outside ChatProvider');
  return v;
}
