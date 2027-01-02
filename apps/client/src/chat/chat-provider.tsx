// src/chat/chat-provider.tsx -- the board, live: the store fed by the board's
// feed, the workspace's agents beside it, and every action the screens take.
//
// The ONE place events become state (src/chat/chat-store.ts is the reducer). Two
// connections feed it, because two things are served:
//   the board's feed   (src/api/board-feed.ts)  messages, threads, runs, asks
//   the workspace's    (src/api/socket.ts)      agents, repositories, the work feed
// Also here because they are about the tab, not a screen: the document
// title's count, the browser notifications, and what this browser remembers of
// a board (what was seen in each channel, read in each thread).

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation } from "wouter";
import { toast } from "sonner";
import { parseSSEChunk } from "@clankerlabs/common/core";

import { useApp } from "@/app/app-context.tsx";
import { notificationsAllowed } from "@/app/hooks.ts";
import { pushOn } from "@/device/push.ts";
import { isQuiet } from "@/device/quiet.ts";
import { useRead } from "@/app/use-read.ts";
import { useWaitingRuns, type WaitingRuns } from "@/home/use-waiting-runs.ts";
import { looking } from "@/app/attention.ts";
import { follow } from "@/api/board-feed.ts";
import { createOutbox, newPostKey } from "@/chat/outbox.ts";
import { createAccess } from "@/chat/access.ts";
import { createIncoming } from "@/connectors/incoming.ts";
import { THREAD_LIMIT, maybeMore, olderReplies } from "@/chat/thread-pages.ts";
import {
  createClaims,
  createTaskActions,
  loadTasks,
  tabStorage,
} from "@/team/tasks.ts";
import { batchOf, labelOf, type Split } from "@/team/split.ts";
import { firstLine } from "@/chat/chat-view.ts";
import { fresh, newsItems, TEXT as NEWS_TEXT } from "@/device/notify.ts";
import { CHAT, TASKS } from "@/copy/index.ts";
import { loadSeen, saveSeen } from "@/device/settings.ts";
import { boardPhase, type BoardPhase } from "@/chat/board-phase.ts";
import { mergeMarks } from "@/device/marks.ts";
import { whereIs } from "@/app/places.ts";
import { boardPath, parseBoardPath } from "@/team/workspace.ts";
import * as store from "@/chat/chat-store.ts";
import {
  connect,
  browserSocket,
  type Connection,
  type OpenSocket,
  type SocketApi,
} from "@/api/socket.ts";
import { gatewayBase } from "@/api/gateways.ts";
import { messageOf, statusOf } from "@/api/failure.ts";
import type {
  Attachment,
  BoardEvent,
  BoardThread,
  Message,
} from "@/api/answers.ts";
import type {
  ChatState,
  PendingPost,
  SidebarLists,
} from "@/chat/chat-store.ts";
import type {
  Board,
  GithubTeam,
  Labels,
  WorkspaceEvent,
  WorkspaceState,
} from "@/api/answers.ts";
import type { ComposeRequest } from "@/composer/compose.ts";
import type { FeedStatus, PhaseDetail } from "@/api/board-feed.ts";
import type { FeedState as FeedPhase } from "@/api/feed-lifecycle.ts";
import type { ReviewReader, ReviewSummary } from "@/review/review-shape.ts";

export type { BoardThread };

type Outbox = ReturnType<typeof createOutbox>;
type ChatAction = Parameters<typeof store.reduce>[1];

/** A message of mine to send: a new thread in `channel`, or (`re`) a reply; `files` are uploaded attachments. */
interface OutgoingPost {
  channel: string;
  re?: string | null;
  text: string;
  files?: Attachment[];
  labels?: Labels;
}

/** The board's answer to a read of threads. */
export interface ThreadsReply {
  threads?: BoardThread[];
  older?: string | null;
}

/** The board's connection as the feed reports it. */
export type LiveStatus = Pick<
  FeedStatus,
  "live" | "error" | "fatal" | "httpStatus" | "fresh"
>;

/** The board's feed as its lifecycle sees it: `fatal` is a refusal nothing can mend. */
export interface FeedState {
  phase: FeedPhase;
  fatal: PhaseDetail | null;
}

/** What is open on screen: the channel and the thread beside it. */
interface OpenView {
  channel: string | null;
  thread: string | null;
}

/** A dialog opened from the list and drawn by the shell. */
export type Creating = "channel" | "board" | "shared" | null;

/** Every action the screens take on the board. A refusal is thrown on for the screen to word. */
export interface ChatActions {
  setActive(open: { channel: string; thread?: string | null } | null): void;
  setCovered(covered: boolean): void;
  reload(): Promise<unknown>;
  openChannel(channel: string): Promise<void>;
  older(channel: string): Promise<void>;
  openThread(id: string): Promise<string | null>;
  olderReplies(root: string): Promise<void>;
  taskClaims: ReturnType<typeof CLAIMS.at>;
  loadTasks(everything?: boolean): Promise<void>;
  takeTask(id: string): Promise<Message | null>;
  finishTask(id: string, epoch: number, note?: string): Promise<Message | null>;
  failTask(id: string, epoch: number, reason?: string): Promise<Message | null>;
  giveBackTask(id: string, epoch: number): Promise<Message | null>;
  skipTask(id: string): Promise<Message | null>;
  createTask(channel: string, text: string): Promise<Message | null>;
  /** Reads every task of a shared goal (src/team/split.ts). */
  loadGoal(key: string): Promise<void>;
  /** Shares a goal: its tasks, made in one write in `channel`. */
  shareGoal(channel: string, key: string, split: Split): Promise<void>;
  access: ReturnType<typeof createAccess>;
  incoming: ReturnType<typeof createIncoming>;
  /** Shares a channel with another company; the link to send it, which is answered once. */
  share(to: {
    channel: string;
    partner: string;
    write: boolean;
  }): Promise<string>;
  stopShare(id: string): Promise<void>;
  send(post: OutgoingPost): ReturnType<Outbox["send"]>;
  retry(p: PendingPost): ReturnType<Outbox["retry"]>;
  discard(p: PendingPost): ReturnType<Outbox["discard"]>;
  uploadFile(blob: Blob, opts?: { name?: string }): Promise<Attachment>;
  fileUrl(id: string): string;
  edit(m: Message, text: string): Promise<void>;
  remove(m: Message): Promise<void>;
  react(m: Message, name: string): Promise<void>;
  answer(askId: string, decision: string): Promise<void>;
  stop(runId: string): Promise<void>;
  submitLogin(askId: string, secret: string): Promise<void>;
  cancelLogin(askId: string): Promise<void>;
  createChannel(channel: string): Promise<string>;
  search(q: string): Promise<ThreadsReply>;
  markSeen(channel: string): void;
  threadSeen(root: string): void;
}

/** What `useChat()` gives: the board, live, and every action. */
export interface ChatValue {
  state: ChatState;
  sidebar: SidebarLists;
  me: string | null;
  board: string | null;
  boards: Board[] | null;
  defaultBoard: string | null;
  /** The board of Home: where my agents answer, whichever space is chosen. */
  homeBoard: string | null;
  /** The space chosen in You, which Team shows. */
  space: string | null;
  /** What stands between the person and the board, in one word (src/chat/board-phase.ts). */
  phase: BoardPhase;
  boardWorkspace: string | null;
  live: LiveStatus;
  snapshot: WorkspaceState | null;
  ready: boolean;
  loadError: string | null;
  actions: ChatActions | null;
  createBoard: (name: string, team: string | null) => Promise<Board>;
  /** Says who a space is for: one of my GitHub teams, or everyone here (null). Only its maker may. */
  setTeam: (name: string, team: string | null) => Promise<void>;
  /** Adds the channel another company sent a link to, as a space for one of my GitHub teams or for everyone here (null). */
  acceptShare: (link: string, team: string | null) => Promise<Board>;
  /** Gives such a channel back. */
  leaveShare: (name: string) => Promise<void>;
  /** The GitHub teams I am in. */
  myTeams: () => Promise<GithubTeam[]>;
  askAgent: (id: string, text: string) => Promise<Message>;
  withdrawAgent: (message: Message | null | undefined) => Promise<void>;
  workspace: string;
  creating: Creating;
  setCreating: (v: Creating) => void;
  compose: ComposeRequest | null;
  setCompose: (
    v:
      | ComposeRequest
      | null
      | ((c: ComposeRequest | null) => ComposeRequest | null),
  ) => void;
  workTick: number;
  reviewTick: number;
  /** Counts the marks others put on the files of the review I have open. */
  viewedTick: number;
  /** Who has the review I have open, me too. */
  reviewReaders: readonly ReviewReader[];
  /** Tells the others what I read (src/review/use-reading.ts). */
  readReview: (reading: Reading) => void;
  /** The reviews that need me: the Inbox lists them, and its count holds them. */
  needsReview: readonly ReviewSummary[];
  /** The runs of my connectors' schedules that wait for my yes. */
  waitingRuns: WaitingRuns;
  feed: FeedState;
  side: { fatal: string | null };
}

/** The review I have open and the file I look at; null when I left it. */
export type Reading = { review: string; path: string | null } | null;

interface Refs {
  reading: Reading;
  say: Connection["say"] | null;
  open: OpenView;
  covered: boolean;
  state: ChatState;
  notify: string;
  marks: string | null;
  outboxFor?: Outbox | null;
}

const Ctx = createContext<ChatValue | null>(null);
const NO_REVIEWS: readonly ReviewSummary[] = [];
const NO_READERS: readonly ReviewReader[] = [];
const THREADS_PAGE = 50;
// A channel's newest messages across its threads: the runs and questions under what is listed.
const MESSAGES_PAGE = 200;
// The claims this tab made on tasks (src/team/tasks.ts): in this tab's session storage, never anywhere else.
const CLAIMS = createClaims(tabStorage());
const REFRESH_MS = 1500;
const STALE_MS = 300;
// A run is a burst of work events (steps, status, diffs); the screens that read
// again on them wait for the burst to settle.
const WORK_TICK_QUIET_MS = 1500;
// What an agent changed or did, and what happened to the repositories.
const WORK_EVENTS = new Set([
  "agent.activity",
  "agent.state",
  "head",
  "repo.added",
  "repo.removed",
]);
// A review opened, revised, commented on or decided (gateway's src/workspace/reviews.ts): the review screens read again.
const isReviewEvent = (type: string): boolean => type.startsWith("review.");
const REVIEW_TICK_QUIET_MS = 300;
// The reply that answers a question, as the agent runner reads it (packages/coordinator/src/agent/runner.ts).
const ANSWER_TEXT: Readonly<Record<string, string>> = {
  allow: "allow",
  allow_session: "always",
  deny: "deny",
};

const newKey = newPostKey;
// Reading the page for the read rule (src/app/attention.ts is the rule, plain).
const lookingNow = (covered: boolean): boolean =>
  looking({
    visibility:
      typeof document === "undefined" ? "visible" : document.visibilityState,
    focused:
      typeof document === "undefined" ||
      typeof document.hasFocus !== "function" ||
      document.hasFocus(),
    covered,
  });

// The workspace's socket of another gateway is under that gateway's prefix (the Pages worker forwards it
// with that gateway's own token, apps/client/pages/_worker.ts).
const gatewaySocket = (
  open: OpenSocket | null,
  gateway: string | null,
): OpenSocket | null =>
  open && gateway ? (path) => open(`${gatewayBase(gateway)}${path}`) : open;

export function ChatProvider({ children }: { children: ReactNode }) {
  const app = useApp();
  const {
    api,
    host,
    workspace,
    me,
    settings,
    signedOut,
    navigate,
    remember,
    gateway,
  } = app;
  const login: string | null = me ? me.login || me.agent || null : null;
  const [path] = useLocation();
  const [state, dispatch] = useReducer<ChatState, null, [ChatAction]>(
    store.reduce,
    null,
    () => store.initial(null),
  );
  const [live, setLive] = useState<LiveStatus>({ live: false, error: null });
  // The board's feed as the lifecycle sees it (src/api/feed-lifecycle.ts): `fatal` is a refusal nothing can mend
  // (no access to the board); and the workspace's socket, which keeps the agents current, may be refused too.
  const [feed, setFeed] = useState<FeedState>({
    phase: "connecting",
    fatal: null,
  });
  const [side, setSide] = useState<{ fatal: string | null }>({ fatal: null });
  const [snapshot, setSnapshot] = useState<WorkspaceState | null>(null);
  const [workTick, setWorkTick] = useState(0); // counts work news (WORK_EVENTS)
  const [reviewTick, setReviewTick] = useState(0); // counts review news (review.*)
  const [viewedTick, setViewedTick] = useState(0);
  const [reviewReaders, setReviewReaders] = useState(NO_READERS);
  const [loadError, setLoadError] = useState<string | null>(null);
  const waiting = useRead(
    api && workspace && login
      ? async () =>
          (
            (await api.reviews(workspace, { needs: "me" })).reviews || []
          ).filter((r) => r.state !== "closed")
      : null,
    [api, workspace, login],
    [reviewTick],
  );
  const needsReview = waiting.data ?? NO_REVIEWS;
  const waitingRuns = useWaitingRuns(!!login);
  // A dialog opened from the list and drawn by the shell: 'channel' | 'board' | null.
  const [creating, setCreating] = useState<Creating>(null);
  // Text put into a composer (edit and resend, "ask about this"): {channel, re, text, nonce}.
  const [compose, setCompose] = useState<ComposeRequest | null>(null);
  const refs = useRef<Refs>({
    reading: null,
    say: null,
    open: { channel: null, thread: null },
    covered: false,
    state,
    notify: "on",
    marks: null,
  });
  refs.current.state = state;
  refs.current.notify = (settings && settings.notifications) || "on";

  // ---- which board ----------------------------------------------------------
  // The address names it. Elsewhere Home and You are on the board my agents answer on (the workspace's own,
  // the board of the same name), and Team is on the space last chosen here.
  const route = parseBoardPath(path);
  const defaultBoard = store.boardOfWorkspace(workspace);
  const boards = state.boards;
  const exists = (name: string | null | undefined): boolean =>
    !!(boards && name && boards.some((b) => b.name === name));
  const remembered = settings && exists(settings.board) ? settings.board : null;
  const homeBoard = exists(defaultBoard)
    ? defaultBoard
    : remembered ||
      defaultBoard ||
      (boards && boards[0] ? boards[0].name : null);
  const inTeam = whereIs(path).place === "team";
  const inSpace = inTeam && exists(route?.board) ? route?.board : null;
  const space = inSpace || remembered || homeBoard;
  const board = route?.board || (inTeam ? space : homeBoard);
  const known = exists(board);
  const { session, config } = app;
  const phase = boardPhase({
    session:
      session && session.state === "error"
        ? { denied: !!session.denied }
        : null,
    config: config
      ? { workspace: workspace || "", error: config.error || null }
      : null,
    boards: boards && boards.length,
    board,
    known,
    loaded: state.board === board && state.channelsLoaded,
    fatal: live.fatal ? { status: live.httpStatus } : null,
    failed: !!loadError,
  });
  const ready =
    phase === "ready" || phase === "no_board" || phase === "missing";

  // The unsent posts of this person on this board (src/chat/outbox.ts): sent with one key each, settled
  // when a response is lost, and kept in this tab so a reload or a sign-out redirect loses nothing.
  const outbox = useMemo(
    () =>
      api && login && board
        ? createOutbox({
            api,
            board,
            login,
            gateway: gateway || "",
            dispatch,
            getPending: () => refs.current.state.pending,
          })
        : null,
    [api, login, board, gateway],
  );

  useEffect(() => {
    if (login) dispatch({ type: "me", me: store.meOf(login) });
  }, [login]);

  // ---- the workspace: agents, repositories, the work feed -------------------

  const sayReading = useCallback(() => {
    const { reading, say } = refs.current;
    say?.({ type: "reading", ...(reading ?? { review: null }) });
  }, []);
  const readReview = useCallback(
    (reading: Reading) => {
      if (reading?.review !== refs.current.reading?.review)
        setReviewReaders(NO_READERS);
      refs.current.reading = reading;
      sayReading();
    },
    [sayReading],
  );

  const loadSide = useCallback(async () => {
    const s = await api.state(workspace);
    setSnapshot(s);
    dispatch({ type: "agents", list: (s && s.agents) || [] });
  }, [api, workspace]);

  useEffect(() => {
    if (!api || !workspace || !login) return undefined;
    setSnapshot(null);
    let stopped = false;
    let workTimer: ReturnType<typeof setTimeout> | undefined;
    let reviewTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const refreshSoon = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        if (!stopped) loadSide().catch(() => {});
      }, REFRESH_MS);
    };
    // The workspace reads the socket module makes: `api.events` takes no `null` for "from the start".
    const socketApi: SocketApi = {
      events: (ws, since, waitMs, signal) =>
        api.events(ws, since ?? undefined, waitMs, signal),
      state: (ws) => api.state(ws),
    };
    const conn = connect({
      api: socketApi,
      workspace,
      openSocket: gatewaySocket(
        browserSocket(globalThis.location, globalThis.WebSocket),
        gateway,
      ),
      onEvent: (ev: WorkspaceEvent | null | undefined) => {
        if (stopped || !ev || typeof ev.type !== "string") return;
        // Work news (what an agent changed or did): the Team and Activity screens read again.
        if (WORK_EVENTS.has(ev.type)) {
          clearTimeout(workTimer);
          workTimer = setTimeout(
            () => !stopped && setWorkTick((n) => n + 1),
            WORK_TICK_QUIET_MS,
          );
        }
        // Of the review I have open, and never stored: who reads it, and a file somebody viewed.
        if (ev.type === "review.readers") {
          const { review, readers } = ev.data as {
            review: string;
            readers: readonly ReviewReader[];
          };
          if (review === refs.current.reading?.review)
            setReviewReaders(readers);
          return;
        }
        if (ev.type === "review.viewed") {
          setViewedTick((n) => n + 1);
          return;
        }
        if (isReviewEvent(ev.type)) {
          clearTimeout(reviewTimer);
          reviewTimer = setTimeout(
            () => !stopped && setReviewTick((n) => n + 1),
            REVIEW_TICK_QUIET_MS,
          );
          return; // nothing of the agents changed
        }
        refreshSoon();
      },
      onStatus: (s: LiveStatus) => {
        if (stopped) return;
        if (s.fatal && s.httpStatus === 401) signedOut();
        // Refused for good (no access): the agents' news stops, and the person is told, not left with a list that never moves.
        if (s.fatal && s.httpStatus !== 401)
          setSide({ fatal: s.error ?? null });
        else if (s.live) setSide((v) => (v.fatal ? { fatal: null } : v));
        if (s.live && s.fresh) loadSide().catch(() => {});
        // A new socket knows nothing of this page, and the marks made meanwhile were not heard.
        if (s.live && refs.current.reading) {
          sayReading();
          setViewedTick((n) => n + 1);
        }
        if (!s.live) setReviewReaders(NO_READERS);
      },
    });
    refs.current.say = conn.say;
    return () => {
      stopped = true;
      refs.current.say = null;
      clearTimeout(workTimer);
      clearTimeout(reviewTimer);
      clearTimeout(refreshTimer);
      conn.stop();
    };
  }, [api, workspace, login, gateway, sayReading]);

  // ---- the boards of this server ----------------------------------------------

  const loadBoards = useCallback(async () => {
    try {
      const r: { boards?: { name: string }[] } | null = await api.boards();
      dispatch({ type: "boards", list: (r && r.boards) || [] });
      setLoadError(null);
    } catch (e) {
      if (statusOf(e) === 401) signedOut();
      else setLoadError(messageOf(e));
    }
  }, [api]);

  useEffect(() => {
    if (api && login) loadBoards();
  }, [api, login, loadBoards]);

  // Making a board needs no board to be open (the first one is made from nothing).
  const createBoard = useCallback(
    async (name: string, team: string | null) => {
      const r = await api.createBoard(name, team);
      dispatch({ type: "boardAdded", board: r.board });
      return r.board;
    },
    [api],
  );

  const setTeam = useCallback(
    async (name: string, team: string | null) => {
      await api.setTeam(name, team);
      await loadBoards();
    },
    [api, loadBoards],
  );

  const acceptShare = useCallback(
    async (link: string, team: string | null) => {
      const { board: added } = await api.acceptShare(link, team);
      dispatch({ type: "boardAdded", board: added });
      return added;
    },
    [api],
  );

  const leaveShare = useCallback(
    async (name: string) => {
      await api.leaveShare(name);
      await loadBoards();
    },
    [api, loadBoards],
  );

  const myTeams = useCallback(async () => (await api.myTeams()).teams, [api]);

  // ---- one board: its reads -----------------------------------------------------

  const loadChannel = useCallback(
    async (b: string, channel: string) => {
      const threads: Promise<ThreadsReply> = api.threads(b, {
        channel,
        limit: THREADS_PAGE,
      });
      const messages: Promise<{ messages?: Message[] }> = api
        .messages(b, { channel, limit: MESSAGES_PAGE })
        .catch(() => ({ messages: [] }));
      const [t, p] = await Promise.all([threads, messages]);
      if (refs.current.state.board !== b) return;
      dispatch({ type: "page", messages: p.messages || [] });
      dispatch({
        type: "threads",
        channel,
        threads: t.threads || [],
        next: t.older || null,
      });
    },
    [api],
  );

  const loadThread = useCallback(
    async (b: string, id: string) => {
      const r: { message?: Message; replies?: Message[] } = await api.thread(
        b,
        id,
        { limit: THREAD_LIMIT },
      );
      if (refs.current.state.board !== b) return null;
      dispatch({
        type: "thread",
        message: r.message,
        replies: r.replies || [],
        full: maybeMore(r.replies),
      });
      return r.message ? r.message.id : null;
    },
    [api],
  );

  const loadMentions = useCallback(
    async (b: string) => {
      const r = await api.threads(b, { mentions: "me", limit: 30 });
      if (refs.current.state.board === b)
        dispatch({
          type: "mentions",
          threads: r.threads || [],
          now: Date.now(),
        });
    },
    [api],
  );

  const loadShares = useCallback(
    async (b: string) => {
      const { shares } = await api.shares(b);
      if (refs.current.state.board === b) dispatch({ type: "shares", shares });
    },
    [api],
  );

  // Everything a board shows beside the open channel. On (re)connect.
  const loadBoard = useCallback(
    async (b: string) => {
      const meP = api.boardMe(b);
      const channelsP = api.channels(b, { limit: 500 });
      const actorsP = api.actors(b);
      // The questions asked lately, each as it stands now: what waits for me is among them.
      const asksP = api.boardEvents(b, { last: 100, label: "ask" });
      const [who, channels, actors, , asks] = await Promise.allSettled([
        meP,
        channelsP,
        actorsP,
        loadMentions(b),
        asksP,
        store.remoteOf(refs.current.state) ? null : loadShares(b),
      ]);
      if (refs.current.state.board !== b) return;
      if (who.status === "fulfilled" && login)
        dispatch({ type: "me", me: store.meOf(login, who.value) });
      if (actors.status === "fulfilled")
        dispatch({ type: "actors", list: actors.value.actors || [] });
      if (asks.status === "fulfilled")
        dispatch({
          type: "page",
          messages: ((asks.value && asks.value.events) || [])
            .map((e) => e.message)
            .filter(Boolean),
        });
      if (channels.status === "fulfilled") {
        dispatch({ type: "channels", list: channels.value.channels || [] });
        setLoadError(null);
      } else setLoadError(messageOf(channels.reason));
    },
    [api, login, loadMentions, loadShares],
  );

  // The people of a space for one GitHub team, read again when its maker names another.
  const row = boards?.find((b) => b.name === board);
  const team = (!row?.from && row?.team) || null;
  useEffect(() => {
    if (!api || !login || !board || !known) return undefined;
    let stopped = false;
    const read = team
      ? api.teamPeople(board)
      : Promise.resolve({ people: null });
    read
      .then((r) => {
        if (!stopped) dispatch({ type: "people", people: r.people });
      })
      .catch((e: unknown) => {
        if (!stopped) setLoadError(messageOf(e));
      });
    return () => {
      stopped = true;
    };
  }, [api, login, board, known, team]);

  // ---- one board: the connection --------------------------------------------------

  useEffect(() => {
    if (!api || !login || !board || !known) return undefined;
    dispatch({ type: "board", name: board });
    setLive({ live: false, error: null });
    setFeed({ phase: "connecting", fatal: null });
    refs.current.marks = null;
    refs.current.outboxFor = null; // nothing is written for this board until what it kept is read back
    let stopped = false;
    let conn: { stop: () => void } | null = null;
    let mentionTimer: ReturnType<typeof setTimeout> | undefined;
    let wasLive = false;
    (async () => {
      // What this browser remembers of the board, before anything is counted against it.
      // `undefined` is "could not be read" (storage refused), which is not the same as "never looked": nothing
      // is counted as news and nothing is written back, so what is stored is not overwritten by a first look.
      const marks = await loadSeen(host.storage, board).catch(() => undefined);
      if (stopped) return;
      dispatch({
        type: "seen",
        seen: marks ? marks.seen : null,
        since: marks ? marks.since : null,
        threads: marks ? marks.threads : {},
      });
      if (marks !== undefined) refs.current.marks = board;
      // What this tab kept of the unsent posts on this board comes back (and is settled by key).
      if (outbox) {
        outbox.restore().catch(() => {});
        refs.current.outboxFor = outbox;
      }
      conn = follow({
        board,
        parse: parseSSEChunk,
        onEvent: (ev: BoardEvent) => {
          if (stopped) return;
          dispatch({ type: "event", event: ev });
          if (ev.type !== "message.posted" || !ev.message) return;
          const m = ev.message;
          const s = refs.current.state;
          if (!store.isMine(s, m) && store.mentionsMe(s, m.text)) {
            // A thread that mentions me: the inbox reads its list again, once things settle.
            clearTimeout(mentionTimer);
            mentionTimer = setTimeout(
              () => !stopped && loadMentions(board).catch(() => {}),
              REFRESH_MS,
            );
            notifyFor(m);
          }
        },
        onPhase: (phase: FeedPhase, detail?: PhaseDetail) => {
          if (stopped) return;
          // No access to this board (403) is a panel, not a banner that says "reconnecting" for ever.
          setFeed(
            phase === "fatal"
              ? {
                  phase,
                  fatal: detail || {
                    reason: "forbidden",
                    httpStatus: undefined,
                    message: "",
                  },
                }
              : (v) => (v.fatal ? v : { phase, fatal: null }),
          );
        },
        onStatus: (s: LiveStatus) => {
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
            dispatch({ type: "baseline" });
            loadBoard(board).catch((e: unknown) => setLoadError(messageOf(e)));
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

  // The space last open in Team is where Team goes next time.
  useEffect(() => {
    if (
      known &&
      board &&
      settings &&
      route &&
      inTeam &&
      settings.board !== board
    )
      remember({ board }).catch(() => {});
  }, [known, board, !!route, inTeam, settings && settings.board]);

  // A thread an event named that this browser has not got: its summary is read, a few at a time.
  const staleIds = Object.keys(state.stale).slice(0, 10).join(" ");
  useEffect(() => {
    if (!api || !staleIds || !state.board) return undefined;
    const b = state.board;
    const ids = staleIds.split(" ");
    const t = setTimeout(async () => {
      const got = await Promise.allSettled(
        ids.map(
          (id): Promise<ThreadsReply> => api.threads(b, { re: id, limit: 1 }),
        ),
      );
      if (refs.current.state.board !== b) return;
      dispatch({
        type: "summaries",
        asked: ids,
        threads: got.flatMap((r) =>
          r.status === "fulfilled" ? r.value.threads || [] : [],
        ),
      });
    }, STALE_MS);
    return () => clearTimeout(t);
  }, [api, staleIds, state.board]);

  // The unsent posts are kept as they change, for a reload or a sign-out redirect.
  useEffect(() => {
    if (outbox && refs.current.outboxFor === outbox && state.board === board)
      outbox.save(state.pending);
  }, [outbox, state.pending, state.board, board]);

  // What this browser remembers of the board is written back when it changes.
  useEffect(() => {
    if (
      !state.board ||
      refs.current.marks !== state.board ||
      state.seen === null
    )
      return;
    // Other tabs of this browser keep marks too: merged by the larger value per channel and thread, never
    // by the last writer replacing the lot.
    const b = state.board;
    const mine = {
      seen: state.seen,
      since: state.since,
      threads: state.threadsSeen,
    };
    (async () => {
      const stored = await loadSeen(host.storage, b).catch(() => undefined);
      if (stored === undefined) return; // unreadable: leave what is there
      await saveSeen(host.storage, b, mergeMarks(stored, mine));
    })().catch(() => {});
  }, [state.board, state.seen, state.since, state.threadsSeen, host]);

  // ---- notifications ------------------------------------------------------------

  const here = (channel: string, root: string | null | undefined): boolean => {
    const open = refs.current.open;
    return (
      lookingNow(refs.current.covered) &&
      open.channel === channel &&
      (!open.thread || open.thread === root)
    );
  };

  function show(title: string, body: string, tag: string, to: string): void {
    // This device hears it from the gateway already, or the person asked for quiet.
    if (!gateway && (pushOn() || isQuiet())) return;
    try {
      const n = new Notification(title, { body, tag });
      n.onclick = () => {
        try {
          globalThis.focus();
        } catch {
          /* ignore */
        }
        navigate(to);
      };
    } catch {
      /* a browser that refuses the constructor (mobile Chrome) */
    }
  }

  // Someone mentioned me: who, where, and their first line.
  function notifyFor(m: Message): void {
    if (!notificationsAllowed(refs.current.notify)) return;
    const s = refs.current.state;
    if (!s.board) return;
    const root = m.re || m.id;
    if (here(m.channel, root)) return;
    show(
      `${store.nameOf(s, store.authorOf(m))} · ${store.titleOf(s, m.channel)}`,
      firstLine(m.text).slice(0, 200),
      `mention:${root}`,
      boardPath(s.board, { channel: m.channel, thread: root }),
    );
  }

  // News about my agents (a question, a failed or finished run): generic text
  // and a link, once each. What is there when the board first loads is not
  // news, and neither is what came while notifications were off: the seen-set
  // starts again when they come back on. With them off nothing here walks the
  // messages at all.
  const news = useRef<{ board: string | null; seen: Set<string> } | null>(null);
  const notifying = notificationsAllowed(refs.current.notify);
  useEffect(() => {
    if (
      !ready ||
      !login ||
      !notifying ||
      !state.channelsLoaded ||
      !state.board
    ) {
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
      show(
        NEWS_TEXT[i.kind],
        store.titleOf(state, i.channel),
        i.key,
        boardPath(state.board, { channel: i.channel, thread: i.root }),
      );
    }
  }, [
    state.messages,
    state.agents,
    state.channelsLoaded,
    state.board,
    ready,
    login,
    notifying,
  ]);

  // ---- actions ------------------------------------------------------------------

  const actions = useMemo(() => {
    if (!api || !board || !login || !outbox) return null;
    const b = board;
    const cur = (): ChatState => refs.current.state;
    // Two teams can each have a board of one name: another gateway's claims are kept apart.
    const claims = CLAIMS.at(gateway ? `${gateway}~${b}` : b);
    const calls = createTaskActions({ api, board: b, claims });
    const landed = (m: Message | null): Message | null => {
      if (m) dispatch({ type: "page", messages: [m] });
      return m;
    };
    // A tap on a message or a run that fails says so once, here, instead of
    // every button catching it in silence; the caller still sees the rejection.
    const reported =
      <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
      (...args: A): Promise<R> =>
        Promise.resolve(run(...args)).catch((e: unknown) => {
          toast(CHAT.actionFailed(messageOf(e) || String(e)));
          throw e;
        });
    const a: ChatActions = {
      // What is on screen: the channel, and the thread open beside it.
      setActive(open) {
        refs.current.open = {
          channel: (open && open.channel) || null,
          thread: (open && open.thread) || null,
        };
      },
      // A thread on a phone covers the channel: nothing in it is being read.
      setCovered(covered) {
        refs.current.covered = !!covered;
      },
      reload: () =>
        Promise.all([loadBoards(), loadBoard(b), loadSide().catch(() => {})]),
      async openChannel(channel) {
        // Read it when it was never read, or last before the feed began again (a gap may hide messages).
        if (!store.listCurrent(cur(), channel)) await loadChannel(b, channel);
      },
      async older(channel) {
        const l = cur().lists[channel];
        if (!l || !l.older) return;
        const r: ThreadsReply = await api.threads(b, {
          channel,
          limit: THREADS_PAGE,
          before: l.older,
        });
        dispatch({
          type: "threads",
          channel,
          older: true,
          threads: r.threads || [],
          next: r.older || null,
        });
      },
      // Any message of a thread opens it; the answer names its root.
      openThread: (id) => loadThread(b, id),
      // A thread longer than one read: its older replies, from its start (src/chat/thread-pages.ts).
      async olderReplies(root) {
        const s = cur();
        if (!store.hasOlderReplies(s, root)) return;
        const r = await olderReplies(api, b, root, store.oldestReply(s, root));
        dispatch({
          type: "olderReplies",
          root,
          replies: r.replies,
          complete: r.complete,
        });
      },
      // Tasks (src/team/tasks.ts). Each answer is the task's root as the board now has it, merged into the store;
      // a refusal is thrown on for the screen to word.
      taskClaims: claims,
      async loadTasks(everything) {
        dispatch({
          type: "page",
          messages: await loadTasks(api, b, {
            state: everything ? "all" : null,
          }),
        });
      },
      takeTask: async (id) => landed(await calls.take(id)),
      finishTask: async (id, epoch, note) =>
        landed(await calls.finish(id, epoch, note)),
      failTask: async (id, epoch, reason) =>
        landed(await calls.fail(id, epoch, reason)),
      giveBackTask: async (id, epoch) =>
        landed(await calls.giveBack(id, epoch)),
      skipTask: async (id) => landed(await calls.skip(id, TASKS.notNow)),
      createTask: async (channel, text) =>
        landed(await calls.create(channel, text, newKey())),
      async loadGoal(key) {
        dispatch({
          type: "page",
          messages: await loadTasks(api, b, {
            state: "all",
            label: labelOf(key),
          }),
        });
      },
      async shareGoal(channel, key, split) {
        const r = await api.createTasks(b, {
          channel,
          id: key,
          tasks: batchOf(key, split),
        });
        dispatch({ type: "page", messages: r.tasks });
      },
      // Who may read a channel (src/chat/access.ts) and the apps that post in it (src/connectors/incoming.ts).
      access: createAccess({ api, board: b, me: login }),
      incoming: createIncoming({ api, ws: workspace }),
      share: async (to) => {
        const { link } = await api.share(b, to);
        await loadShares(b);
        return link;
      },
      stopShare: async (id) => {
        await api.stopShare(b, id);
        await loadShares(b);
      },
      // files: attachments already uploaded (uploadFile), sent by id. The post has one key for
      // good (src/chat/outbox.ts): a retry after a lost response can never post twice.
      send: (post) => outbox.send(post),
      retry: (p) => outbox.retry(p.key),
      discard: (p) => outbox.discard(p.key),
      uploadFile: async (blob, { name } = {}) => {
        const r: { attachment: Attachment } = await api.uploadFile(b, blob, {
          name,
        });
        return r.attachment;
      },
      fileUrl: (id) => api.fileUrl(b, id),
      edit: reported(async (m: Message, text: string) => {
        await api.edit(b, m.id, text);
        dispatch({
          type: "patch",
          id: m.id,
          change: { text, editedAt: new Date().toISOString() },
        });
      }),
      remove: reported(async (m: Message) => {
        await api.remove(b, m.id);
        dispatch({
          type: "patch",
          id: m.id,
          change: { deleted: true, text: "", attachments: [], reactions: {} },
        });
      }),
      // `name` is a reaction's short name; mine is taken back when it is there.
      react: reported(async (m: Message, name: string) => {
        const me2 = cur().me;
        const had = ((m.reactions || {})[name] || []).includes(
          me2 ? me2.actor : "",
        );
        await api.react(b, m.id, name, { remove: had });
        const now = (cur().messages[m.id] || m).reactions || {};
        const list = (now[name] || []).filter((x) => x !== (me2 && me2.actor));
        dispatch({
          type: "patch",
          id: m.id,
          change: {
            reactions: Object.assign({}, now, {
              [name]: had ? list : list.concat(me2 ? me2.actor : []),
            }),
          },
        });
      }),
      // An answer is a reply TO the question, labelled: the agent takes it only
      // from its owner in person, which the board vouches for. One key per question,
      // so a second tap (or a second tab) posts nothing more.
      answer: reported(async (askId: string, decision: string) => {
        const r: { message: Message } = await api.post(b, {
          re: askId,
          text: ANSWER_TEXT[decision] || decision,
          labels: { answer: decision },
          id: `answer-${askId}`,
        });
        dispatch({ type: "sent", key: null, board: b, message: r.message });
      }),
      // Stopping a run is a reply to the run (one key per run: a second Stop is the first).
      stop: reported(async (runId: string) => {
        const r: { message: Message } = await api.post(b, {
          re: runId,
          text: "stop",
          labels: { answer: "cancel" },
          id: `stop-${runId}`,
        });
        dispatch({ type: "sent", key: null, board: b, message: r.message });
      }),
      // The code the sign-in page showed goes to the gateway, for the agent to
      // read once -- never onto the board, and it is not kept anywhere here. The
      // reply only says that it was handed over. Once the gateway has it the card says
      // so for good: a reply that does not post (offline just then) is tried again
      // quietly, and never shown as a failed sign-in.
      async submitLogin(askId, secret) {
        // Handed to the agent that asked, where the question names one of my own (the server keeps the
        // code for that agent alone); otherwise to my name, which keeps it for the asking agent of mine.
        const by: string = store.authorOf(cur().messages[askId]);
        const target =
          store.isAgent(by) &&
          store.ownerOf(by).toLowerCase() === String(login).toLowerCase()
            ? by.replace("/", ".")
            : login;
        await api.agentLogin(workspace, target, askId, secret);
        dispatch({ type: "loginHanded", ask: askId });
        const post = (): Promise<{ message: Message }> =>
          api.post(b, {
            re: askId,
            text: "sent",
            labels: { answer: "sent" },
            id: `sent-${askId}`,
          });
        try {
          dispatch({
            type: "sent",
            key: null,
            board: b,
            message: (await post()).message,
          });
        } catch {
          setTimeout(
            () =>
              post()
                .then((r) =>
                  dispatch({
                    type: "sent",
                    key: null,
                    board: b,
                    message: r.message,
                  }),
                )
                .catch(() => {}),
            3000,
          );
        }
      },
      cancelLogin: reported(async (askId: string) => {
        const r: { message: Message } = await api.post(b, {
          re: askId,
          text: "cancel",
          labels: { answer: "cancel" },
          id: `cancel-${askId}`,
        });
        dispatch({ type: "sent", key: null, board: b, message: r.message });
      }),
      async createChannel(channel) {
        await api.createChannel(b, channel);
        dispatch({ type: "channel", path: channel });
        return channel;
      },
      // Threads that hold these words, as the board answers them: [{message, replies, last}].
      search: (q) => api.threads(b, { text: q, limit: 50 }),
      markSeen(channel) {
        if (lookingNow(refs.current.covered))
          dispatch({ type: "markSeen", channel });
      },
      threadSeen(root) {
        if (lookingNow(false)) dispatch({ type: "threadSeen", root });
      },
    };
    return a;
  }, [
    api,
    board,
    workspace,
    login,
    gateway,
    outbox,
    loadBoards,
    loadBoard,
    loadShares,
    loadChannel,
    loadThread,
    loadSide,
  ]);

  // The lists beside the channel, worked out once per change to the channels
  // or the agents (a word added to an answer changes neither).
  const sidebar = useMemo(
    () => store.sidebar(state),
    [state.channels, state.agents, state.me, state.boards],
  );
  // The workspace a run started from this board is announced through: the board's own name.
  const boardWorkspace = board && board === defaultBoard ? workspace : board;

  // A message for one of my agents, wherever I am: written in its own channel on
  // the workspace's board (the Team screen's dev URL switch).
  const askAgent = useCallback(
    async (id: string, text: string) => {
      if (!api || !defaultBoard) throw new Error("no board");
      const r: { message: Message } = await api.post(defaultBoard, {
        channel: store.agentChannel(id),
        text,
        id: newKey(),
      });
      if (refs.current.state.board === defaultBoard)
        dispatch({ type: "sent", key: null, message: r.message });
      return r.message;
    },
    [api, defaultBoard],
  );

  // Takes back a request written to an agent that has not acted on it (a `/select` the person gave up on): it
  // is deleted, so an agent that comes back later does not act on it.
  const withdrawAgent = useCallback(
    async (message: Message | null | undefined) => {
      if (!api || !defaultBoard || !message || !message.id) return;
      await api.remove(defaultBoard, message.id);
      if (refs.current.state.board === defaultBoard)
        dispatch({
          type: "patch",
          id: message.id,
          change: { deleted: true, text: "", attachments: [], reactions: {} },
        });
    },
    [api, defaultBoard],
  );

  const value = useMemo<ChatValue>(
    () => ({
      state,
      sidebar,
      me: login,
      board,
      boards,
      defaultBoard,
      homeBoard,
      space,
      phase,
      boardWorkspace,
      live,
      snapshot,
      ready,
      loadError,
      actions,
      createBoard,
      setTeam,
      acceptShare,
      leaveShare,
      myTeams,
      askAgent,
      withdrawAgent,
      workspace,
      creating,
      setCreating,
      compose,
      setCompose,
      workTick,
      reviewTick,
      viewedTick,
      reviewReaders,
      readReview,
      needsReview,
      waitingRuns,
      feed,
      side,
    }),
    [
      state,
      sidebar,
      login,
      board,
      boards,
      defaultBoard,
      homeBoard,
      space,
      phase,
      boardWorkspace,
      live,
      snapshot,
      ready,
      loadError,
      actions,
      createBoard,
      setTeam,
      acceptShare,
      leaveShare,
      myTeams,
      askAgent,
      withdrawAgent,
      workspace,
      creating,
      compose,
      workTick,
      reviewTick,
      viewedTick,
      reviewReaders,
      readReview,
      needsReview,
      waitingRuns,
      feed,
      side,
    ],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The actions at the moment one is used: a tap can only come from a screen of an open board. */
export function opened(actions: ChatActions | null): ChatActions {
  if (!actions) throw new Error("no board");
  return actions;
}

export function useChat(): ChatValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useChat outside ChatProvider");
  return v;
}
