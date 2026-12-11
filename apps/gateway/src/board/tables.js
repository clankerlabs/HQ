// The board's tables, read and written through the storage seam (`seam.exec`, synchronous).
// Reads answer what a message is now, as of a log index, or as a page of threads; writes
// apply one event of the log to the message it changes. The queries are the upstream SQLite
// backend's, which this package's `local()` runs, so what a filter means is the same here.
import { carriedFiles, concernedMessageId, foldMessage, termsOf } from "./model.js";

/** Collects the values of a query as it is built: `add` returns the placeholder to write. */
class Params {
  values = [];
  add(value) {
    this.values.push(value);
    return "?";
  }
  list(values) {
    return values.map((value) => this.add(value)).join(", ");
  }
}

/** The board refuses NUL and a lone surrogate in text; keys and columns go without them. */
const clean = (value) => value.replaceAll("\0", "").toWellFormed();
const bit = (value) => (value ? 1 : 0);

/** A channel, or a channel and everything under it, on the messages table aliased `alias`. */
function channelClause(alias, channel, p) {
  const path = p.add(channel.path);
  if (!channel.subtree) return `${alias}.channel = ${path}`;
  const length = `length(cast(${p.add(`${channel.path}/`)} as text))`;
  const prefix = `cast(${p.add(`${channel.path}/`)} as text)`;
  return `(${alias}.channel = ${path} or substr(${alias}.channel, 1, ${length}) = ${prefix})`;
}

/** The filter as `where` clauses on the messages table aliased `m`. */
function clauses(filter, p) {
  const out = [];
  if (filter.channel) out.push(channelClause("m", filter.channel, p));
  if (filter.channels) out.push(filter.channels.length ? `m.channel in (${p.list(filter.channels)})` : "1 = 0");
  if (filter.re !== undefined) {
    out.push(`(m.id = ${p.add(filter.re)} or m.re = ${p.add(filter.re)})`);
  }
  if (filter.by) {
    const { actors, principals } = filter.by;
    const either = [...(actors.length ? [`m.by_actor in (${p.list(actors)})`] : []), ...(principals.length ? [`m.by_principal in (${p.list(principals)})`] : [])];
    out.push(either.length ? `(${either.join(" or ")})` : "1 = 0");
  }
  if (filter.mentions) {
    const { terms, prefixes } = filter.mentions;
    const either = [
      ...(terms.length ? [`t.value in (${p.list(terms)})`] : []),
      ...prefixes.map((prefix) => {
        const length = `length(cast(${p.add(prefix)} as text))`;
        return `substr(t.value, 1, ${length}) = cast(${p.add(prefix)} as text)`;
      }),
    ];
    out.push(either.length ? `exists (select 1 from board_terms t where t.message_id = m.id and t.term = '@' and (${either.join(" or ")}))` : "1 = 0");
  }
  if (filter.from !== undefined) out.push(`coalesce(m.from_key, 'board') = ${p.add(filter.from)}`);
  // `instr`, not `like`: the text stored is lower-cased, `%` and `_` are plain characters in it, and a store
  // caps a LIKE pattern (a Durable Object's at 50 bytes) where a search text may be 200 characters.
  if (filter.text !== undefined) out.push(`instr(m.text_lower, ${p.add(clean(filter.text.toLowerCase()))}) > 0`);
  for (const label of filter.labels ?? []) {
    const term = p.add(label.key);
    const values = label.values === null ? "" : ` and t.value in (${p.list(label.values)})`;
    out.push(`exists (select 1 from board_terms t where t.message_id in (m.id, m.re) and t.term = ${term}${values})`);
  }
  return out;
}

const parse = (row) => (row === undefined || row.data === null || row.data === undefined ? null : JSON.parse(String(row.data)));

/** The tables on `seam`. Every method is synchronous. */
export function createTables(seam) {
  const all = (sql, ...params) => seam.exec(sql, ...params);
  const first = (sql, ...params) => seam.exec(sql, ...params)[0];

  /** The summary of a root: how many replies it has and where its latest one is. */
  function summaryOf(row) {
    return { root: parse(row), replies: Number(row.replies), last: row.last === null || row.last === undefined ? null : JSON.parse(String(row.last)) };
  }

  function writeMessage(index, message, created, terms) {
    const data = JSON.stringify(message);
    if (created) {
      all(
        `insert into board_messages (id, event_id, channel, re, by_actor, by_principal, by_profile, from_key, no_sync, text_lower, deleted, created_at, data)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        message.id,
        created.eventId,
        message.channel,
        message.re,
        clean(message.by.actor),
        clean(message.by.principal),
        message.by.profile === null ? null : clean(message.by.profile),
        message.from,
        bit(message.noSync),
        clean(message.text.toLowerCase()),
        bit(message.deleted),
        Date.parse(message.createdAt),
        data,
      );
    } else {
      all("update board_messages set text_lower = ?, deleted = ?, data = ? where id = ?", clean(message.text.toLowerCase()), bit(message.deleted), data, message.id);
    }
    all("insert into board_versions (log_index, message_id, data) values (?, ?, ?)", index, message.id, data);
    if (terms) {
      if (!created) all("delete from board_terms where message_id = ?", message.id);
      for (const [term, value] of terms) all("insert or ignore into board_terms (message_id, term, value) values (?, ?, ?)", message.id, term, clean(value));
    }
  }

  const tables = {
    message(id) {
      return parse(first("select data from board_messages where id = ?", id));
    },
    byEventId(eventId) {
      return parse(first("select data from board_messages where event_id = ?", clean(eventId)));
    },
    /** Messages by id as they were just after log index `index`. */
    messagesAt(ids, index) {
      const out = new Map();
      if (ids.length === 0) return out;
      const p = new Params();
      const rows = all(
        `select v.message_id as id, v.data as data from board_versions v
         where v.message_id in (${p.list([...new Set(ids)])})
           and v.log_index = (select max(w.log_index) from board_versions w where w.message_id = v.message_id and w.log_index <= ${p.add(index)})`,
        ...p.values,
      );
      for (const row of rows) out.set(Number(row.id), parse(row));
      return out;
    },
    /** A thread's root and replies, in order. */
    thread(root) {
      return all("select data from board_messages where id = ? or re = ? order by id", root, root).map(parse);
    },
    messages(filter, page) {
      const p = new Params();
      const where = clauses(filter, p);
      if (page.before !== undefined) where.push(`m.id < ${p.add(page.before)}`);
      if (page.after !== undefined) where.push(`m.id > ${p.add(page.after)}`);
      const order = page.after !== undefined ? "asc" : "desc";
      const rows = all(`select m.data as data from board_messages m${where.length ? ` where ${where.join(" and ")}` : ""} order by m.id ${order} limit ${p.add(page.limit)}`, ...p.values);
      const messages = rows.map(parse);
      return { messages: page.after !== undefined ? messages : messages.reverse(), position: tables.position() };
    },
    threads(filter, page) {
      const p = new Params();
      const where = ["r.re is null"];
      const { channel, channels, ...rest } = filter;
      if (channel) where.push(channelClause("r", channel, p));
      if (channels) where.push(channels.length ? `r.channel in (${p.list(channels)})` : "1 = 0");
      const matching = clauses(rest, p);
      if (matching.length > 0) where.push(`r.id in (select coalesce(m.re, m.id) from board_messages m where ${matching.join(" and ")})`);
      if (page.after !== undefined) where.push(`r.at > ${p.add(page.after)}`);
      if (page.before !== undefined) where.push(`(r.at < ${p.add(page.before.at)} or (r.at = ${p.add(page.before.at)} and r.id < ${p.add(page.before.id)}))`);
      const order = page.after !== undefined ? "asc" : "desc";
      const limit = page.after !== undefined ? page.limit : page.limit + 1;
      const rows = all(
        `select r.data as data, r.replies as replies, r.at as at, l.data as last
         from board_messages r left join board_messages l on l.id = r.at and r.at <> r.id
         where ${where.join(" and ")}
         order by r.at ${order}, r.id ${order} limit ${p.add(limit)}`,
        ...p.values,
      );
      const listed = rows.map((row) => ({ ...summaryOf(row), at: Number(row.at) }));
      const position = tables.position();
      if (page.after !== undefined) return { threads: listed.map(({ at: _at, ...thread }) => thread), position };
      const shown = listed.slice(0, page.limit);
      const oldest = shown.at(-1);
      const older = listed.length > page.limit && oldest ? { at: oldest.at, id: oldest.root.id } : null;
      return { threads: shown.reverse().map(({ at: _at, ...thread }) => thread), position, older };
    },
    /** The roots that match, each with its summary, by id. */
    roots(filter, page) {
      const p = new Params();
      const where = ["m.re is null", ...clauses(filter, p)];
      if (page.before !== undefined) where.push(`m.id < ${p.add(page.before)}`);
      if (page.after !== undefined) where.push(`m.id > ${p.add(page.after)}`);
      const order = page.after !== undefined ? "asc" : "desc";
      const rows = all(
        `select m.data as data, m.replies as replies, l.data as last
         from board_messages m left join board_messages l on l.id = m.at and m.at <> m.id
         where ${where.join(" and ")}
         order by m.id ${order} limit ${p.add(page.limit)}`,
        ...p.values,
      );
      const threads = rows.map(summaryOf);
      return { threads: page.after !== undefined ? threads : threads.reverse(), position: tables.position() };
    },
    withAttachment(attachment) {
      return all("select m.data as data from board_messages m where exists (select 1 from board_terms t where t.message_id = m.id and t.term = '^' and t.value = ?) order by m.id", clean(attachment)).map(parse);
    },
    /** The index of the newest event in the log, 0 for an empty one. */
    position() {
      return Number(first("select coalesce(max(idx), 0) as n from board_events").n);
    },
    channels() {
      return all("select path, last_index as lastIndex, messages, threads from board_channels order by path").map((row) => ({ path: row.path, lastIndex: Number(row.lastIndex), messages: Number(row.messages), threads: Number(row.threads) }));
    },
    channel(path) {
      const row = first("select path, last_index as lastIndex, messages, threads from board_channels where path = ?", path);
      return row ? { path: row.path, lastIndex: Number(row.lastIndex), messages: Number(row.messages), threads: Number(row.threads) } : null;
    },

    // ---- writes: one event of the log, applied ----

    /** Applies a `channel.created` or a post's channel: the channel exists, and counts what was posted. */
    touchChannel(path, { index, root } = {}) {
      all("insert or ignore into board_channels (path, last_index, messages, threads) values (?, 0, 0, 0)", path);
      if (index !== undefined) all("update board_channels set last_index = ?, messages = messages + 1, threads = threads + ? where path = ?", index, root ? 1 : 0, path);
    },

    /**
     * Applies one event to the message it concerns. Returns the message as it is after, or null
     * when the event changes no message. `row` is the event as stored: `{ index, type, payload, createdAt, id }`.
     */
    applyMessageEvent(row) {
      const id = concernedMessageId(row, row.index);
      if (id === null) return null;
      const current = row.type === "message.posted" ? null : tables.message(id);
      if (row.type !== "message.posted" && !current) return null;
      const before = current ? JSON.stringify(current) : null;
      const root = row.type === "message.posted" ? (row.payload.re === null ? null : tables.message(row.payload.re)) : current.re === null ? null : tables.message(current.re);
      const rootRow = root ? first("select replies, at from board_messages where id = ?", root.id) : undefined;
      const message = foldMessage(current ? structuredClone(current) : null, row, row.index);
      if (!message) return null;
      const created = current === null;
      if (created || JSON.stringify(message) !== before) {
        const terms = created || JSON.stringify(termsOf(message)) !== JSON.stringify(termsOf(current)) ? termsOf(message) : null;
        writeMessage(row.index, message, created ? { eventId: row.id } : null, terms);
      }
      if (row.type === "message.posted") {
        if (message.re === null) all("update board_messages set replies = 0, at = ? where id = ?", message.id, message.id);
        else if (rootRow) all("update board_messages set replies = ?, at = ? where id = ?", Number(rootRow.replies) + 1, message.id, message.re);
      } else if (row.type === "message.deleted" && !current.deleted && current.re !== null && rootRow) {
        const newest = first("select max(id) as id from board_messages where re = ? and deleted = 0 and id <> ?", current.re, current.id);
        const previous = newest?.id === null || newest?.id === undefined ? null : Number(newest.id);
        const at = Number(rootRow.at) === current.id ? (previous ?? current.re) : Number(rootRow.at);
        all("update board_messages set replies = ?, at = ? where id = ?", Number(rootRow.replies) - 1, at, current.re);
      }
      return message;
    },
  };
  return tables;
}

{ carriedFiles };
