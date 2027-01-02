// The board's tables, read and written through its store. Reads answer what a message is now, as of
// a place in the log, or as a page of threads; writes apply one event of the log to the message it
// changes. The queries are the upstream SQLite backend's, which `@vercel/board`'s `local()` runs, so
// what a filter means is the same here.
import { concernedMessageId, foldMessage, termsOf } from "./model.ts";
import type { Store } from "./store.ts";
import { clean } from "./support.ts";
import type {
  BoardEvent,
  ChannelScope,
  Message,
  MessageFilter,
  ThreadSummary,
} from "./types.ts";

/** Which messages of a filter to read: those after one, oldest first, or the newest, `before` one or not. */
interface Page {
  readonly after?: number;
  readonly before?: number;
  readonly limit: number;
}
/** Where a page of threads ended: the last reply of its oldest thread, and that thread. */
export interface ThreadPosition {
  readonly at: number;
  readonly id: number;
}
interface ThreadPage {
  readonly after?: number;
  readonly before?: ThreadPosition;
  readonly limit: number;
}
export interface Channel {
  readonly path: string;
  readonly lastIndex: number;
  readonly messages: number;
  readonly threads: number;
}
interface SummaryRow {
  readonly data: string;
  readonly replies: number;
  readonly last: string | null;
}

/** Collects the values of a query as it is built: `add` returns the placeholder to write. */
class Values {
  readonly list: unknown[] = [];
  add(value: unknown): string {
    this.list.push(value);
    return "?";
  }
  addAll(values: readonly unknown[]): string {
    return values.map((value) => this.add(value)).join(", ");
  }
}

const bit = (value: boolean): number => (value ? 1 : 0);

/** A channel, or a channel and everything under it, on the messages table aliased `alias`. */
function channelClause(
  alias: string,
  channel: ChannelScope,
  values: Values,
): string {
  const path = values.add(channel.path);
  if (!channel.subtree) return `${alias}.channel = ${path}`;
  const length = `length(cast(${values.add(`${channel.path}/`)} as text))`;
  const prefix = `cast(${values.add(`${channel.path}/`)} as text)`;
  return `(${alias}.channel = ${path} or substr(${alias}.channel, 1, ${length}) = ${prefix})`;
}
/** Any of `clauses`; none at all matches nothing. */
const anyOf = (clauses: readonly string[]): string =>
  clauses.length ? `(${clauses.join(" or ")})` : "1 = 0";
const isIn = (
  column: string,
  among: readonly string[],
  values: Values,
): string[] => (among.length ? [`${column} in (${values.addAll(among)})`] : []);

/** The filter as `where` clauses on the messages table aliased `m`. */
function clauses(filter: MessageFilter, values: Values): string[] {
  const out: string[] = [];
  if (filter.channel) out.push(channelClause("m", filter.channel, values));
  if (filter.channels)
    out.push(anyOf(isIn("m.channel", filter.channels, values)));
  if (filter.re !== undefined)
    out.push(
      `(m.id = ${values.add(filter.re)} or m.re = ${values.add(filter.re)})`,
    );
  if (filter.by)
    out.push(
      anyOf([
        ...isIn("m.by_actor", filter.by.actors, values),
        ...isIn("m.by_principal", filter.by.principals, values),
      ]),
    );
  if (filter.mentions) {
    const { terms, prefixes } = filter.mentions;
    const starts = prefixes.map((prefix) => {
      const length = `length(cast(${values.add(prefix)} as text))`;
      return `substr(t.value, 1, ${length}) = cast(${values.add(prefix)} as text)`;
    });
    out.push(
      `exists (select 1 from board_terms t where t.message_id = m.id and t.term = '@' and ${anyOf([...isIn("t.value", terms, values), ...starts])})`,
    );
  }
  if (filter.from !== undefined)
    out.push(`coalesce(m.from_key, 'board') = ${values.add(filter.from)}`);
  // `instr`, not `like`: the text stored is lower-cased, `%` and `_` are plain characters in it, and a store
  // caps a LIKE pattern (a Durable Object's at 50 bytes) where a search text may be 200 characters.
  for (const text of [
    ...(filter.text === undefined ? [] : [filter.text]),
    ...(filter.words ?? []),
  ])
    out.push(
      `instr(m.text_lower, ${values.add(clean(text.toLowerCase()))}) > 0`,
    );
  for (const label of filter.labels ?? []) {
    const term = values.add(label.key);
    const wanted =
      label.values === null
        ? ""
        : ` and t.value in (${values.addAll(label.values)})`;
    out.push(
      `exists (select 1 from board_terms t where t.message_id in (m.id, m.re) and t.term = ${term}${wanted})`,
    );
  }
  return out;
}

const summaryOf = ({ data, replies, last }: SummaryRow): ThreadSummary => ({
  root: JSON.parse(data) as Message,
  replies,
  last: last === null ? null : (JSON.parse(last) as Message),
});
const CHANNEL =
  "select path, last_index as lastIndex, messages, threads from board_channels";

/** The tables of `store`. Every method is synchronous. */
export function createTables(store: Store) {
  const message = (id: number): Message | null =>
    store.document<Message>("select data from board_messages where id = ?", id);
  /** The place of the newest event in the log, 0 for an empty one. */
  const position = (): number =>
    store.first<{ at: number }>(
      "select coalesce(max(idx), 0) as at from board_events",
    )?.at ?? 0;

  function writeTerms(
    id: number,
    terms: readonly [term: string, value: string][],
  ): void {
    store.rows("delete from board_terms where message_id = ?", id);
    for (const [term, value] of terms)
      store.rows(
        "insert or ignore into board_terms (message_id, term, value) values (?, ?, ?)",
        id,
        term,
        clean(value),
      );
  }
  function insert(eventId: string, posted: Message): void {
    store.rows(
      `insert into board_messages (id, event_id, channel, re, by_actor, by_principal, by_profile, from_key, no_sync, text_lower, deleted, created_at, at, data)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      posted.id,
      eventId,
      posted.channel,
      posted.re,
      clean(posted.by.actor),
      clean(posted.by.principal),
      posted.by.profile === null ? null : clean(posted.by.profile),
      posted.from,
      bit(posted.noSync),
      clean(posted.text.toLowerCase()),
      bit(posted.deleted),
      Date.parse(posted.createdAt),
      posted.re === null ? posted.id : null,
      JSON.stringify(posted),
    );
    if (posted.re !== null)
      store.rows(
        "update board_messages set replies = replies + 1, at = ? where id = ?",
        posted.id,
        posted.re,
      );
  }
  /** A reply is gone: its thread has one fewer, and was last active at the newest one left. */
  function uncount({ id, re }: Message): void {
    if (re === null) return;
    store.rows(
      `update board_messages set replies = replies - 1,
         at = case when at = ? then coalesce((select max(id) from board_messages where re = ? and deleted = 0 and id <> ?), id) else at end
       where id = ?`,
      id,
      re,
      id,
      re,
    );
  }

  return {
    position,
    message,
    byEventId: (id: string) =>
      store.document<Message>(
        "select data from board_messages where event_id = ?",
        clean(id),
      ),
    /** Messages by id as they were just after place `index` of the log. */
    messagesAt(ids: readonly number[], index: number): Map<number, Message> {
      if (ids.length === 0) return new Map();
      const values = new Values();
      const found = store.rows<{ id: number; data: string }>(
        `select v.message_id as id, v.data as data from board_versions v
         where v.message_id in (${values.addAll([...new Set(ids)])})
           and v.log_index = (select max(w.log_index) from board_versions w where w.message_id = v.message_id and w.log_index <= ${values.add(index)})`,
        ...values.list,
      );
      return new Map(
        found.map(({ id, data }) => [id, JSON.parse(data) as Message]),
      );
    },
    /** A thread's root and replies, in order. */
    thread: (root: number) =>
      store.documents<Message>(
        "select data from board_messages where id = ? or re = ? order by id",
        root,
        root,
      ),
    /** The messages that match, oldest first. */
    messages(filter: MessageFilter, page: Page): Message[] {
      const values = new Values();
      const where = clauses(filter, values);
      if (page.before !== undefined)
        where.push(`m.id < ${values.add(page.before)}`);
      if (page.after !== undefined)
        where.push(`m.id > ${values.add(page.after)}`);
      const forward = page.after !== undefined;
      const found = store.documents<Message>(
        `select m.data as data from board_messages m${where.length ? ` where ${where.join(" and ")}` : ""} order by m.id ${forward ? "asc" : "desc"} limit ${values.add(page.limit)}`,
        ...values.list,
      );
      return forward ? found : found.reverse();
    },
    /** The threads that hold a match, by their latest activity. `older` is where the page before starts, for a read backward. */
    threads(
      filter: MessageFilter,
      page: ThreadPage,
    ): { threads: ThreadSummary[]; older?: ThreadPosition | null } {
      const values = new Values();
      const where = ["r.re is null"];
      const { channel, channels, ...rest } = filter;
      if (channel) where.push(channelClause("r", channel, values));
      if (channels) where.push(anyOf(isIn("r.channel", channels, values)));
      const matching = clauses(rest, values);
      if (matching.length > 0)
        where.push(
          `r.id in (select coalesce(m.re, m.id) from board_messages m where ${matching.join(" and ")})`,
        );
      if (page.after !== undefined)
        where.push(`r.at > ${values.add(page.after)}`);
      if (page.before !== undefined)
        where.push(
          `(r.at < ${values.add(page.before.at)} or (r.at = ${values.add(page.before.at)} and r.id < ${values.add(page.before.id)}))`,
        );
      const forward = page.after !== undefined;
      const order = forward ? "asc" : "desc";
      const found = store.rows<SummaryRow & { at: number }>(
        `select r.data as data, r.replies as replies, r.at as at, l.data as last
         from board_messages r left join board_messages l on l.id = r.at and r.at <> r.id
         where ${where.join(" and ")}
         order by r.at ${order}, r.id ${order} limit ${values.add(forward ? page.limit : page.limit + 1)}`,
        ...values.list,
      );
      if (forward) return { threads: found.map(summaryOf) };
      const shown = found.slice(0, page.limit);
      const threads = shown.map(summaryOf);
      const oldest = threads.at(-1);
      const older =
        found.length > page.limit && oldest
          ? { at: shown.at(-1)?.at ?? 0, id: oldest.root.id }
          : null;
      return { threads: threads.reverse(), older };
    },
    /** The next roots that match after one of them, oldest first, each with its summary. */
    roots(
      filter: MessageFilter,
      after: number,
      limit: number,
    ): ThreadSummary[] {
      const values = new Values();
      const where = [
        "m.re is null",
        ...clauses(filter, values),
        `m.id > ${values.add(after)}`,
      ];
      return store
        .rows<SummaryRow>(
          `select m.data as data, m.replies as replies, l.data as last
           from board_messages m left join board_messages l on l.id = m.at and m.at <> m.id
           where ${where.join(" and ")}
           order by m.id limit ${values.add(limit)}`,
          ...values.list,
        )
        .map(summaryOf);
    },
    withAttachment: (id: string) =>
      store.documents<Message>(
        "select m.data as data from board_messages m where exists (select 1 from board_terms t where t.message_id = m.id and t.term = '^' and t.value = ?) order by m.id",
        clean(id),
      ),
    channels: () => store.rows<Channel>(`${CHANNEL} order by path`),
    channel: (path: string) =>
      store.first<Channel>(`${CHANNEL} where path = ?`, path),
    addChannel(path: string): void {
      store.rows(
        "insert or ignore into board_channels (path, last_index, messages, threads) values (?, 0, 0, 0)",
        path,
      );
    },
    countPost(path: string, index: number, isRoot: boolean): void {
      store.rows(
        "update board_channels set last_index = ?, messages = messages + 1, threads = threads + ? where path = ?",
        index,
        bit(isRoot),
        path,
      );
    },

    /** Applies one event of the log to the message it concerns, if it changes one. */
    apply(event: BoardEvent): void {
      const id = concernedMessageId(event);
      if (id === null) return;
      const before = event.type === "message.posted" ? null : message(id);
      const after = foldMessage(before, event);
      if (!after) return;
      const data = JSON.stringify(after);
      if (before) {
        store.rows(
          "update board_messages set text_lower = ?, deleted = ?, data = ? where id = ?",
          clean(after.text.toLowerCase()),
          bit(after.deleted),
          data,
          id,
        );
        if (after.deleted && !before.deleted) uncount(after);
      } else insert(clean(event.id), after);
      store.rows(
        "insert into board_versions (log_index, message_id, data) values (?, ?, ?)",
        event.index,
        id,
        data,
      );
      const terms = termsOf(after);
      if (!before || JSON.stringify(terms) !== JSON.stringify(termsOf(before)))
        writeTerms(id, terms);
    },
  };
}
export type Tables = ReturnType<typeof createTables>;
