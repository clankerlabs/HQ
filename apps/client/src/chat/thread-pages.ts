// src/chat/thread-pages.ts -- a thread longer than one read.
//
// The board answers a thread with its NEWEST replies, at most 500. It has no
// way to go back from there: its other page reads FORWARD, the first replies
// after a given message (the root included). So the older replies of a long
// thread are read from its start, a page at a time, until a page reaches the
// oldest reply already shown. Then nothing lies between, and the store has the
// whole thread. Plain TypeScript, no React (thread-pages.test.ts).

/** A reply as this module reads it: only its id matters here. */
interface Reply {
  readonly id: string;
}

/** The part of the board client this module calls. */
export interface ThreadApi<R extends Reply> {
  thread(
    board: string,
    root: string,
    opts: { after?: string; limit?: number },
  ): Promise<{ replies?: readonly R[] } | null | undefined>;
}

/** The result of reading a thread's older replies. */
export interface OlderReplies<R extends Reply> {
  replies: R[];
  complete: boolean;
}

/** The most replies one read of a thread brings; a read that is full may have left older ones. */
export const THREAD_LIMIT = 500;
// A thread this long is not read in one go: 40 pages are 20,000 replies.
const MAX_PAGES = 40;

/** Was the newest read full, so that older replies may be waiting? */
export const maybeMore = (replies: unknown): boolean =>
  Array.isArray(replies) && replies.length >= THREAD_LIMIT;

/**
 * The replies older than `oldest` (a reply id, or null for none known), read from the root forward.
 * Answers {replies, complete}: `complete` when a page reached `oldest` (or the thread's end), so no gap is left.
 */
export async function olderReplies<R extends Reply>(
  api: ThreadApi<R>,
  board: string,
  root: string,
  oldest: string | null | undefined,
): Promise<OlderReplies<R>> {
  const out: R[] = [];
  let after = root;
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const r = await api.thread(board, root, { after, limit: THREAD_LIMIT });
    const page = (r && r.replies) || [];
    out.push(...page);
    if (oldest && page.some((m) => m.id === oldest))
      return { replies: out, complete: true };
    if (page.length < THREAD_LIMIT) return { replies: out, complete: true };
    const last = page[page.length - 1];
    if (!last) break;
    after = last.id;
  }
  return { replies: out, complete: false };
}
