// src/api/roster.ts -- one person's boards and what waits on them, across every gateway they are signed in to.
//
// A person in two teams has two gateways. Each has its own boards, and each board has its own questions
// from my agents and its own mentions. This file reads them all into ONE list (the switcher's rows and
// the inbox's rows), each labelled with its gateway when more than one is in the list. It adds nothing a
// gateway does not already say: a board's attention is the same `boardItems` the open board shows
// (src/home/inbox.ts), computed over a throwaway state of that board's own reads.
//
// Every call goes through the gateway's own `api` (src/api/api.ts over src/api/gateways.ts `scopedFetch`), so what
// a gateway is asked it is asked with its own sign-in and nobody else's. A gateway that cannot be read is
// an entry with its own state and error; the others are still listed.
//
// Plain TypeScript, injected `api`s (roster.test.ts).

import { messageOf, statusOf } from "./failure.ts";
import { readsOnly } from "../chat/access.ts";
import * as store from "../chat/chat-store.ts";
import { HOME as COPY } from "../copy/index.ts";
import { firstLine } from "../chat/chat-view.ts";
import {
  boardItems,
  itemPath,
  reviewItems,
  type InboxItem,
  type WaitingReview,
} from "../home/inbox.ts";
import type { ReviewSummary } from "../review/review-shape.ts";
import type {
  ActorInfo,
  AuthConfig,
  Board,
  BoardEvent,
  BoardThread,
  Can,
  ChannelInfo,
  Share,
  WhoAmI,
  WorkspaceState,
} from "./answers.ts";
import type { Gateway } from "./gateways.ts";
import type { Marks } from "../device/settings.ts";

/** Who I am on a board, as the board answers it. */
interface BoardMe {
  actor: string;
  principal: string;
  handle: string;
  name?: string;
  can?: Can;
}

/** The reads a gateway's api answers to the roster (src/api/api.ts, over that gateway's own `scopedFetch`). */
export interface RosterApi {
  whoami(): Promise<WhoAmI | null | undefined>;
  boards(): Promise<{ boards?: readonly Board[] } | null | undefined>;
  config(): Promise<AuthConfig | null | undefined>;
  state(workspace: string): Promise<WorkspaceState | null | undefined>;
  boardMe(board: string): Promise<BoardMe>;
  threads(
    board: string,
    query: { mentions: "me"; limit: number },
  ): Promise<{ threads?: readonly BoardThread[] }>;
  boardEvents(
    board: string,
    query: { last: number; label: string },
  ): Promise<{ events?: readonly BoardEvent[] } | null | undefined>;
  actors(board: string): Promise<{ actors?: readonly ActorInfo[] }>;
  channels(board: string): Promise<{ channels?: ChannelInfo[] }>;
  shares(board: string): Promise<{ shares: readonly Share[] }>;
  reviews(
    workspace: string,
    query: { needs: "me" },
  ): Promise<{ reviews?: readonly ReviewSummary[] } | null | undefined>;
}

/** What this browser remembers of a board: `null` when it never looked. */
type SeenFor = (
  gateway: Gateway,
  board: string,
  login: string | null,
) => Promise<Marks | null>;

/** One thing that waits on me, with where it is: `board` is null for a review, which is the whole team's. */
type RosterItem = InboxItem & {
  gateway: string;
  gatewayLabel: string;
  board: string | null;
  path: string;
  title: string;
  detail: string;
};

/** One gateway as the roster read it. */
interface GatewayEntry {
  id: string;
  label: string;
  home: boolean;
  state: "signed_in" | "signed_out" | "error";
  login: string | null;
  boards: { name: string }[];
  items: RosterItem[];
  error: string | null;
}

/** A board of the switcher: `key` is its own among every gateway's. */
interface RosterRow {
  key: string;
  gateway: string;
  label: string;
  name: string;
}

/** The entries read together. */
interface RosterSnapshot {
  entries: GatewayEntry[];
  rows: RosterRow[];
  items: RosterItem[];
  labelled: boolean;
  count: number;
}

/** How many boards of one gateway are read at once. */
const AT_ONCE = 4;

/** The key of a board among every gateway's: two teams can each have a board called `ops`. */
const rowKey = (gateway: string, board: string): string =>
  `${gateway}~${board}`;

/**
 * What waits on me on one board of a gateway: `inboxItems` over that board's own reads, each item carrying
 * the sentence the row shows (`title`, `detail`) and where it is (`gateway`, `board`).
 */
async function peekBoard({
  gateway,
  api,
  board: listed,
  login,
  agents,
  reviews,
  marks,
  now,
}: {
  gateway: Gateway;
  api: RosterApi;
  board: Board;
  login: string | null;
  agents: NonNullable<WorkspaceState["agents"]>;
  reviews: readonly WaitingReview[];
  marks: Marks | null;
  now: number;
}): Promise<RosterItem[]> {
  const board = listed.name;
  const start: store.Action[] = [
    { type: "me", me: store.meOf(login) },
    { type: "boards", list: [listed] },
    { type: "board", name: board },
    { type: "agents", list: agents },
    {
      type: "seen",
      // On a board I never opened, everything in a channel I only read is new to me.
      seen: marks ? marks.seen : {},
      since: marks ? marks.since : null,
      threads: marks ? marks.threads : {},
    },
  ];
  let s = start.reduce(store.reduce, store.initial(null));
  const [who, mentions, asks, actors, shares] = await Promise.allSettled([
    api.boardMe(board),
    api.threads(board, { mentions: "me", limit: 30 }),
    api.boardEvents(board, { last: 100, label: "ask" }),
    api.actors(board),
    listed.from ? { shares: [] } : api.shares(board),
  ]);
  if (who.status === "fulfilled")
    s = store.reduce(s, { type: "me", me: store.meOf(login, who.value) });
  if (shares.status === "fulfilled")
    s = store.reduce(s, { type: "shares", shares: shares.value.shares });
  // Only the news of a channel needs the channels.
  if (
    who.status === "fulfilled" &&
    (readsOnly(who.value.can ?? null) || listed.from || s.shares.length)
  )
    s = store.reduce(s, {
      type: "channels",
      list: (await api.channels(board)).channels,
    });
  if (actors.status === "fulfilled")
    s = store.reduce(s, { type: "actors", list: actors.value.actors || [] });
  if (asks.status === "fulfilled")
    s = store.reduce(s, {
      type: "page",
      messages: ((asks.value && asks.value.events) || []).flatMap((e) =>
        e.message ? [e.message] : [],
      ),
    });
  if (mentions.status === "fulfilled")
    s = store.reduce(s, {
      type: "mentions",
      threads: mentions.value.threads || [],
      now,
    });
  if (
    who.status === "rejected" &&
    mentions.status === "rejected" &&
    asks.status === "rejected"
  )
    throw who.reason;
  return boardItems(s, now, reviews).map((i) => {
    const who = ("agent" in i ? i.agent : "") || ("by" in i ? i.by : "");
    const where = store.titleOf(s, i.channel);
    return {
      ...i,
      id: `${gateway.id}~${board}~${i.id}`,
      gateway: gateway.id,
      gatewayLabel: gateway.label,
      board,
      path: itemPath(board, i),
      title: who ? store.nameOf(s, who) : where,
      detail:
        i.kind === "news"
          ? COPY.news(i.posts)
          : i.kind === "mention" && i.text
            ? `${firstLine(i.text)} · ${where}`
            : where,
    };
  });
}

/** Runs `fn` over `list`, `AT_ONCE` at a time, each result settled. */
async function inBatches<T, R>(
  list: readonly T[],
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = [];
  for (let i = 0; i < list.length; i += AT_ONCE)
    out.push(...(await Promise.allSettled(list.slice(i, i + AT_ONCE).map(fn))));
  return out;
}

/**
 * One gateway, read: {id, label, home, state, login, boards, items, error}. `state` is `signed_in`,
 * `signed_out` (it does not know this browser) or `error` (it could not be asked: a failure of the network
 * is not a sign-out). `seenFor(gateway, board)` is what this browser remembers of a board (settings.ts).
 */
async function readGateway({
  gateway,
  api,
  seenFor = async () => null,
  now = Date.now(),
}: {
  gateway: Gateway;
  api: RosterApi;
  seenFor?: SeenFor;
  now?: number;
}): Promise<GatewayEntry> {
  const base = {
    id: gateway.id,
    label: gateway.label,
    home: gateway.home,
    login: null,
    boards: [],
    items: [],
    error: null,
  };
  let who: WhoAmI | null | undefined;
  try {
    who = await api.whoami();
  } catch (e) {
    return {
      ...base,
      state: statusOf(e) === 401 ? "signed_out" : "error",
      error: messageOf(e) || String(e),
    };
  }
  const login: string | null = (who && (who.login || who.agent)) || null;
  try {
    const listed = await api.boards();
    const boards = [...((listed && listed.boards) || [])].sort((x, y) =>
      x.name.localeCompare(y.name),
    );
    // The agents of the gateway's workspace: a question is mine only when one of MY agents asked it.
    let agents: NonNullable<WorkspaceState["agents"]> = [];
    let reviews: readonly ReviewSummary[] = [];
    const cfg = await api.config().catch(() => null);
    const ws = cfg && cfg.workspace;
    if (ws) {
      const [side, waiting] = await Promise.allSettled([
        api.state(ws),
        api.reviews(ws, { needs: "me" }),
      ]);
      if (side.status === "fulfilled")
        agents = (side.value && side.value.agents) || [];
      if (waiting.status === "fulfilled")
        reviews = ((waiting.value && waiting.value.reviews) || []).filter(
          (r) => r.state !== "closed",
        );
    }
    const peeked = await inBatches(boards, async (b) =>
      peekBoard({
        gateway,
        api,
        board: b,
        login,
        agents,
        reviews,
        marks: await seenFor(gateway, b.name, login),
        now,
      }),
    );
    const asked = reviewItems(reviews, login).map(
      (i): RosterItem => ({
        ...i,
        id: `${gateway.id}~${i.id}`,
        gateway: gateway.id,
        gatewayLabel: gateway.label,
        board: null,
        path: itemPath(null, i),
        detail: i.repo,
      }),
    );
    const items = [
      ...asked,
      ...peeked.flatMap((r) => (r.status === "fulfilled" ? r.value : [])),
    ];
    return { ...base, state: "signed_in", login, boards, items };
  } catch (e) {
    return {
      ...base,
      state: statusOf(e) === 401 ? "signed_out" : "error",
      login,
      error: messageOf(e) || String(e),
    };
  }
}

/**
 * The gateways read together. `gateways` is the worker's list ([{id, label, home, signedIn}]); one it holds no
 * session cookie for is `signed_out` without being asked. `apiFor(id)` is that gateway's own api.
 */
async function readRoster({
  gateways,
  apiFor,
  seenFor,
  now = Date.now(),
}: {
  gateways: readonly Gateway[];
  apiFor: (id: string) => RosterApi;
  seenFor?: SeenFor;
  now?: number;
}): Promise<RosterSnapshot> {
  const entries: GatewayEntry[] = await Promise.all(
    gateways.map((g) =>
      g.signedIn || g.home
        ? readGateway({ gateway: g, api: apiFor(g.id), seenFor, now })
        : {
            id: g.id,
            label: g.label,
            home: g.home,
            state: "signed_out",
            login: null,
            boards: [],
            items: [],
            error: null,
          },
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
function snapshotOf(entries: readonly GatewayEntry[]): RosterSnapshot {
  const signed = entries.filter((e) => e.state === "signed_in");
  const rows = signed.flatMap((e) =>
    e.boards.map((b) => ({
      key: rowKey(e.id, b.name),
      gateway: e.id,
      label: e.label,
      name: b.name,
    })),
  );
  const items = signed.flatMap((e) => e.items).sort((a, b) => b.at - a.at);
  return {
    entries: [...entries],
    rows,
    items,
    labelled: signed.length > 1,
    count: items.filter((i) => i.hot).length,
  };
}

/** What waits on other boards than `open` ({gateway, board}): that board, and its team's reviews, the page already counts live. */
const elsewhere = (
  snapshot: RosterSnapshot | null | undefined,
  open?: { gateway: string; board: string } | null,
): RosterItem[] =>
  snapshot
    ? snapshot.items.filter(
        (i) =>
          !(
            open &&
            i.gateway === open.gateway &&
            (i.board === null || i.board === open.board)
          ),
      )
    : [];

/** The rows of the switcher, each with the label of its gateway when the list spans more than one, else null. */
const rowsOf = (
  snapshot?: RosterSnapshot | null,
): (RosterRow & { gatewayLabel: string | null })[] =>
  snapshot
    ? snapshot.rows.map((r) => ({
        ...r,
        gatewayLabel: snapshot.labelled ? r.label : null,
      }))
    : [];

export { readGateway, readRoster, snapshotOf, elsewhere, rowsOf };
