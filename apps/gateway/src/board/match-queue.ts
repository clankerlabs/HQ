// What waits for a registrant to pull it: its watchers' matches, its sync's events, and its sync's inbox. A match waits in
// its queue until it is leased, run, and acked, one at a time for each queue and thread, so a thread's events reach a
// watcher in order.
import { randomBytes } from "node:crypto";
import type { Store } from "./store.ts";

/** How many matches one registrant may have waiting: a registrant that stopped pulling loses its oldest, not the board its storage. */
const WAITING_MAX = 5000;
/** How long a pulled match is its puller's before someone may pull it again. */
const LEASE_MS = 300_000;
/** Tries a match gets before it is given up on. */
const TRIES = 5;
/** After an error, a match waits 1 second, doubling to 30. */
const retryDelay = (attempts: number): number =>
  Math.min(30_000, 1000 * 2 ** (attempts - 1));

interface Row {
  readonly id: string;
  readonly queue: string;
  readonly thread: string;
  readonly data: string;
  readonly lease: string | null;
  readonly leaseUntil: number | null;
  readonly retryAt: number | null;
  readonly attempts: number;
}
/** A match leased to whoever pulled it: `attempt` counts the tries before this one. */
export interface Leased<T> {
  readonly id: string;
  readonly queue: string;
  readonly thread: string;
  readonly lease: string;
  readonly attempt: number;
  readonly data: T;
}
export interface Pull<T> {
  readonly limit: number;
  /** Which queues it reads. */
  readonly reads: (queue: string) => boolean;
  /** Whether the registrant may still have a match: one it may not is dropped. */
  readonly allows: (data: T, queue: string) => boolean;
}
/** How a pulled match went. */
export interface Outcome {
  readonly lease: string;
  readonly error?: string | undefined;
  /** Never to be tried again, whatever the error. */
  readonly skip?: boolean | undefined;
}

export function createMatchQueue(store: Store, now: () => number) {
  const remove = (id: string): void => {
    store.rows("delete from board_matches where id = ?", id);
  };
  function giveUp(id: string, queue: string, why: string): void {
    console.warn(
      `[board] a registrant's ${queue} gave up on an item after ${TRIES} tries: ${why}`,
    );
    remove(id);
  }
  return {
    add(
      owner: string,
      queue: string,
      thread: string,
      id: string,
      data: unknown,
    ): void {
      store.rows(
        "insert or ignore into board_matches (id, owner, queue, thread, data) values (?, ?, ?, ?, ?)",
        id,
        owner,
        queue,
        thread,
        JSON.stringify(data),
      );
      // Past the most it may have waiting, the oldest that nobody holds go first.
      store.rows(
        `delete from board_matches where owner = ? and lease is null and rowid in (
           select rowid from board_matches where owner = ? order by rowid desc limit -1 offset ?)`,
        owner,
        owner,
        WAITING_MAX,
      );
    },
    /** What `owner` may run now: the oldest match of each queue and thread, when nobody holds it and its wait after an error is over. */
    pull<T>(owner: string, { limit, reads, allows }: Pull<T>): Leased<T>[] {
      const at = now();
      return store.transaction(() => {
        const heads = store.rows<Row>(
          `select m.id, m.queue, m.thread, m.data, m.lease, m.lease_until as leaseUntil, m.retry_at as retryAt, m.attempts from board_matches m
           where m.owner = ? and m.rowid = (select min(n.rowid) from board_matches n where n.owner = m.owner and n.queue = m.queue and n.thread = m.thread)
           order by m.rowid`,
          owner,
        );
        const pulled: Leased<T>[] = [];
        for (const {
          id,
          queue,
          thread,
          lease,
          leaseUntil,
          retryAt,
          ...head
        } of heads) {
          if (pulled.length >= limit) break;
          if (!reads(queue) || (leaseUntil ?? 0) > at || (retryAt ?? 0) > at)
            continue;
          // A lease that ran out was a try that never answered.
          const attempts = head.attempts + (lease === null ? 0 : 1);
          const data = JSON.parse(head.data) as T;
          if (lease !== null && attempts >= TRIES)
            giveUp(id, queue, "its lease ran out each time");
          else if (!allows(data, queue)) remove(id);
          else {
            const token = randomBytes(16).toString("hex");
            store.rows(
              "update board_matches set lease = ?, lease_until = ?, retry_at = null, attempts = ? where id = ?",
              token,
              at + LEASE_MS,
              attempts,
              id,
            );
            pulled.push({
              id,
              queue,
              thread,
              lease: token,
              attempt: attempts,
              data,
            });
          }
        }
        return pulled;
      });
    },
    /** Records how a pulled match went. `gone` is one that does not wait any more, `stale` one that was pulled again since. */
    settle: (
      owner: string,
      id: string,
      { lease, error, skip }: Outcome,
    ): "settled" | "gone" | "stale" =>
      store.transaction(() => {
        const found = store.first<Pick<Row, "queue" | "lease" | "attempts">>(
          "select queue, lease, attempts from board_matches where id = ? and owner = ?",
          id,
          owner,
        );
        if (!found) return "gone";
        if (found.lease !== lease) return "stale";
        const attempts = found.attempts + 1;
        if (skip || error === undefined) remove(id);
        else if (attempts >= TRIES) giveUp(id, found.queue, error);
        else
          store.rows(
            "update board_matches set lease = null, lease_until = null, attempts = ?, retry_at = ? where id = ?",
            attempts,
            now() + retryDelay(attempts),
            id,
          );
        return "settled";
      }),
  };
}
export type MatchQueue = ReturnType<typeof createMatchQueue>;
