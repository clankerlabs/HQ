// src/chat/outbox.ts -- the posts of mine that are not yet on the board: sending them, settling the
// ones whose answer was lost, and keeping the unsent ones for this tab
// (the lifecycle itself is src/chat/outbox-lifecycle.ts, the state is `pending` of src/chat/chat-store.ts).
//
// A post has ONE key, made when the person presses send. It is the post's `id` on the board and
// every retry sends it again: the board answers a repeated key with the message it already holds,
// so a retry after a lost response can never post twice. A request that is not answered in time
// is cut off (src/api/api.ts) and the post becomes UNKNOWN: it is read back by its key, and the
// feed settles it too (the message with that id arrives). Plain TypeScript (outbox.test.ts).

import { isObject } from "@clankerlabs/common/core/values";
import { messageOf } from "../api/failure.ts";
import type { Attachment, Labels, Message } from "../api/answers.ts";
import type { Api } from "../api/api.ts";
import type { Action, PendingPost } from "./chat-store.ts";
import { classify } from "./outbox-lifecycle.ts";

const SEND_TIMEOUT_MS = 15000;
// The most posts one board keeps for a tab: a person does not have more unsent than that.
const KEEP = 30;

/** A post as the person sends it. */
export interface PostToSend {
  readonly channel: string;
  readonly re?: string | null;
  readonly text: string;
  readonly files?: readonly Attachment[];
  readonly labels?: Labels;
}

/** The calls of the board's api this module makes. */
type OutboxApi = Pick<Api, "post" | "thread">;

/** The three calls of session storage this module makes. */
export type OutboxStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Where one person's unsent posts on one board are kept (session storage: this tab, until it closes). */
export const outboxKey = (
  login: string | null | undefined,
  board: string,
  gateway = "",
): string =>
  `clanker-outbox:${String(login || "").toLowerCase()}:${gateway ? `${gateway}~` : ""}${board}`;

/** The key of a new post: unique per press of send. */
export const newPostKey = (): string =>
  `app-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;

function defaultStorage(): OutboxStorage | null {
  try {
    return globalThis.sessionStorage || null;
  } catch {
    return null; // storage refused (private mode, a blocked frame)
  }
}

/**
 * createOutbox({ api, board, login, gateway?, dispatch, getPending, storage?, newKey?, now?, timeoutMs? })
 *
 *   send({channel, re, text, files, labels})  press-send: shown at once, posted, -> the message or null
 *   retry(key)                        again, with the SAME key (only for an unknown or failed post)
 *   discard(key)                      gives up on an unknown or failed post
 *   restore()                         what this tab kept for this person and board, settled
 *   settle()                          the connection is back: read back every post with no answer
 *   save(pending)                     keeps the pending posts (call it when they change)
 *
 * `dispatch` takes the store's actions (src/chat/chat-store.ts); every one that answers a request
 * names this board, so an answer that comes after the person moved to another board is dropped.
 */
export interface OutboxOptions {
  readonly api: OutboxApi;
  readonly board: string;
  readonly login: string | null | undefined;
  readonly gateway?: string;
  readonly dispatch: (action: Action) => void;
  readonly getPending: () => readonly PendingPost[];
  readonly storage?: OutboxStorage | null;
  readonly newKey?: () => string;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export function createOutbox({
  api,
  board,
  login,
  gateway = "",
  dispatch,
  getPending,
  storage,
  newKey = newPostKey,
  now = Date.now,
  timeoutMs = SEND_TIMEOUT_MS,
}: OutboxOptions) {
  const store = storage === undefined ? defaultStorage() : storage;
  const inflight = new Set<string>(); // keys with a request out: a second tap in the same breath sends nothing

  // The board holds it? Ask by its key. A 404 is "not there (yet)"; any other failure leaves it unknown.
  async function reconcile(key: string): Promise<void> {
    try {
      const r = await api.thread(board, key, { limit: 100 });
      const views = [r.message, ...(r.replies || [])].filter(
        (m): m is Message => !!m,
      );
      const mine = views.find((m) => m.id === key);
      if (mine) dispatch({ type: "sent", key, board, message: mine });
      else if (r.message) {
        // It is there but not in the first page of its thread: the thread read settles it.
        dispatch({
          type: "thread",
          message: r.message,
          replies: r.replies || [],
        });
        dispatch({ type: "discard", key });
      }
    } catch {
      /* not there, or still offline: it stays unknown, and Retry is safe */
    }
  }

  async function attempt(
    item: Pick<
      PendingPost,
      "key" | "channel" | "re" | "text" | "attachments" | "labels"
    >,
  ): Promise<Message | null> {
    const key = item.key;
    if (inflight.has(key)) return null;
    inflight.add(key);
    try {
      const r = await api.post(
        board,
        {
          channel: item.channel,
          re: item.re,
          text: item.text,
          attachments: (item.attachments || []).map((f) => f.id),
          labels: item.labels,
          id: key,
        },
        { timeoutMs },
      );
      dispatch({ type: "sent", key, board, message: r.message });
      return r.message;
    } catch (e) {
      if (classify(e) === "refused") {
        dispatch({ type: "sendRefused", key, board, error: messageOf(e) });
      } else {
        dispatch({ type: "sendLost", key, board });
        await reconcile(key);
      }
      return null;
    } finally {
      inflight.delete(key);
    }
  }

  return {
    async send({
      channel,
      re = null,
      text,
      files = [],
      labels,
    }: PostToSend): Promise<Message | null> {
      const key = newKey();
      dispatch({
        type: "sending",
        key,
        board,
        channel,
        re,
        text,
        attachments: files,
        labels,
        now: now(),
      });
      return attempt({ key, channel, re, text, attachments: files, labels });
    },
    async retry(key: string): Promise<Message | null> {
      const item = getPending().find((p) => p.key === key);
      if (
        !item ||
        inflight.has(key) ||
        (item.state !== "unknown" && item.state !== "failed")
      )
        return null;
      dispatch({
        type: "sending",
        key,
        board,
        channel: item.channel,
        re: item.re,
        text: item.text,
        now: now(),
      });
      return attempt(item);
    },
    discard(key: string): void {
      dispatch({ type: "discard", key });
    },
    // The connection is back: every post with no answer is read back by its key.
    async settle(): Promise<void> {
      await Promise.all(
        getPending()
          .filter((p) => p.state === "unknown" && !inflight.has(p.key))
          .map((p) => reconcile(p.key)),
      );
    },
    async restore(): Promise<void> {
      const raw = store
        ? readItems(store, outboxKey(login, board, gateway))
        : [];
      if (!raw.length) return;
      dispatch({ type: "outbox", board, items: raw });
      // Whatever was in flight when the page went away may have landed: ask the board by key.
      await Promise.all(
        raw.flatMap((p) =>
          isObject(p) && p.state !== "failed" && typeof p.key === "string"
            ? [reconcile(p.key)]
            : [],
        ),
      );
    },
    save(pending: readonly PendingPost[]): void {
      if (!store) return;
      const k = outboxKey(login, board, gateway);
      try {
        if (!pending.length) store.removeItem(k);
        else
          store.setItem(
            k,
            JSON.stringify({ v: 1, items: pending.slice(-KEEP) }),
          );
      } catch {
        /* full or refused: the posts are still in memory for this page */
      }
    },
  };
}

function readItems(store: OutboxStorage, key: string): unknown[] {
  try {
    const v: unknown = JSON.parse(store.getItem(key) || "null");
    return isObject(v) && v.v === 1 && Array.isArray(v.items) ? v.items : [];
  } catch {
    return [];
  }
}
