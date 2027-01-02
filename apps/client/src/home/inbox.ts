// src/home/inbox.ts -- what is waiting on me (Home's "Needs you"): the questions my agents ask (a
// permission, a sign-in), the reviews that need me, the threads that mention me,
// my agents' failed runs, and new posts in a channel where only some people write. Plain TypeScript over the store's state and the reviews the
// gateway says need me (inbox.test.ts).
//
// A thing is here ONCE. A review's news also reaches me as a mention in its board
// thread; while the review itself waits on me, that mention is the same thing and is left out.
//
// `hot` marks what needs ME: an answer, or a thread with something in it I have not
// read, because it mentions me or an answer in it failed (the read position is this
// browser's, per board and thread: chat-store.ts `threadUnread`). Newest first.

import type { Message } from "../api/answers.ts";
import { manages, writable } from "../chat/access.ts";
import { askSubject } from "../chat/ask-text.ts";
import { draftOf } from "../chat/reply-draft.ts";
import { reviewPath } from "../review/review.ts";
import type { ReviewSummary } from "../review/review-shape.ts";
import { boardPath } from "../team/workspace.ts";
import {
  agentChannel,
  at,
  authorOf,
  sharedWith,
  type ChatState,
  type Me,
  isMyAgents,
  isRun,
  latestRun,
  ownerOf,
  tagOf,
  threadUnread,
  unreadOf,
  waitingAsks,
} from "../chat/chat-store.ts";

// A run that failed longer ago than this is history, not something to look at.
const FAILED_MS = 24 * 60 * 60 * 1000;

/** A question my agent asks (a permission, a sign-in). */
export interface AskItem {
  readonly kind: "ask" | "login";
  readonly id: string;
  readonly ask: string;
  readonly channel: string;
  readonly root: string;
  readonly agent: string;
  /** What it wants to do, in plain text: read before Allow is tapped. */
  readonly wants: string;
  readonly at: number;
  readonly hot: true;
}

/** A run of my agent that failed. */
interface FailedItem {
  readonly kind: "failed";
  readonly id: string;
  readonly channel: string;
  readonly root: string;
  readonly agent: string;
  readonly at: number;
  /** Until I have seen it. */
  readonly hot: boolean;
}

/** A thread that mentions me. */
export interface MentionItem {
  readonly kind: "mention";
  readonly id: string;
  readonly channel: string;
  readonly root: string;
  readonly by: string;
  readonly text: string;
  /** The review this thread is about, when it is one: the row opens the review. */
  readonly review: string | null;
  readonly at: number;
  readonly hot: boolean;
}

/** New posts in a channel where only some people write: an announcement is for everyone who reads it. */
interface NewsItem {
  readonly kind: "news";
  readonly id: string;
  readonly channel: string;
  readonly posts: number;
  readonly at: number;
  readonly hot: true;
}

/** A review that needs me. */
interface ReviewItem {
  readonly kind: "review";
  readonly id: string;
  readonly review: string;
  readonly title: string;
  readonly repo: string;
  readonly by: string;
  readonly files: number;
  readonly added: number;
  readonly removed: number;
  /** My own conversation it was asked for in: it is read and decided there. */
  readonly conversation: Conversation | null;
  readonly at: number;
  readonly hot: true;
}

/** One of my conversations with an agent of mine. */
interface Conversation {
  readonly channel: string;
  readonly root: string;
}

/** Where a review belongs in my conversations: only one my own agent opened there is mine to read there. */
const conversationOf = (
  r: Pick<ReviewSummary, "author_agent" | "asked_in">,
  me: string | null | undefined,
): Conversation | null =>
  me &&
  r.asked_in &&
  r.author_agent &&
  ownerOf(r.author_agent).toLowerCase() === me.toLowerCase()
    ? { channel: agentChannel(r.author_agent), root: r.asked_in }
    : null;

/** What the inbox reads of a review (`GET /w/:ws/reviews?needs=me`). */
export type WaitingReview = Pick<
  ReviewSummary,
  | "id"
  | "title"
  | "repo"
  | "author"
  | "author_agent"
  | "updated_at"
  | "files"
  | "added"
  | "removed"
  | "asked_in"
>;

/** One line of a board's inbox. `hot` marks what needs me. */
type BoardItem = AskItem | FailedItem | MentionItem | NewsItem;
export type InboxItem = BoardItem | ReviewItem;

const reviewItems = (
  reviews: readonly WaitingReview[],
  me: string | null | undefined,
): ReviewItem[] =>
  reviews.map((r) => ({
    kind: "review",
    id: `review:${r.id}`,
    review: r.id,
    title: r.title,
    repo: r.repo,
    by: r.author_agent || r.author,
    files: r.files,
    added: r.added,
    removed: r.removed,
    conversation: conversationOf(r, me),
    at: r.updated_at,
    hot: true,
  }));

const newestFirst = (a: InboxItem, b: InboxItem) => b.at - a.at;

/** Where a row opens: the review, or the thread on its board. */
const itemPath = (board: string | null, i: InboxItem): string =>
  i.kind === "review" && i.conversation && board
    ? boardPath(board, {
        channel: i.conversation.channel,
        thread: i.conversation.root,
      })
    : i.kind === "review" || (i.kind === "mention" && i.review)
      ? reviewPath(i.review)
      : board
        ? boardPath(board, {
            channel: i.channel,
            thread: i.kind === "news" ? null : i.root,
          })
        : "/";

/** What a board holds for me; `reviews` are the ones listed beside it. */
function boardItems(
  state: ChatState,
  now: number = Date.now(),
  reviews: readonly WaitingReview[] = [],
): BoardItem[] {
  const me = state.me;
  if (!me) return [];
  const out: BoardItem[] = [];
  for (const a of waitingAsks(state, now)) {
    const m = a.message;
    out.push({
      kind: a.kind === "login" ? "login" : "ask",
      id: `ask:${m.id}`,
      ask: m.id,
      channel: m.channel,
      root: m.re || m.id,
      agent: a.agent,
      wants: a.kind === "login" ? "" : askSubject(m.text),
      at: at(m),
      hot: true,
    });
  }
  for (const m of Object.values(state.messages)) {
    if (
      !isRun(m) ||
      m.deleted ||
      m.labels?.run !== "failed" ||
      !isMyAgents(state, m)
    )
      continue;
    const when = Math.max(at(m), m.editedAt ? Date.parse(m.editedAt) || 0 : 0);
    if (now - when > FAILED_MS) continue;
    const root = m.re || m.id;
    // Asked again since: what counts is how the newest answer went.
    if ((latestRun(state, root)?.id ?? m.id) !== m.id) continue;
    out.push({
      kind: "failed",
      id: `failed:${m.id}`,
      channel: m.channel,
      root,
      agent: authorOf(m),
      at: when,
      hot: threadUnread(state, root),
    });
  }
  for (const id of state.mentions.ids) {
    const root = state.messages[id];
    if (!root || root.deleted) continue;
    const s = state.summaries[id];
    const last = s && s.last ? state.messages[s.last] : null;
    // A thread only I (and my agents) wrote in is me talking to my own agent, not someone calling me.
    const mine = (m: Message | null | undefined) =>
      !m || !!(m.by && m.by.principal === me.principal);
    if (mine(root) && mine(last)) continue;
    const newest = last || root;
    const review = root.labels?.review || null;
    if (review && reviews.some((r) => r.id === review)) continue;
    // The line says who called me and what they said; once I answered, whose thread it is.
    const tag = tagOf(state, id);
    const said = tag || (mine(root) ? newest : root);
    // A reply I had drafted waits for me until I answered, read or not.
    const drafted = !!tag && !!draftOf(state, tag, now);
    out.push({
      kind: "mention",
      id: `mention:${id}`,
      channel: root.channel,
      root: id,
      by: authorOf(said),
      text: said.text,
      review,
      at: at(newest),
      hot: !mine(newest) && (drafted || threadUnread(state, id)),
    });
  }
  for (const path of Object.keys(state.channels)) {
    const posts =
      me.can &&
      !path.startsWith("agents/") &&
      (!writable(me.can, path) || looksAfter(state, me, path))
        ? unreadOf(state, path)
        : 0;
    // The board does not say when a channel was last written in: news stands under what waits for an answer.
    if (posts)
      out.push({
        kind: "news",
        id: `news:${path}`,
        channel: path,
        posts,
        at: 0,
        hot: true,
      });
  }
  return out.sort(newestFirst);
}

/** Is a channel between two companies mine to look after: I manage it here, or I added it from the other company's link? */
function looksAfter(state: ChatState, me: Me, path: string): boolean {
  if (sharedWith(state, path)) return manages(me.can, path);
  const open = state.boards?.find((b) => b.name === state.board);
  return !!open?.from && open.creator?.toLowerCase() === me.login.toLowerCase();
}

/** The open board's inbox: what it holds for me and the reviews that need me, newest first. */
function inboxItems(
  state: ChatState,
  now: number = Date.now(),
  reviews: readonly WaitingReview[] = [],
): InboxItem[] {
  return state.me
    ? [
        ...reviewItems(reviews, state.me.handle),
        ...boardItems(state, now, reviews),
      ].sort(newestFirst)
    : [];
}

export { inboxItems, boardItems, reviewItems, itemPath };
