// Watchers: what a registrant asked to hear about, matched against each event as the log grows,
// and queued for it to pull. A registration is one row per principal; a match waits in its queue
// (one per watcher and thread, so a thread's events reach a watcher in order) until it is leased,
// run, and acked. The registrant's sync gets every event it delivers to platforms as matches of
// its `@sync` watcher, and its inbox is a queue of its own.
import { createHash, randomBytes } from "node:crypto";
import {
  readableLinks,
  eventView,
  messageView,
  concernedMessageId,
  ref,
} from "./model.js";
import { derivedId } from "./support.js";

/** How many watchers one registration holds. */
export const REGISTERED_WATCHERS_MAX = 64;
/** A watcher's id as a registration names it. */
export const WATCHER_ID = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;
/** How many matches one registrant may have waiting: a registrant that stopped pulling loses its oldest, not the board its storage. */
const MATCHES_MAX = 5000;
/** How long a pulled match is its puller's before someone may pull it again. */
const LEASE_MS = 300_000;
/** Tries a match gets before it is given up on. */
const MATCH_TRIES = 5;
/** After an error, a match waits 1 second, doubling to 30. */
const retryDelay = (attempts) => Math.min(30_000, 1000 * 2 ** (attempts - 1));
const META_DISPATCHED = "dispatched";

/** The events a tail shows: each concerns a message (or a thread) and carries its thread. */
const WATCHED = new Set([
  "message.posted",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "labels.changed",
  "message.sync_failed",
  "message.synced",
  "message.files_synced",
  "thread.synced",
  "task.created",
  "task.assigned",
  "task.needs_changed",
  "task.ready",
  "task.claimed",
  "task.renewed",
  "task.released",
  "task.expired",
  "task.completed",
  "task.failed",
  "task.blocked",
  "task.unblocked",
  "task.canceled",
  "task.reopened",
]);
/** Receipts and a claim's renewals: only a `--all` tail shows them. */
const RECEIPTS = new Set([
  "message.synced",
  "message.files_synced",
  "task.renewed",
]);
/** What a registrant's sync gets, in every channel where it may sync. A tail never shows `thread.synced`, so no watcher gets it. */
const SYNCED = new Set([
  "message.posted",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "labels.changed",
  "thread.synced",
]);

// ---- tails -------------------------------------------------------------------------------------

/** Splits an expression the way a shell would: whitespace separates, quotes group, `\` escapes. */
function words(expression) {
  const out = [];
  let word = null;
  let quote = null;
  for (let i = 0; i < expression.length; i++) {
    const char = expression[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && i + 1 < expression.length)
        word += expression[++i];
      else word += char;
    } else if (/\s/.test(char)) {
      if (word !== null) out.push(word);
      word = null;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= "";
    } else if (char === "\\" && i + 1 < expression.length)
      word = (word ?? "") + expression[++i];
    else word = (word ?? "") + char;
  }
  if (quote) throw new Error(`unterminated ${quote}`);
  if (word !== null) out.push(word);
  return out;
}

/** What `--mentions` takes as its value when it is the next word: `@ada`, `ada@vercel.com`, or `me`. */
const mentionValue = (word) =>
  word !== undefined &&
  !word.startsWith("-") &&
  (word === "me" || word.includes("@"));
/** `--mentions` alone means mentions of me; `--mentions @ada`, of ada. Nothing after `--` is a flag. */
function withMentions(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (arg !== "--mentions") out.push(arg);
    else if (mentionValue(args[i + 1])) out.push(`--mentions=${args[++i]}`);
    else out.push("--mentions=me");
  }
  return out;
}

const FLAGS = {
  re: {},
  by: {},
  mentions: {},
  label: { multiple: true },
  source: {},
  text: {},
  all: { boolean: true },
};
/** Parses the filter flags of a tail, strictly, as the CLI does. */
function parseFilterFlags(args) {
  const values = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--")
      ? arg.slice(2, eq === -1 ? undefined : eq)
      : null;
    const spec =
      name !== null && Object.hasOwn(FLAGS, name) ? FLAGS[name] : null;
    if (!spec)
      throw new Error(
        `${name !== null ? `--${name}` : arg.slice(0, 2)} isn't a filter`,
      );
    if (spec.boolean) {
      if (eq !== -1) throw new Error(`--${name} takes no value`);
      values[name] = true;
      continue;
    }
    let value;
    if (eq !== -1) value = arg.slice(eq + 1);
    else {
      const next = args[i + 1];
      if (next === undefined || (next.length > 1 && next.startsWith("-")))
        throw new Error(`--${name} needs a value`);
      value = next;
      i++;
    }
    if (spec.multiple) values[name] = [...(values[name] ?? []), value];
    else values[name] = value;
  }
  return { values, positionals };
}

const LABEL_FILTER = /^[a-z0-9][a-z0-9_.-]*(=.*)?$/;
/** `pr` is `["pr", null]`, `status=open` is `["status", ["open"]]`, `state=open|draft` either value. */
function labelFilter(value) {
  if (!LABEL_FILTER.test(value))
    throw new Error(
      "--label: label filters look like key, key=value, or key=a|b",
    );
  const at = value.indexOf("=");
  return at === -1
    ? [value, null]
    : [value.slice(0, at), value.slice(at + 1).split("|")];
}

/** A watcher's `tail`: its filters, and whether `--all` shows it receipts too. */
function parseWatchTail(expression) {
  const { values, positionals } = parseFilterFlags(
    withMentions(words(expression)),
  );
  if (positionals.length > 1)
    throw new Error(`expected one channel, got: ${positionals.join(" ")}`);
  const filters = {};
  if (positionals[0]) filters.channel = positionals[0];
  if (values.re) filters.re = values.re.replace(/^#/, "");
  if (values.by) filters.by = values.by.replace(/^@/, "");
  if (values.mentions) filters.mentions = values.mentions.replace(/^@/, "");
  if (values.label?.length) filters.label = values.label.map(labelFilter);
  if (values.source) {
    if (values.source.length > 165)
      throw new Error(
        "--from: too big: expected string to have at most 165 characters",
      );
    filters.from = values.source;
  }
  if (values.text) {
    if (values.text.length > 200)
      throw new Error(
        "--text: too big: expected string to have at most 200 characters",
      );
    filters.text = values.text;
  }
  return { filters, all: values.all === true };
}

const hasCriteria = (filters) =>
  filters.channel !== undefined ||
  filters.re !== undefined ||
  filters.by !== undefined ||
  filters.mentions !== undefined ||
  filters.from !== undefined ||
  filters.text !== undefined ||
  (filters.label?.length ?? 0) > 0;

/** A watcher's tail, checked the way a registration checks it: errors name the watcher. */
export function compileWatcher(id, spec) {
  let parsed;
  try {
    parsed = parseWatchTail(spec.tail);
  } catch (error) {
    throw new Error(`watch ${id}: ${error.message}`);
  }
  if (parsed.filters.mentions === "me")
    throw new Error(
      `watch ${id}: a watcher has no "me": use --mentions @handle`,
    );
  return {
    filters: parsed.filters,
    criteria: hasCriteria(parsed.filters),
    all: parsed.all,
  };
}

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** What a registration's hash covers: its watchers' tails, and whether its sync subscribes. */
function watchersHash(watch, sync = []) {
  const canonical = Object.keys(watch)
    .sort(byCodeUnit)
    .map((id) => [id, watch[id].tail]);
  if (sync.length > 0)
    canonical.push([
      "sync",
      [...sync]
        .sort((a, b) => byCodeUnit(a.key, b.key))
        .map((entry) => [entry.key, entry.platform]),
    ]);
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 32);
}

/** A principal as a registration keeps it: enough to work out its access again at each match. */
export const storedPrincipal = (principal) => ({
  id: principal.id,
  kind: principal.kind,
  handle: principal.handle,
  ...(principal.facts ? { facts: principal.facts } : {}),
  ...(principal.scope !== undefined ? { scope: principal.scope } : {}),
});

const parse = (row) =>
  row === undefined || row === null ? null : JSON.parse(String(row.data));
/** What a registration shows: the principal's token facts and its starting point stay on the board. */
const viewOf = ({ principal: _principal, since: _since, ...view }) => view;

/**
 * Whether `access` may see `event` now, as it was matched: a message's channel, or every channel for
 * none. Sync's queue gets what its registrant may sync, since it speaks for platform users there.
 */
function readable(access, event, queue) {
  const channel = event.message?.channel;
  if (queue === "@sync")
    return channel === undefined
      ? access.everywhere("sync")
      : access.can("sync", channel);
  return channel === undefined ? access.readsAll : access.readable(channel);
}

/** The watchers over what the backend gives them (`ctx`). */
export function createWatch(ctx) {
  const { exec, clock, t } = ctx;
  const first = (sql, ...params) => exec(sql, ...params)[0];
  const meta = (key) =>
    first("select value from board_meta where key = ?", key)?.value;
  const setMeta = (key, value) =>
    exec(
      "insert into board_meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      key,
      String(value),
    );

  // ---- registrations ---------------------------------------------------------------------------

  const registrations = () =>
    exec("select data from board_registrations order by owner").map(parse);
  const registration = (owner) =>
    parse(first("select data from board_registrations where owner = ?", owner));
  const compiled = new Map();
  /** A registration's watchers, compiled once per version of it. */
  function candidates(reg) {
    const version = `${reg.hash}\u001f${JSON.stringify(reg.principal)}`;
    const hit = compiled.get(reg.owner);
    if (hit?.version === version) return hit.list;
    const list = [];
    for (const [id, spec] of Object.entries(reg.watch)) {
      try {
        list.push({
          id,
          actor: `${reg.owner}+${id.toLowerCase()}`,
          ...compileWatcher(id, spec),
        });
      } catch (error) {
        console.warn(
          `[board] skipping a watcher ${reg.owner} registered:`,
          error.message,
        );
      }
    }
    compiled.set(reg.owner, { version, list });
    return list;
  }

  // ---- the queue -------------------------------------------------------------------------------

  const enqueue = (owner, queue, thread, id, data) => {
    exec(
      "insert or ignore into board_matches (id, owner, queue, thread, data) values (?, ?, ?, ?, ?)",
      id,
      owner,
      queue,
      thread,
      JSON.stringify(data),
    );
    // Past the cap the oldest matches that nobody holds go first.
    exec(
      `delete from board_matches where owner = ? and lease is null and rowid in (
         select rowid from board_matches where owner = ? order by rowid desc limit -1 offset ?)`,
      owner,
      owner,
      MATCHES_MAX,
    );
  };

  /** Whether a match is free to pull now: no one holds it, and its wait after an error is over. */
  const free = (head, now) =>
    !(head.lease !== null && Number(head.lease_until) > now) &&
    !(head.retry_at !== null && Number(head.retry_at) > now);

  /**
   * Hands out what `owner` may run now: each queue-and-thread's oldest match, if it is free, leased
   * to this pull. `queues` says which queues the pull reads, `visible` what the registrant may still have.
   */
  function lease(owner, { limit, queues, visible }) {
    const now = clock();
    return ctx.guarded(() => {
      const heads = exec(
        `select m.id, m.queue, m.thread, m.data, m.lease, m.lease_until, m.retry_at, m.attempts from board_matches m
         where m.owner = ? and m.rowid = (select min(n.rowid) from board_matches n where n.owner = m.owner and n.queue = m.queue and n.thread = m.thread)
         order by m.rowid`,
        owner,
      );
      const offered = [];
      for (const head of heads) {
        if (offered.length >= limit) break;
        if (!queues(head.queue) || !free(head, now)) continue;
        let attempts = Number(head.attempts);
        const data = JSON.parse(String(head.data));
        if (head.lease !== null) {
          attempts += 1;
          if (attempts >= MATCH_TRIES) {
            console.warn(
              `[board] a registrant's ${head.queue} gave up on an item after ${MATCH_TRIES} tries: its lease ran out ${attempts} times`,
            );
            exec("delete from board_matches where id = ?", head.id);
            continue;
          }
        }
        if (!visible(data, head.queue)) {
          exec("delete from board_matches where id = ?", head.id);
          continue;
        }
        const token = randomBytes(16).toString("hex");
        exec(
          "update board_matches set lease = ?, lease_until = ?, retry_at = null, attempts = ? where id = ?",
          token,
          now + LEASE_MS,
          attempts,
          head.id,
        );
        offered.push({
          id: head.id,
          queue: head.queue,
          thread: head.thread,
          lease: token,
          attempt: attempts,
          data,
        });
      }
      return offered;
    });
  }

  /** Records how a pulled match went: done, skipped, or an error that waits, then tries again. */
  function ack(owner, id, body) {
    return ctx.guarded(() => {
      const found = first(
        "select queue, lease, attempts from board_matches where id = ? and owner = ?",
        id,
        owner,
      );
      if (!found) return "gone";
      if (found.lease !== body.lease) return "stale";
      if (body.skip || body.error === undefined) {
        exec("delete from board_matches where id = ?", id);
        return "acked";
      }
      const attempts = Number(found.attempts) + 1;
      if (attempts >= MATCH_TRIES) {
        console.warn(
          `[board] a registrant's ${found.queue} gave up on an item after ${MATCH_TRIES} tries:`,
          body.error,
        );
        exec("delete from board_matches where id = ?", id);
        return "acked";
      }
      exec(
        "update board_matches set lease = null, lease_until = null, attempts = ?, retry_at = ? where id = ?",
        attempts,
        clock() + retryDelay(attempts),
        id,
      );
      return "acked";
    });
  }

  // ---- dispatch --------------------------------------------------------------------------------

  /** Matches one event against every registration that may see it; runs inside a transaction. */
  function dispatchEvent(event, regs, access) {
    const kinds = WATCHED.has(event.type);
    if (!kinds) return;
    const id = concernedMessageId(event, event.index);
    const before =
      id === null || event.type === "message.posted"
        ? undefined
        : t.messagesAt([id], event.index - 1).get(id);
    const after =
      id === null ? undefined : t.messagesAt([id], event.index).get(id);
    const message = after ?? before;
    const by = event.payload.by?.actor;
    const scheduled =
      event.type === "message.posted" && event.payload.schedule !== undefined;
    const thread = event.payload.thread;
    const actors = ctx.actorMap(
      [
        by,
        ...(after ? ctx.authorsOf([after]) : []),
        ...(before ? ctx.authorsOf([before]) : []),
      ].filter(Boolean),
    );
    for (const reg of regs) {
      if (event.index <= reg.since) continue;
      const now = access.get(reg.owner);
      if (!now) continue;
      if (event.type !== "thread.synced") {
        for (const watcher of candidates(reg)) {
          if (by === watcher.actor && !scheduled) continue;
          if (RECEIPTS.has(event.type) && !watcher.all) continue;
          if (
            id === null
              ? !now.readsAll
              : !message || !now.readable(message.channel)
          )
            continue;
          const match = ctx.compileFilter(
            watcher.filters,
            { me: null, access: now },
            event.index,
          );
          if (!(watcher.criteria ? match(before) || match(after) : id !== null))
            continue;
          const reader = ctx.readerOf(
            now,
            ctx.linkedOf(after ? [after] : [], event),
          );
          enqueue(
            reg.owner,
            watcher.id,
            thread,
            derivedId("board-watch", `@${reg.owner}/${watcher.id}`, event.id),
            { event: eventView(event, event.index, after, actors, reader) },
          );
        }
      }
      if (SYNCED.has(event.type) && reg.sync.length > 0) {
        const about =
          event.type === "thread.synced" ? t.byEventId(thread) : message;
        if (!about || !now.can("sync", about.channel)) continue;
        const reader = ctx.readerOf(
          now,
          ctx.linkedOf([about, ...(before ? [before] : [])], event),
        );
        const shown = {
          ...eventView(event, event.index, about, actors, reader),
          ...(event.type === "labels.changed" && before
            ? { before: messageView(before, actors, reader) }
            : {}),
        };
        enqueue(
          reg.owner,
          "@sync",
          thread,
          derivedId("board-watch", `@${reg.owner}/@sync`, event.id),
          { event: shown },
        );
      }
    }
  }

  const PAGE = 200;
  /** Matches the events that landed since the last run. One run at a time: a write that lands during one asks for another. */
  async function dispatchRun() {
    for (;;) {
      const head = t.position();
      const cursor = Number(meta(META_DISPATCHED) ?? 0);
      if (cursor >= head) return;
      if (registrations().length === 0) {
        setMeta(META_DISPATCHED, head);
        return;
      }
      const access = new Map();
      for (const reg of registrations()) {
        const now = await ctx.accessNow(reg.principal);
        if (now) access.set(reg.owner, now);
      }
      const upTo = Math.min(head, cursor + PAGE);
      ctx.guarded(() => {
        const regs = registrations().filter((reg) => access.has(reg.owner));
        for (const event of ctx.eventsBetween(cursor + 1, upTo))
          dispatchEvent(event, regs, access);
        setMeta(META_DISPATCHED, upTo);
      });
      ctx.wake();
    }
  }
  let chain = Promise.resolve();
  let queued = false;
  /** Asks for a dispatch run, and answers once one that saw the log as it is now has finished. */
  const kick = () => {
    if (queued) return chain;
    queued = true;
    chain = chain.then(async () => {
      queued = false;
      try {
        await dispatchRun();
      } catch (error) {
        console.warn(
          "[board] matching watchers failed, and will be tried again:",
          error instanceof Error ? error.message : error,
        );
      }
    });
    return chain;
  };

  return {
    kick,
    registration,
    registrations,
    /** Every registration as it shows. */
    list: () => registrations().map(viewOf),
    candidates,
    /** Replaces `principal`'s registration. One that changes nothing writes nothing, unless the principal's token facts changed: those decide what it may read. */
    register(principal, input, canonical) {
      const owner = principal.id;
      const hash = watchersHash(input.watch, input.sync);
      const current = registration(owner);
      if (
        current &&
        current.hash === hash &&
        canonical(current.principal) === canonical(principal)
      )
        return viewOf(current);
      const next = {
        owner,
        principal,
        url: null,
        watch: input.watch,
        sync: input.sync,
        hash,
        since: t.position(),
      };
      exec(
        "insert into board_registrations (owner, data) values (?, ?) on conflict (owner) do update set data = excluded.data",
        owner,
        JSON.stringify(next),
      );
      return viewOf(next);
    },
    /** The matches `owner` may run now (its watchers' and its sync's), leased to this pull. */
    pull: (owner, access, limit) =>
      lease(owner, {
        limit,
        queues: (queue) => !queue.startsWith("@inbox:"),
        visible: (data, queue) => readable(access, data.event, queue),
      }),
    pullInbox: (owner, key, access, limit) =>
      lease(owner, {
        limit,
        queues: (queue) => queue === `@inbox:${key}`,
        visible: () => access.anywhere("sync"),
      }),
    ack,
    enqueue,
    /** A pulled match's event as its puller may see it: a link to a message it cannot read shows as one it cannot. */
    viewedBy(event, reader) {
      const links = (list) =>
        list
          ? readableLinks(
              list.map((link) =>
                link.message === null || link.message === undefined
                  ? link
                  : { ...link, message: Number(link.message) },
              ),
              reader,
            )
          : list;
      const out = { ...event };
      if (out.message)
        out.message = { ...out.message, links: links(out.message.links) };
      if (out.payload?.links)
        out.payload = { ...out.payload, links: links(out.payload.links) };
      if (out.before)
        out.before = { ...out.before, links: links(out.before.links) };
      return out;
    },
    ref,
  };
}
