// The feed: the board's log as a subscriber follows it, each event with its message as it was then, or as it is now.
import type { BoardEventView } from "@vercel/board";
import {
  type Asker,
  type Filters,
  type FilterReader,
  hasCriteria,
} from "./filters.ts";
import type { Log } from "./log.ts";
import {
  authorOfEvent,
  concernedMessageId,
  eventView,
  linkedIds,
  linksOf,
  own,
} from "./model.ts";
import { actorsIn, type People } from "./people.ts";
import type { Tables } from "./tables.ts";
import type { BoardEvent, EventType, Labels, Message } from "./types.ts";
import type { Views } from "./views.ts";

/** What the board notes for itself: shown only to who asks for all. */
const BOOKKEEPING: ReadonlySet<EventType> = new Set([
  "actor.seen",
  "message.synced",
  "message.files_synced",
  "task.renewed",
]);
/** Events a read takes from the log at a time, and how many such pages a read of its end goes back. */
const PAGE = 200;
const LAST_PAGES = 10;

interface Parts {
  readonly now: () => number;
  readonly tables: Tables;
  readonly people: People;
  readonly log: Log;
  readonly views: Views;
  readonly filters: FilterReader;
}
export interface FeedQuery {
  readonly filters: Filters;
  readonly asker: Asker;
  /** With the board's own bookkeeping, and events that are about no message. */
  readonly all: boolean;
}

/** An event with what it says of its message brought up to `message`, as it is now; null for one whose point is gone. */
function asNow(event: BoardEvent, message: Message): BoardEvent | null {
  switch (event.type) {
    case "message.posted": {
      const { payload } = event;
      const { text, labels, attachments, links } = message;
      return {
        ...event,
        payload: {
          ...payload,
          text,
          labels,
          ...(payload.attachments ? { attachments } : {}),
          ...(payload.links ? { links } : {}),
        },
      };
    }
    case "message.edited":
      return { ...event, payload: { ...event.payload, text: message.text } };
    case "message.linked":
      return { ...event, payload: { ...event.payload, links: message.links } };
    case "labels.changed": {
      const set: Labels = Object.fromEntries(
        Object.entries(event.payload.set).filter(
          ([key, value]) => own(message.labels, key) === value,
        ),
      );
      return { ...event, payload: { ...event.payload, set } };
    }
    case "reaction.added":
    case "reaction.removed":
      return own(message.reactions, event.payload.emoji)?.includes(
        event.payload.by.actor,
      )
        ? event
        : null;
    case "message.synced":
    case "message.files_synced":
      return message.deleted ? null : event;
    case "message.sync_failed":
      return own(message.undelivered, event.payload.target) ===
        event.payload.error
        ? event
        : null;
    case "task.failed":
      return message.task?.reason === event.payload.reason ? event : null;
    case "task.blocked":
      return message.task?.blocked?.reason === event.payload.reason
        ? event
        : null;
    default:
      return event;
  }
}

export function createFeed({
  now,
  tables,
  people,
  log,
  views,
  filters: filterReader,
}: Parts) {
  /** The message an event is about, before it and after it. */
  function around(event: BoardEvent): {
    readonly before?: Message | undefined;
    readonly after?: Message | undefined;
  } {
    const id = concernedMessageId(event);
    if (id === null) return {};
    return {
      before:
        event.type === "message.posted"
          ? undefined
          : tables.messagesAt([id], event.index - 1).get(id),
      after: tables.messagesAt([id], event.index).get(id),
    };
  }
  function view(
    event: BoardEvent,
    message: Message | undefined,
    { asker }: FeedQuery,
  ): BoardEventView {
    const actors = people.mapOf([
      authorOfEvent(event) ?? "",
      ...(message ? actorsIn([message]) : []),
    ]);
    return eventView(
      event,
      message,
      actors,
      views.readerOf(
        asker.access,
        linkedIds([...(message?.links ?? []), ...linksOf(event)]),
      ),
    );
  }
  /** Whether a subscriber is shown an event: one choke point for a tail, a wait and a poll. */
  function shows(
    { filters, asker, all }: FeedQuery,
    event: BoardEvent,
    { before, after }: ReturnType<typeof around>,
  ): boolean {
    if (BOOKKEEPING.has(event.type) && !all) return false;
    const message = after ?? before;
    if (concernedMessageId(event) === null)
      return asker.access.readsAll && all && !hasCriteria(filters);
    if (!message || !asker.access.readable(message.channel)) return false;
    if (!hasCriteria(filters)) return true;
    const matches = filterReader.matcher(filters, asker, event.index);
    return matches(before) || matches(after);
  }

  /** The newest `count` events that show, oldest first, each with its message as it is now. */
  function last(
    query: FeedQuery,
    count: number,
  ): { events: BoardEventView[]; cursor: number } {
    const head = tables.position();
    const found: ({ event: BoardEvent } & ReturnType<typeof around>)[] = [];
    for (
      let to = head, pages = 0;
      to >= 1 && found.length < count && pages < LAST_PAGES;
      to -= PAGE, pages++
    ) {
      const page = log
        .between(Math.max(1, to - PAGE + 1), to)
        .map((event) => ({ event, ...around(event) }));
      found.unshift(
        ...page.filter(({ event, ...message }) => shows(query, event, message)),
      );
    }
    const newest = found.slice(-count);
    const current = tables.messagesAt(
      newest.flatMap(({ event }) => concernedMessageId(event) ?? []),
      head,
    );
    const byWords =
      query.filters.text !== undefined || query.filters.mentions !== undefined;
    const events = newest.flatMap(({ event, after }) => {
      const id = concernedMessageId(event);
      if (id === null) return [view(event, undefined, query)];
      const message = current.get(id);
      if (
        !message ||
        (byWords && (message.deleted || message.text !== after?.text))
      )
        return [];
      const settled = asNow(event, message);
      return settled ? [view(settled, message, query)] : [];
    });
    return { events, cursor: head };
  }

  /** One long poll: what is in the log already answers at once; otherwise it waits up to `waitMs` for the first event that shows. */
  async function poll(
    query: FeedQuery,
    after: number | undefined,
    waitMs: number,
    signal: AbortSignal,
  ): Promise<{ events: BoardEventView[]; cursor: number }> {
    let cursor = Math.min(after ?? Infinity, tables.position());
    const deadline = now() + waitMs;
    for (;;) {
      const backlog = log.between(cursor + 1, cursor + PAGE);
      const events = backlog.flatMap((event) => {
        const message = around(event);
        return shows(query, event, message)
          ? [view(event, message.after, query)]
          : [];
      });
      cursor = backlog.at(-1)?.index ?? cursor;
      const left = deadline - now();
      if (
        events.length > 0 ||
        backlog.length === PAGE ||
        left <= 0 ||
        signal.aborted
      )
        return { events, cursor };
      await log.untilWrite(left, signal);
    }
  }
  return { last, poll, around };
}
export type Feed = ReturnType<typeof createFeed>;
