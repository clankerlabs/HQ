// The board's log: every change of it is an event, and every other table follows from them. What appends an event does it
// inside a transaction, so an event and what follows from it land together or not at all.
import type { People } from "./people.ts";
import type { Store } from "./store.ts";
import { clean } from "./support.ts";
import type { SyncRecords } from "./sync-records.ts";
import type { Tables } from "./tables.ts";
import type {
  BoardEvent,
  EventPayloads,
  EventType,
  NewEvent,
} from "./types.ts";

interface Parts {
  readonly store: Store;
  readonly now: () => number;
  readonly tables: Tables;
  readonly people: People;
  readonly syncRecords: SyncRecords;
}

export function createLog({ store, now, tables, people, syncRecords }: Parts) {
  const waiting = new Set<() => void>();

  /** Brings the tables to where the event leaves them. */
  function apply(event: BoardEvent): void {
    if (event.type === "actor.seen") people.apply(event.payload);
    if (event.type === "channel.created" || event.type === "message.posted")
      tables.addChannel(event.payload.channel);
    if (event.type === "message.posted")
      tables.countPost(
        event.payload.channel,
        event.index,
        event.payload.re === null,
      );
    tables.apply(event);
    syncRecords.apply(event);
  }

  /** Appends one event, and answers its place in the log. */
  function append<T extends EventType>(
    type: T,
    payload: EventPayloads[T],
    id: string = crypto.randomUUID(),
  ): number {
    const index = tables.position() + 1;
    const createdAt = now();
    store.rows(
      "insert into board_events (idx, event_id, type, payload, created_at) values (?, ?, ?, ?, ?)",
      index,
      clean(id),
      type,
      JSON.stringify(payload),
      createdAt,
    );
    apply({ index, id, type, payload, createdAt } as BoardEvent);
    return index;
  }

  return {
    append,
    appendAll(events: readonly NewEvent[]): void {
      for (const { type, payload } of events) append(type, payload);
    },
    /** Appends an event whose id says it all, unless a try before this one did. Says whether it was this one. */
    appendOnce<T extends EventType>(
      type: T,
      payload: EventPayloads[T],
      id: string,
    ): boolean {
      if (
        store.first(
          "select 1 as found from board_events where event_id = ?",
          clean(id),
        )
      )
        return false;
      append(type, payload, id);
      return true;
    },
    /** The events at the places `from` to `to`, both included. */
    between: (from: number, to: number): BoardEvent[] =>
      store
        .rows<{
          index: number;
          id: string;
          type: EventType;
          payload: string;
          createdAt: number;
        }>(
          'select idx as "index", event_id as id, type, payload, created_at as createdAt from board_events where idx >= ? and idx <= ? order by idx',
          from,
          to,
        )
        .map(
          (row) => ({ ...row, payload: JSON.parse(row.payload) }) as BoardEvent,
        ),
    /** Wakes whoever waits for the log to grow: called once a write has landed. */
    wake(): void {
      for (const resume of [...waiting]) resume();
    },
    /** Waits up to `ms` for the next write to land, or until `signal` aborts. */
    untilWrite: (ms: number, signal: AbortSignal): Promise<void> =>
      new Promise((resolve) => {
        const done = (): void => {
          waiting.delete(done);
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        waiting.add(done);
        signal.addEventListener("abort", done, { once: true });
      }),
  };
}
export type Log = ReturnType<typeof createLog>;
