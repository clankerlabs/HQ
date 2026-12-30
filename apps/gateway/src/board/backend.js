// The board backend: everything one board does, over a small storage seam, so the same code runs
// in a Durable Object (over `ctx.storage.sql`) and, in tests, in Node (over `node:sqlite`).
//
// The seam is what the backend asks of its store, and nothing else:
//
//   exec(sql, ...params)  run one statement, synchronously, and return its rows as plain objects
//   transaction(fn)       run fn atomically and return what it returns: every write of one request
//                         happens in one call, so a request lands whole or not at all
//   alarm.set(at)         wake the object at `at` (epoch ms), or never when null: timers run on this
//   now()                 the clock, for a store that wants its own (tests)
//
// The backend is `board()`'s `Backend`: it stores and answers, and board() above it verifies the
// caller, applies the access rules and runs the middleware. A board is one log of events
// (`board_events`) and the tables that follow from it (see tables.js); a message's id is the
// index of its post in the log.
import { BUILT_IN_SCHEMAS, canonical, checkDefinition, parseSchemaId } from "@vercel/board/schemas";
import { createTables } from "./tables.js";
import { SCHEMA } from "./schema.js";
import { createGrants } from "./grants.js";
import { createTasks, taskLimits } from "./tasks.js";
import { createAutomations } from "./automations.js";
import { createSchedules, scheduleAt } from "./schedules.js";
import { createSyncState, SYNC_EVENTS } from "./syncstate.js";
import { createWatch } from "./watch.js";
import { createSyncRoutes } from "./sync.js";
import {
  authored, authorize, badRequest, blindText, clean, conflict, duplicateId, forbidden, fromRequest, HttpError,
  notFound, sameAuthor, selfIdentity, spend, textTooLong, TEXT_MAX, FILES_PER_MESSAGE_MAX, wroteAs,
  ATTACHMENT_BYTES_MAX, IMPORT_BYTES_MAX, ownSync, DERIVED_ID,
} from "./support.js";
import {
  actorView, concernedMessageId, eventView, indexOf, linkedIds, mentionTerm, mentionTerms, meTerms,
  messageView, ref, extractMentions,
} from "./model.js";
import { redactCredentials } from "@clankerlabs/coordinator/diff-safety";

/** The protocol version this backend speaks: the pinned package's. A test holds the two together. */
const PROTOCOL_VERSION = "0.64.0";
/** What a board stores of a file's bytes in one row: under the store's value limit. */
const CHUNK_BYTES = 1024 * 1024;
const EDITED_HOLD = "edited";
const EDITED = "its text was edited by someone who does not own the task";
/** Bookkeeping events, shown in a feed only with `all`. */
const HIDDEN = new Set(["actor.seen", "message.synced", "message.files_synced", "task.renewed"]);
const FEED_PAGE = 200;
const LAST_PAGES = 10;
const OWN = { self: null, origin: { via: { kind: "client", name: null } } };
const noScheduler = () => new HttpError(501, "no_scheduler", "this board has no scheduler, so it can't send later");
const NEVER = new AbortController().signal;
const noManagedSync = () => new HttpError(501, "no_managed_sync", "this board runs no syncs of its own: Vercel's board does, and a board kept here syncs what board({ sync }) names");

/**
 * What an agent writes is kept without the credentials in it (`redactCredentials`: exact key shapes, prose
 * untouched), whatever it was sent with: the runner, a tool, the board's own CLI, a scheduled send. Each
 * method that keeps text, and where its text is. Done before the method runs, so a post sent twice is
 * compared as it was kept.
 */
const redacted = (...fields) => (input) => ({ ...input, ...Object.fromEntries(fields.filter((f) => typeof input[f] === "string").map((f) => [f, redactCredentials(input[f])])) });
const AGENT_TEXT = {
  post: redacted("text"),
  edit: redacted("text"),
  schedule: redacted("text"),
  createTask: redacted("text"),
  createTasks: (input) => ({ ...input, tasks: input.tasks.map(redacted("text")) }),
  completeTask: redacted("result"),
  failTask: redacted("reason"),
  blockTask: redacted("reason"),
  cancelTask: redacted("reason"),
};
/** Written by a profile of a person (an agent, a hook), and not by the person through a page (`web-<host>`, src/frontends.js), whose words are theirs. */
const byAgent = ({ author }) => typeof author.profile === "string" && !author.profile.startsWith("web-");

const parse = (row) => (row === undefined || row === null ? null : JSON.parse(String(row.data)));
const base64url = (bytes) => {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
/** 128 random bits as base64url, drawn again when they would start with `-`, which a command line reads as a flag. */
function attachmentId() {
  for (;;) {
    const id = base64url(crypto.getRandomValues(new Uint8Array(16)));
    if (!id.startsWith("-")) return id;
  }
}
const ATTACHMENT_ID = /^(?:[A-Za-z0-9_-]{22}|att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** A message's or a cursor's id in a request, as the log index it names. */
function cursorAt(value) {
  const index = indexOf(value);
  if (index === null) throw badRequest(`${value} isn't a cursor or a message ID on this board`, "invalid_cursor");
  return index;
}
const olderRef = (position) => `${position.at}.${position.id}`;
function olderAt(value) {
  const match = /^(\d{1,15})\.(\d{1,15})$/.exec(value);
  if (!match) throw badRequest(`${value} isn't a page of threads on this board`, "invalid_cursor");
  return { at: Number(match[1]), id: Number(match[2]) };
}
/** The message a ref names, or a 404 for one that names nothing here. */
function messageAt(value) {
  const index = indexOf(value);
  if (index === null || index === 0) throw notFound(`message not found: #${value}`, "message_not_found");
  return index;
}
/** A reply's `after`, as a message index; one that is not one is 0, which names no message. */
const afterAt = (value) => (value === undefined ? undefined : (indexOf(value) ?? 0));
const messageNotFound = (id) => () => notFound(`message not found: #${id}`, "message_not_found");
const hasLabels = (labels) => Object.keys(labels ?? {}).length > 0;
const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);
const hasCriteria = (filters) =>
  filters.channel !== undefined || filters.re !== undefined || filters.by !== undefined || filters.mentions !== undefined || filters.from !== undefined || filters.text !== undefined || (filters.label?.length ?? 0) > 0;

/**
 * The backend over `seam`. `options.now` is the clock; `options.blobChunk` the most one stored
 * row of a file holds (tests make it small to prove a file spans rows); `options.admit` the host's own
 * answer to whether a scheduled send's creator may still act (see `createSchedules`).
 */
export function createBoardBackend(seam, options = {}) {
  const clock = options.now ?? (() => Date.now());
  const chunkBytes = options.blobChunk ?? CHUNK_BYTES;
  const exec = (sql, ...params) => seam.exec(sql, ...params);
  const first = (sql, ...params) => seam.exec(sql, ...params)[0];
  const guarded = (work) => seam.transaction(work);

  for (const statement of SCHEMA) exec(statement);
  const t = createTables(seam);
  const syncState = createSyncState(seam);
  let binding = null;
  let ownHandle = null;
  const waiters = new Set();
  /** Wakes the feeds waiting on the log: called after each write lands. */
  const wake = () => {
    for (const resume of [...waiters]) resume();
  };
  /** Waits up to `ms` for the next write to land, or until `signal` aborts. */
  const untilWrite = (ms, signal) =>
    new Promise((resolve) => {
      const done = () => {
        waiters.delete(done);
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  // ---- timers: claim leases and scheduled sends, on the object's one alarm ---------------------
  let timersDirty = false;
  /** Arms a claim's lease: one row per claim, replaced by a renewal. */
  const armLease = (task, epoch, at) => {
    exec("insert or replace into board_leases (task, epoch, at) values (?, ?, ?)", task, epoch, at);
    timersDirty = true;
  };
  const timersChanged = () => {
    timersDirty = true;
  };
  /** Sets the alarm to the earliest timer the board holds, or to none. */
  function rearm() {
    timersDirty = false;
    const times = [first("select min(at) as at from board_leases")?.at, first("select min(next) as at from board_schedules where next is not null")?.at]
      .filter((at) => at !== null && at !== undefined)
      .map(Number);
    seam.alarm?.set(times.length > 0 ? Math.min(...times) : null);
  }

  const deps = {
    now: clock,
    accessNow: (principal, grants) => binding.accessNow(principal, grants),
    explain: (principal, channel) => binding.explain(principal, channel),
    team: async () => (await binding.project()).teamId,
    logins: () => binding.logins,
  };
  const access = createGrants(seam, deps);

  const identityOf = (caller) => ("identity" in caller ? caller.identity : selfIdentity(caller));

  // ---- the log ----------------------------------------------------------------------------

  /** Appends one event and applies it to the tables, inside the caller's transaction. */
  function append(type, payload, id) {
    const index = t.position() + 1;
    const createdAt = clock();
    const eventId = id ?? crypto.randomUUID();
    exec("insert into board_events (idx, event_id, type, payload, created_at) values (?, ?, ?, ?, ?)", index, clean(eventId), type, JSON.stringify(payload), createdAt);
    const row = { index, id: eventId, type, payload, createdAt };
    project(row);
    return row;
  }

  function project(row) {
    const { type, payload } = row;
    if (type === "actor.seen") {
      const previous = actorRecord(payload.actor);
      const record = {
        id: payload.actor,
        kind: payload.kind,
        handle: payload.handle,
        name: payload.name,
        avatar: payload.avatar,
        ...(payload.via ? { via: { ...payload.via } } : {}),
        ...(payload.platform ? { platform: payload.platform } : {}),
        ...(payload.person ? { person: payload.person } : {}),
        ...(payload.host || previous?.host ? { host: true } : {}),
        ...(payload.verified ? { verified: true } : {}),
      };
      exec("insert into board_actors (id, handle_lower, data) values (?, ?, ?) on conflict (id) do update set handle_lower = excluded.handle_lower, data = excluded.data", clean(record.id), clean(record.handle.toLowerCase()), JSON.stringify(record));
    } else if (type === "channel.created") {
      t.touchChannel(payload.channel);
    } else if (type === "message.posted") {
      t.touchChannel(payload.channel, { index: row.index, root: payload.re === null });
      t.applyMessageEvent(row);
    } else if (concernedMessageId(row, row.index) !== null) {
      t.applyMessageEvent(row);
    }
    if (SYNC_EVENTS.has(type)) syncState.apply(row);
  }

  // ---- who is who ---------------------------------------------------------------------------

  const actorRecord = (id) => parse(first("select data from board_actors where id = ?", id));
  const allActors = () => exec("select data from board_actors").map(parse);
  const actorsByHandle = (handle) => exec("select data from board_actors where handle_lower = ?", handle).map(parse);
  /** The records of `ids` (and those of the authors of `messages`), as a Map the views read. */
  function actorMap(ids) {
    const map = new Map();
    for (const id of new Set(ids)) {
      const found = actorRecord(id);
      if (found) map.set(id, found);
    }
    return map;
  }
  const authorsOf = (messages) => messages.flatMap((message) => [message.by.actor, ...Object.values(message.reactions).flat()]);

  /** An `actor.seen` payload when the board does not already know the writer as it shows, else null. */
  function seenFor(identity) {
    const { actor, principal } = identity;
    const verified = principal.kind === "external" ? actor.verified === true : !principal.id.startsWith("board:");
    const host = principal.facts?.issuer === "host";
    const existing = actorRecord(actor.id);
    const seen = {
      ...actor,
      verified,
      ...(actor.kind === "external" && actor.avatar === null ? { avatar: existing?.avatar ?? null } : {}),
      ...(actor.via === undefined && existing?.via ? { via: existing.via } : {}),
      ...(actor.platform === undefined && existing?.platform ? { platform: existing.platform } : {}),
    };
    if (
      existing && existing.kind === seen.kind && existing.handle === seen.handle && existing.name === seen.name && existing.avatar === seen.avatar &&
      existing.via?.name === seen.via?.name && existing.via?.environment === seen.via?.environment && existing.platform === seen.platform &&
      existing.person === seen.person && (existing.verified === true) === (seen.verified === true) && (!host || existing.host)
    ) return null;
    return {
      actor: seen.id,
      kind: seen.kind,
      handle: clean(seen.handle),
      name: clean(seen.name),
      avatar: seen.avatar,
      ...(seen.via ? { via: { name: clean(seen.via.name), environment: seen.via.environment } } : {}),
      ...(seen.platform ? { platform: seen.platform } : {}),
      ...(seen.person ? { person: seen.person } : {}),
      ...(host ? { host: true } : {}),
      ...(seen.verified ? { verified: true } : {}),
    };
  }
  const recordSeen = (identity) => {
    const seen = seenFor(identity);
    if (seen) append("actor.seen", seen);
  };
  /** Introduces the platform users an import's text mentions that the board has not met: who they are, as the import names them. One it knows keeps its record. */
  function meet(introduces, author) {
    const met = new Set([author]);
    for (const actor of introduces ?? []) {
      if (met.has(actor.id) || actorRecord(actor.id)) continue;
      met.add(actor.id);
      append("actor.seen", {
        actor: actor.id,
        kind: actor.kind,
        handle: clean(actor.handle),
        name: clean(actor.name),
        avatar: actor.avatar,
        ...(actor.via ? { via: { name: clean(actor.via.name), environment: actor.via.environment } } : {}),
        ...(actor.platform ? { platform: actor.platform } : {}),
        ...(actor.person ? { person: actor.person } : {}),
        ...(actor.verified ? { verified: true } : {}),
      });
    }
  }

  // ---- reading ------------------------------------------------------------------------------

  const channelOf = (id) => first("select channel from board_messages where id = ?", id)?.channel;
  /** The reader of views of `messages`: what a link shows depends on where the message it points to lives. */
  function readerOf(access_, linked) {
    if (access_.readsAll) return { access: access_, channelOf: () => undefined };
    const found = new Map();
    for (const id of new Set(linked)) if (id > 0) found.set(id, channelOf(id));
    return { access: access_, channelOf: (id) => found.get(id) };
  }
  const readerFor = (access_, messages) => readerOf(access_, [...messages].flatMap((message) => linkedIds(message.links)));
  const view = (message, actors, reader) => messageView(message, actors, reader);

  /** `filter`, narrowed to the channels `access` reads among those the board has. */
  function readable(filter, access_) {
    if (access_.readsAll) return filter;
    const known = t.channels().map((channel) => channel.path);
    const { channel, ...rest } = filter;
    const within = (path) => !channel || path === channel.path || (channel.subtree && path.startsWith(`${channel.path}/`));
    return { ...rest, channels: known.filter((path) => within(path) && access_.readable(path)) };
  }

  const actorSet = (value) => {
    const exact = actorRecord(value);
    return exact ? new Set([value]) : new Set(actorsByHandle(value.toLowerCase()).map((a) => a.id));
  };
  function authorOf(value, context) {
    if (value === "me" && context.me) return { actors: new Set([context.me.id]), principals: new Set() };
    const ids = actorSet(value);
    return { actors: ids, principals: new Set([...ids].filter((id) => actorRecord(id)?.kind === "person")) };
  }
  function mentionFilter(value, context) {
    if (value === "me") return { terms: context.me === null ? [] : meTerms(context.me), prefixes: [] };
    const under = (name) => (name.includes(":") ? `${name}+` : `${mentionTerm(name)}/`);
    const terms = new Set([mentionTerm(value)]);
    const prefixes = new Set([under(value)]);
    if (!context.access.readsAll) return { terms: [...terms], prefixes: [...prefixes] };
    for (const id of actorSet(value)) {
      const actor = actorRecord(id);
      terms.add(id).add(mentionTerm(actor.handle));
      prefixes.add(under(actor.handle)).add(under(id));
    }
    return { terms: [...terms], prefixes: [...prefixes] };
  }
  /** The filters as the tables take them: handles resolved to who they cover, mentions to the terms they match. */
  function toMessageFilter(filters, context) {
    const out = {};
    const channel = filters.channel;
    if (channel !== undefined) out.channel = channel.endsWith("/") ? { path: channel.slice(0, -1), subtree: true } : { path: channel, subtree: false };
    if (filters.re !== undefined) out.re = indexOf(filters.re) ?? -1;
    if (filters.by !== undefined) {
      const who = authorOf(filters.by, context);
      out.by = { actors: [...who.actors], principals: [...who.principals] };
    }
    if (filters.mentions !== undefined) out.mentions = mentionFilter(filters.mentions, context);
    if (filters.from !== undefined) out.from = filters.from;
    if (filters.text !== undefined) out.text = filters.text.toLowerCase();
    if (filters.label?.length) out.labels = filters.label.map(([key, values]) => ({ key, values }));
    return out;
  }
  const hasLabel = (labels, [key, values]) => Object.hasOwn(labels, key) && (values === null || values.includes(labels[key]));
  /** A feed's filter as a test of one message, as of log index `index` (a label matches on the message or its root). */
  function compileFilter(filters, context, index) {
    const { access: access_ } = context;
    const text = filters.text?.toLowerCase();
    const labels = filters.label ?? [];
    const channel = filters.channel;
    const subtree = channel?.endsWith("/") ? channel.slice(0, -1) : null;
    const by = filters.by === undefined ? null : authorOf(filters.by, context);
    const re = filters.re === undefined ? undefined : (indexOf(filters.re) ?? -1);
    const mentions = filters.mentions === undefined ? null : mentionFilter(filters.mentions, context);
    return (message) => {
      if (!message || !access_.readable(message.channel)) return false;
      if (channel !== undefined) {
        if (subtree !== null) {
          if (message.channel !== subtree && !message.channel.startsWith(`${subtree}/`)) return false;
        } else if (message.channel !== channel) return false;
      }
      if (re !== undefined && message.id !== re && message.re !== re) return false;
      if (by !== null && !(by.actors.has(message.by.actor) || (message.by.principal !== undefined && by.principals.has(message.by.principal)))) return false;
      if (mentions !== null && !mentionTerms(message.text).some((term) => mentions.terms.includes(term) || mentions.prefixes.some((prefix) => term.startsWith(prefix)))) return false;
      if (filters.from !== undefined && (message.from ?? "board") !== filters.from) return false;
      if (text !== undefined && !message.text.toLowerCase().includes(text)) return false;
      if (labels.length > 0) {
        const root = message.re === null ? undefined : t.messagesAt([message.re], index).get(message.re);
        for (const label of labels) if (!hasLabel(message.labels, label) && !(root && hasLabel(root.labels, label))) return false;
      }
      return true;
    };
  }

  // ---- what a write may do ------------------------------------------------------------------

  const authorizeMessage = (access_, permission, id) => {
    const message = t.message(id);
    if (!message) throw messageNotFound(id)();
    return { message, proof: authorize(access_, permission, message.channel, messageNotFound(id)) };
  };
  /** Your own message, to edit or delete: `post` in its channel; someone else's answers 404 where you cannot read it, 403 where you can. */
  function authorizeOwn(identity, id, verb) {
    const { principal } = identity;
    const message = t.message(id);
    if (!message) throw messageNotFound(id)();
    const canRead = principal.access.readable(message.channel);
    if (!wroteAs(identity, message.by) || (!canRead && !message.blind)) {
      if (!canRead) throw messageNotFound(id)();
      throw forbidden(`only the author can ${verb} a message`);
    }
    return { message, proof: authorize(principal.access, "post", message.channel) };
  }
  function authorizePost(access_, input) {
    let channel;
    let re;
    if (input.re !== undefined) {
      re = authorizeMessage(access_, "read", input.re).message;
      channel = re.channel;
    } else {
      if (!input.channel) throw badRequest("a post needs a channel");
      channel = input.channel;
    }
    return { post: authorize(access_, "post", channel), ...(re ? { re } : {}), ...(hasLabels(input.labels) ? { label: authorize(access_, "label", channel) } : {}) };
  }
  const withinLimits = ({ text, attachments }) => {
    if (text.length > TEXT_MAX) throw textTooLong();
    if ((attachments?.length ?? 0) > FILES_PER_MESSAGE_MAX) throw badRequest("attachments: a message carries at most 10");
  };
  /** Refuses a request's post an id that is someone else's to post with: the board's own, another client's key, or a sync's import. */
  function ownId(caller, principal, id) {
    if (!fromRequest(caller) || id === undefined) return;
    if (DERIVED_ID.test(id)) throw badRequest("id: UUIDv8s are the board's own, for the writes it makes itself");
    if (id.startsWith("key:") && !id.startsWith(`key:${principal.id}:`)) throw badRequest(`id: key:… IDs derive from a client's key, and this token's are key:${principal.id}:…`);
    if (id.startsWith("sync:")) throw badRequest("id: sync:… IDs are what sync imports, under the principal that imports them");
  }

  // ---- files --------------------------------------------------------------------------------

  const uploadOf = (id) => {
    const row = ATTACHMENT_ID.test(id) ? first("select id, name, type, size, uploaded_by as uploadedBy from board_files where id = ?", id) : undefined;
    if (!row) throw notFound(`no attachment: ${id}`, "attachment_not_found");
    return { attachment: { id: row.id, name: row.name, type: row.type, size: Number(row.size) }, uploadedBy: row.uploadedBy ?? null };
  };
  /** Whether `principal` may have a file: one it uploaded, or one a message it can read carries. */
  function attachmentReadable(principal, id, uploader) {
    if (principal.access.readsAll || uploader === principal.id) return true;
    return t.withAttachment(id).some((message) => principal.access.readable(message.channel));
  }
  /** The files a write carries, as the board stored them: each one the caller may have, or 404 as if it did not exist. */
  const attachmentsFor = (principal, ids) =>
    [...new Set(ids ?? [])].map((id) => {
      const { attachment, uploadedBy } = uploadOf(id);
      if (!attachmentReadable(principal, id, uploadedBy)) throw notFound(`no attachment: ${id}`, "attachment_not_found");
      return attachment;
    });

  // ---- writes -------------------------------------------------------------------------------

  /** A post that landed, as its author may have it back: the same author's, and one in a channel it cannot read only if it posted blind. */
  function landedFor(identity, landed) {
    if (!sameAuthor(landed.by, identity.author)) return null;
    const { access: access_ } = identity.principal;
    if (access_.readable(landed.channel)) return view(landed, actorMap(authorsOf([landed])), readerFor(access_, [landed]));
    if (!landed.blind) return null;
    const posted = t.messagesAt([landed.id], landed.id).get(landed.id) ?? landed;
    return { ...view(posted, actorMap(authorsOf([posted])), readerFor(access_, [posted])), text: blindText(posted.text, identity.actor.id) };
  }
  const shownTo = (shown, access_, sent) => (!access_.readable(shown.channel) ? { ...shown, text: sent } : shown);

  function replayOf(input, place, sent) {
    if (input.id === undefined) return null;
    const landed = t.byEventId(input.id);
    if (!landed) return null;
    if (landed.channel !== place.channel || landed.re !== place.re || landed.replyTo !== place.replyTo) throw duplicateId();
    const shown = landedFor(input.identity, landed);
    if (!shown) throw duplicateId();
    return shownTo(shown, input.identity.principal.access, sent);
  }

  /** Posts one message: its events in one append. `input.along` makes events that belong with a new thread's root (a task's). */
  function writePost(input) {
    const { identity } = input;
    const sent = input.text;
    let channel = input.channel;
    let re = null;
    let replyTo = null;
    let thread;
    const id = input.id ?? (input.re === undefined ? crypto.randomUUID() : undefined);
    if (input.re !== undefined) {
      const target = input.proofs.re;
      if (target?.id !== input.re) throw new Error(`a reply to #${input.re} needs proofs for that message`);
      re = target.re ?? target.id;
      replyTo = target.id === re ? null : target.id;
      channel = target.channel;
      thread = target.thread;
    } else {
      if (!channel) throw badRequest("a post needs a channel");
      if (input.after !== undefined) throw badRequest("`after` is for replies", "invalid_after");
      thread = id;
    }
    spend(input.proofs.post, "post", { channel });
    if (hasLabels(input.labels)) spend(input.proofs.label, "label", { channel });
    const replayed = replayOf(input, { channel, re, replyTo }, sent);
    if (replayed) return replayed;
    if (input.after !== undefined) {
      if (t.message(input.after)?.thread !== thread) throw badRequest(`after names no message in #${re}'s thread`, "invalid_after");
      const [newer] = t.messages({ re }, { after: input.after, limit: 1 }).messages;
      if (newer) throw conflict("newer_message", `#${newer.id} came after #${input.after}`);
    }
    recordSeen(identity);
    meet(input.introduces, identity.actor.id);
    const blind = !identity.principal.access.readable(channel);
    const posted = append(
      "message.posted",
      {
        channel,
        text: input.text,
        re,
        replyTo,
        thread,
        labels: input.labels ?? {},
        noSync: input.noSync ?? false,
        by: identity.author,
        origin: input.origin ?? null,
        from: input.from ?? null,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.links?.length ? { links: input.links } : {}),
        ...(input.schedule ? { schedule: input.schedule } : {}),
        ...(blind ? { blind: true } : {}),
        ...(input.importedBy !== undefined ? { importedBy: input.importedBy } : {}),
      },
      id,
    );
    input.along?.(posted);
    const message = t.message(posted.index);
    if (input.importedBy === undefined) options.posted?.({ id: message.id, root: re ?? message.id, channel, text: input.text, labels: input.labels ?? {}, by: identity.author, name: identity.actor.handle });
    return shownTo(view(message, actorMap(authorsOf([message])), readerFor(identity.principal.access, [message])), identity.principal.access, sent);
  }

  function postNow(caller, identity, parsed) {
    const { principal } = identity;
    withinLimits(parsed);
    const body = { ...parsed, re: parsed.re === undefined ? undefined : messageAt(parsed.re) };
    const proofs = authorizePost(principal.access, body);
    ownId(caller, principal, body.id);
    const attachments = attachmentsFor(principal, body.attachments);
    const { schedule } = caller.origin ?? {};
    return writePost({
      attachments,
      identity,
      proofs,
      channel: body.channel,
      re: body.re,
      text: body.text,
      labels: body.labels,
      noSync: body.noSync,
      id: body.id,
      after: afterAt(body.after),
      ...(schedule && !fromRequest(caller) ? { schedule } : {}),
    });
  }

  const revisionOf = (message) => message.revision ?? message.id;
  function atRevision(message, id, revision) {
    if (revision === undefined) return;
    const current = message ? revisionOf(message) : null;
    if (current !== revision) throw conflict("revision_conflict", message?.deleted ? `#${id} was deleted since revision ${revision}` : `#${id} was edited since revision ${revision}: it's at ${current}`);
  }

  /** The hold an edit of a task's root brings, by anyone but the task's owner. */
  function heldByEdit(root, editor) {
    const task = root?.task;
    const owner = task !== undefined && wroteAs(editor, { principal: task.owner, actor: task.by }) && editor.principal.kind !== "external";
    if (!root || root.deleted || !task || owner) return null;
    if (task.state !== "waiting" && task.state !== "ready" && task.state !== "claimed") return null;
    return { id: root.id, thread: root.thread, kind: EDITED_HOLD, reason: EDITED, by: editor.author };
  }
  /** The cancel a delete of a task's root brings, unless the task has completed or been canceled. */
  function canceledByDelete(root, deleter) {
    const task = root?.task;
    if (!root || !task || task.state === "completed" || task.state === "canceled") return null;
    return { id: root.id, thread: root.thread, reason: "deleted", by: deleter.author };
  }

  function writeEdit(identity, authorized, { text, revision, from, asAuthor = true, introduces }) {
    const message = authorized.message;
    spend(authorized.proof, "post", message);
    if (asAuthor !== false && !authored(message, identity)) throw forbidden("only the author can edit a message");
    if (message.deleted) {
      if (revision !== undefined && revision !== revisionOf(message)) throw conflict("revision_conflict", `#${message.id} was deleted since revision ${revision}`);
      throw badRequest("message was deleted", "message_deleted");
    }
    atRevision(message, message.id, revision);
    recordSeen(identity);
    meet(introduces, identity.actor.id);
    append("message.edited", { id: message.id, thread: message.thread, text, by: identity.author, from: from ?? null });
    if (message.re === null) {
      const hold = heldByEdit(t.message(message.id), identity);
      if (hold) append("task.blocked", hold);
    }
  }

  function writeDelete(identity, authorized, { revision, from, asAuthor = true }) {
    const message = authorized.message;
    spend(authorized.proof, "post", message);
    if (asAuthor !== false && !authored(message, identity)) throw forbidden("only the author can delete a message");
    if (message.deleted) {
      if (revision !== undefined && revision !== revisionOf(message)) throw conflict("revision_conflict", `#${message.id} was deleted since revision ${revision}`);
      return;
    }
    atRevision(message, message.id, revision);
    recordSeen(identity);
    if (message.re === null) {
      const cancel = canceledByDelete(message, identity);
      if (cancel) append("task.canceled", cancel);
    }
    append("message.deleted", { id: message.id, thread: message.thread, by: identity.author, from: from ?? null });
  }

  function writeReaction(identity, authorized, { emoji, remove, from }) {
    const message = authorized.message;
    spend(authorized.proof, "react", message);
    if (message.deleted) throw badRequest("message was deleted", "message_deleted");
    recordSeen(identity);
    append(remove ? "reaction.removed" : "reaction.added", { id: message.id, thread: message.thread, emoji, by: identity.author, from: from ?? null });
  }

  function writeLabels(identity, authorized, { set, unset, if: expected }) {
    const message = authorized.message;
    spend(authorized.proof, "label", message);
    if (message.deleted) throw badRequest("message was deleted", "message_deleted");
    if (expected !== undefined && Object.keys(expected).length > 0) {
      for (const key of Object.keys(expected).sort()) {
        const now = own(message.labels, key);
        if (now === expected[key] || (now === undefined && expected[key] === null)) continue;
        const wanted = expected[key];
        throw conflict("label_conflict", wanted === null ? `${key} is set` : now === undefined ? `${key} isn't set` : `${key} isn't ${wanted}`);
      }
    }
    recordSeen(identity);
    append("labels.changed", { id: message.id, thread: message.thread, set: set ?? {}, unset: unset ?? [], by: identity.author });
    options.labelled?.({ id: message.id, root: message.re ?? message.id, channel: message.channel, labels: message.labels, by: message.by, startedAt: Date.parse(message.createdAt) }, set ?? {});
  }

  function writeChannel(identity, path) {
    const { access: access_ } = identity.principal;
    authorize(access_, "read", path);
    authorize(access_, "post", path);
    const found = t.channel(path);
    if (found) return { channel: found, created: false };
    recordSeen(identity);
    append("channel.created", { channel: path, by: identity.author });
    return { channel: { path, lastIndex: 0, messages: 0, threads: 0 }, created: true };
  }

  // ---- the feed -----------------------------------------------------------------------------

  const eventsBetween = (from, to) =>
    exec("select idx, event_id, type, payload, created_at from board_events where idx >= ? and idx <= ? order by idx", from, to).map((row) => ({
      index: Number(row.idx),
      id: row.event_id,
      type: row.type,
      payload: JSON.parse(String(row.payload)),
      createdAt: Number(row.created_at),
    }));

  /** One event as a subscriber sees it, or null when it shows none of it: one choke point for tail, wait and poll. */
  function feedStep(feed, event) {
    const id = concernedMessageId(event, event.index);
    const before = id === null || event.type === "message.posted" ? undefined : t.messagesAt([id], event.index - 1).get(id);
    const after = id === null ? undefined : t.messagesAt([id], event.index).get(id);
    const message = after ?? before;
    const readableNow = id === null ? feed.access.readsAll : message !== undefined && feed.access.readable(message.channel);
    const hidden = HIDDEN.has(event.type) && !feed.all;
    if (!(readableNow && !hidden && (feed.criteria ? feed.match(before, event.index) || feed.match(after, event.index) : id !== null || feed.all))) return null;
    const actors = actorMap([event.payload.by?.actor, ...(after ? authorsOf([after]) : [])].filter(Boolean));
    const reader = readerOf(feed.access, [...(after?.links ?? []), ...(event.payload.links ?? [])].flatMap((link) => (link.message === null ? [] : [link.message])));
    return eventView(event, event.index, after, actors, reader);
  }
  const newFeed = (caller, identity, query) => {
    const me = { id: identity.actor.id, handle: identity.actor.handle };
    const access_ = identity.principal.access;
    return {
      access: access_,
      all: query.all ?? false,
      criteria: hasCriteria(query),
      match: (message, index) => compileFilter(query, { me, access: access_ }, index)(message),
      filters: query,
    };
  };

  /** The newest `last` matching events, oldest first, each with its message as it is now. */
  function lastFeed(feed, last) {
    const head = t.position();
    let events = [];
    for (let to = head, pages = 0; to >= 1 && events.length < last && pages < LAST_PAGES; pages++) {
      const from = Math.max(1, to - FEED_PAGE + 1);
      const found = [];
      for (const event of eventsBetween(from, to)) {
        const shown = feedStep(feed, event);
        if (shown) found.push(shown);
      }
      events = [...found, ...events];
      to = from - 1;
    }
    return { events: asNow(feed, events.slice(-last), head), cursor: head };
  }
  const CONTENT = ["text", "blocks", "attachments", "links", "labels"];
  function asNow(feed, events, head) {
    const idOf = (event) => (event.message ? indexOf(event.message.id) : null);
    const ids = [...new Set(events.flatMap((event) => idOf(event) ?? []))];
    if (ids.length === 0) return events;
    const now = t.messagesAt(ids, head);
    const reader = readerFor(feed.access, now.values());
    const byWords = feed.filters.text !== undefined || feed.filters.mentions !== undefined;
    return events.flatMap((event) => {
      const id = idOf(event);
      if (id === null || !event.message) return [event];
      const current = now.get(id);
      if (!current || !feed.access.readable(current.channel)) return [];
      const shown = view(current, actorMap(authorsOf([current])), reader);
      if (byWords && (shown.deleted || shown.text !== event.message.text)) return [];
      const payload = { ...event.payload };
      for (const key of CONTENT) {
        if (!(key in payload)) continue;
        const was = payload[key];
        payload[key] = key === "attachments" && Array.isArray(was) && was.every((item) => typeof item === "string") ? shown.attachments.map((attachment) => attachment.id) : shown[key];
      }
      const settled = carried({ ...event, payload, message: shown });
      return settled ? [settled] : [];
    });
  }
  /** An event of a read of the feed's end, with nothing its message no longer carries; null for one whose point is gone. */
  function carried(event) {
    const { message, payload } = event;
    switch (event.type) {
      case "reaction.added":
      case "reaction.removed":
        return own(message.reactions, payload.emoji)?.includes(payload.by?.actor ?? "") ? event : null;
      case "message.synced":
      case "message.files_synced":
        return message.deleted ? null : event;
      case "message.sync_failed":
        return own(message.undelivered, payload.target) === payload.error ? event : null;
      case "task.failed":
        return message.task?.reason === payload.reason ? event : null;
      case "task.blocked":
        return message.task?.blocked?.reason === payload.reason ? event : null;
      case "labels.changed": {
        const set = Object.fromEntries(Object.entries(payload.set ?? {}).filter(([key, value]) => own(message.labels, key) === value));
        return { ...event, payload: { ...payload, set } };
      }
      default:
        return event;
    }
  }

  /** One long poll: matching events already in the log return at once; otherwise it waits up to `waitMs` for the first new match. */
  async function pollFeed(feed, after, waitMs, signal) {
    const head = t.position();
    let cursor = after === undefined || after >= head ? head : after;
    const deadline = clock() + waitMs;
    for (;;) {
      const events = [];
      const backlog = eventsBetween(cursor + 1, cursor + FEED_PAGE);
      for (const event of backlog) {
        cursor = event.index;
        const shown = feedStep(feed, event);
        if (shown) events.push(shown);
      }
      if (events.length > 0 || backlog.length === FEED_PAGE) return { events, cursor };
      const left = deadline - clock();
      if (left <= 0 || signal?.aborted) return { events, cursor };
      await untilWrite(left, signal);
    }
  }

  // ---- the protocol -------------------------------------------------------------------------

  /** Runs a write whole, in one transaction, and wakes the feeds once it landed. */
  const writing = (work) => {
    const result = guarded(work);
    wake();
    if (timersDirty) rearm();
    void watch.kick();
    return result;
  };

  const viewFor = (identity, message) => view(message, actorMap(authorsOf([message])), readerFor(identity.principal.access, [message]));
  const tasks = createTasks({
    t,
    clock,
    exec,
    append,
    recordSeen,
    armLease,
    identityOf,
    messageAt,
    authorizeMessage,
    authorizePost,
    ownId,
    attachmentsFor,
    writePost,
    landedFor,
    toMessageFilter,
    authorOf,
    actorMap,
    authorsOf,
    readerFor,
    viewOf: view,
    view: viewFor,
  });
  const schedules = createSchedules({
    clock,
    exec,
    writing: (work) => writing(work),
    timersChanged,
    actorMap,
    message: (id) => t.message(id),
    authorizePost,
    accessNow: (principal) => binding.accessNow(principal),
    // Whether a schedule's creator is still admitted to the gateway and this board, as the host judges a live request
    // (`options.admit(principal, token)`: `{ ok }`, or a throw when it cannot say). A board with no host has none to ask.
    admit: options.admit ?? null,
    handle: (caller) => binding.handle(caller),
  });

  const automations = createAutomations({ clock, exec, writing: (work) => writing(work), timersChanged, authorizePost, all: schedules.all, save: schedules.save });
  /** A person as the board knows them, with what they may do now: for a call that comes with no request of the protocol's. */
  async function personIdentity(principal) {
    const access = await binding.accessNow(principal);
    if (!access) return null;
    const { id, kind, handle } = principal;
    const seen = actorRecord(id);
    return { principal: { ...principal, access }, author: { actor: id, principal: id, profile: null }, actor: { id, kind, handle, name: seen?.name ?? handle, avatar: seen?.avatar ?? null } };
  }

  const linkedOf = (messages, event) => [...messages.flatMap((message) => message.links), ...(event.payload.links ?? [])].flatMap((link) => (link.message === null ? [] : [link.message]));
  const watch = createWatch({
    exec,
    clock,
    t,
    guarded,
    wake,
    actorMap,
    authorsOf,
    compileFilter,
    readerOf,
    linkedOf,
    eventsBetween,
    accessNow: (principal) => binding.accessNow(principal),
  });
  const syncRoutes = createSyncRoutes({
    exec,
    clock,
    t,
    syncState,
    watch,
    binding: () => binding,
    identityOf,
    actorRecord,
    attachmentsFor,
    authorizePost,
    authorizeMessage,
    writePost,
    writeEdit,
    writeDelete,
    writeReaction,
    writeLabels,
    append,
    recordSeen,
    writing: (work) => writing(work),
    readerOf,
    untilWrite,
    messageAt,
    afterAt,
    methods: () => methods,
  });

  const methods = {
    async discovery() {
      const url = binding.url() ?? (ownHandle ??= binding.handle(OWN)).url;
      const { id, teamId } = await binding.project();
      return { version: PROTOCOL_VERSION, url, audience: url, team_id: teamId, project_id: id, sync: await syncRoutes.syncEntries() };
    },
    async me(caller) {
      const { principal, author, actor } = identityOf(caller);
      return {
        actor: actor.id,
        principal: principal.id,
        kind: actor.kind,
        handle: actor.handle,
        name: actor.name,
        avatar: actor.avatar,
        profile: author.profile,
        ...(actor.via ? { via: { ...actor.via } } : {}),
        expiresAt: principal.expiresAt?.toISOString() ?? null,
        can: principal.access.summary(),
      };
    },
    async channels(caller, { prefix, after, limit = 100 }) {
      const { principal } = identityOf(caller);
      const listed = t
        .channels()
        .filter((channel) => principal.access.readable(channel.path) && (prefix === undefined || channel.path.startsWith(prefix)) && (after === undefined || channel.path > after))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const channels = listed.slice(0, limit);
      return { channels, cursor: ref(t.position()), next: listed.length > limit ? channels.at(-1).path : null };
    },
    async createChannel(caller, { path }) {
      const identity = identityOf(caller);
      return writing(() => writeChannel(identity, path));
    },
    async actors(caller, { id: only }) {
      const { principal, actor } = identityOf(caller);
      let seen = null;
      if (!principal.access.readsAll) {
        const ids = new Set([actor.id]);
        const filter = readable({}, principal.access);
        for (let before; ; ) {
          const { messages } = t.messages(filter, { limit: 500, ...(before !== undefined ? { before } : {}) });
          for (const message of messages) {
            ids.add(message.by.actor);
            for (const token of extractMentions(message.text)) if (token.kind === "actor" && !/^[^\s@:]+@[^\s@:]+$/.test(token.actor)) ids.add(token.actor);
            for (const reactors of Object.values(message.reactions)) for (const id of reactors) ids.add(id);
          }
          if (messages.length < 500) break;
          before = messages[0].id;
        }
        seen = (id) => ids.has(id);
      }
      const known = allActors();
      const wanted = only ? new Set(only) : null;
      const chosen = wanted ? known.filter((a) => wanted.has(a.id)) : known;
      return {
        actors: chosen
          .filter((a) => seen === null || seen(a.id))
          .sort((a, b) => a.handle.localeCompare(b.handle))
          .map((found) => {
            const { host: _host, via: _via, ...a } = found;
            const shown = actorView(new Map([[found.id, found]]), found.id);
            return { ...a, ...(shown.via ? { via: shown.via } : {}), ...(found.verified === true ? { verified: true } : {}) };
          }),
        cursor: ref(t.position()),
      };
    },
    async channelMessages(caller, query) {
      const { principal } = identityOf(caller);
      const filter = readable({ channel: { path: query.channel, subtree: false } }, principal.access);
      const limit = query.limit ?? 50;
      const { messages, position } = filter.channels?.length === 0 ? { messages: [], position: t.position() } : t.messages(filter, { ...(query.after !== undefined ? { after: cursorAt(query.after) } : {}), limit });
      const reader = readerFor(principal.access, messages);
      const actors = actorMap(authorsOf(messages));
      const stopped = query.after !== undefined && messages.length === limit ? messages.at(-1).id : position;
      return { messages: messages.map((m) => view(m, actors, reader)), cursor: ref(stopped) };
    },
    async threads(caller, query) {
      const { principal, actor } = identityOf(caller);
      const filter = readable(toMessageFilter(query, { me: { id: actor.id, handle: actor.handle }, access: principal.access }), principal.access);
      const page = { ...(query.after !== undefined ? { after: cursorAt(query.after) } : {}), ...(query.before !== undefined ? { before: olderAt(query.before) } : {}), limit: query.limit ?? 50 };
      const { threads, position, older } = filter.channels?.length === 0 ? { threads: [], position: t.position(), ...(page.after === undefined ? { older: null } : {}) } : t.threads(filter, page);
      const reader = readerFor(principal.access, threads.flatMap((th) => (th.last ? [th.root, th.last] : [th.root])));
      const actors = actorMap(authorsOf(threads.flatMap((th) => (th.last ? [th.root, th.last] : [th.root]))));
      return {
        threads: threads.map((th) => ({ message: view(th.root, actors, reader), replies: th.replies, last: th.last && view(th.last, actors, reader) })),
        cursor: ref(position),
        ...(older !== undefined ? { older: older && olderRef(older) } : {}),
      };
    },
    async message(caller, { id, after, limit }) {
      const identity = identityOf(caller);
      const { principal } = identity;
      const at = messageAt(id);
      const message = t.message(at);
      if (!message || !principal.access.readable(message.channel)) throw notFound(`message not found: #${at}`, "message_not_found");
      const cursor = t.position();
      const messages = t.thread(message.re ?? message.id);
      const [root, ...all] = messages;
      const from = after === undefined ? 0 : messages.findIndex((each) => each.id === messageAt(after));
      if (from === -1) throw new HttpError(400, "invalid_request", `after: ${after} isn't a message of this thread`);
      const rest = all.slice(from);
      const replies = limit === undefined ? rest : after === undefined ? rest.slice(-limit) : rest.slice(0, limit);
      const reader = readerFor(principal.access, messages);
      const actors = actorMap(authorsOf(messages));
      return { message: view(root, actors, reader), replies: replies.map((reply) => view(reply, actors, reader)), cursor: ref(cursor), schedules: schedules.visible(identity, { root: root.id }) };
    },
    async posted(caller, { id }) {
      const identity = identityOf(caller);
      const landed = t.byEventId(id);
      const shown = landed ? landedFor(identity, landed) : null;
      if (!shown) throw notFound(`no post of yours has id ${id}`, "post_not_found");
      return { message: shown };
    },
    async post(caller, parsed) {
      const identity = identityOf(caller);
      return writing(() => ({ message: postNow(caller, identity, parsed) }));
    },
    async edit(caller, { id, text, revision }) {
      withinLimits({ text });
      const identity = identityOf(caller);
      return writing(() => {
        writeEdit(identity, authorizeOwn(identity, messageAt(id), "edit"), { text, revision });
        return { ok: true };
      });
    },
    async delete(caller, { id, revision }) {
      const identity = identityOf(caller);
      return writing(() => {
        writeDelete(identity, authorizeOwn(identity, messageAt(id), "delete"), { revision });
        return { ok: true };
      });
    },
    async react(caller, { id, emoji, remove }) {
      const identity = identityOf(caller);
      return writing(() => {
        writeReaction(identity, authorizeMessage(identity.principal.access, "react", messageAt(id)), { emoji, remove });
        return { ok: true };
      });
    },
    async label(caller, { id, set, unset, if: expected }) {
      const identity = identityOf(caller);
      return writing(() => {
        writeLabels(identity, authorizeMessage(identity.principal.access, "label", messageAt(id)), { set, unset, if: expected });
        return { ok: true };
      });
    },
    async events(caller, query, signal) {
      const identity = identityOf(caller);
      const after = query.after !== undefined ? cursorAt(query.after) : undefined;
      const feed = newFeed(caller, identity, query);
      const { events, cursor } = query.last !== undefined ? lastFeed(feed, query.last) : await pollFeed(feed, after, (query.wait ?? 0) * 1000, signal);
      return { events, cursor: ref(cursor) };
    },

    // files
    async upload(caller, { data, name, type }) {
      const { principal } = identityOf(caller);
      if (!principal.access.anywhere("post") && !principal.access.anywhere("sync")) throw forbidden("this token can't post anywhere, so it can't upload");
      const bytes = data instanceof Uint8Array ? data : new Uint8Array(await new Response(data).arrayBuffer());
      return { attachment: writing(() => storeUpload(bytes, { name, type, uploadedBy: principal.id }, ownSync(caller) ? IMPORT_BYTES_MAX : ATTACHMENT_BYTES_MAX)) };
    },
    async uploadStart() {
      throw new HttpError(501, "no_direct_uploads", `this board's blob store can't take direct uploads, so files are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`);
    },
    async uploadFinish() {
      throw new HttpError(501, "no_direct_uploads", `this board's blob store can't take direct uploads, so files are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`);
    },
    async attachment(caller, { id }) {
      const { principal } = identityOf(caller);
      const { attachment, uploadedBy } = uploadOf(id);
      if (!attachmentReadable(principal, attachment.id, uploadedBy)) throw notFound(`no attachment: ${attachment.id}`, "attachment_not_found");
      return { attachment, data: readUpload(attachment) };
    },

    // grants and schemas
    grants: async (caller) => access.grants(identityOf(caller)),
    createGrant: async (caller, body) => access.createGrant(identityOf(caller), body),
    createGrants: async (caller, body) => access.createGrants(identityOf(caller), body),
    updateGrant: async (caller, input) => access.updateGrant(identityOf(caller), input),
    explain: async (caller, query) => access.explain(identityOf(caller), query),
    revokeGrant: async (caller, input) => access.revokeGrant(identityOf(caller), input),

    schemas: async () => ({ schemas: [...builtIns, ...schemaRows().map(schemaView)] }),
    schema: async (_caller, { id }) => {
      if (!parseSchemaId(id)) throw badRequest(`${id} doesn't name a schema: one is name@version, like sandbox@1`, "invalid_schema_id");
      const builtIn = builtIns.find((schema) => schema.id === id);
      if (builtIn) return { schema: builtIn };
      const row = schemaRows().find((found) => `${found.name}@${found.version}` === id);
      if (!row) throw notFound(`schema not found: ${id}`, "schema_not_found");
      return { schema: schemaView(row) };
    },
    async createSchema(caller, body) {
      const { principal, actor } = identityOf(caller);
      if (!principal.access.at("manage", "*")) throw forbidden("this token can't register schemas: it needs manage at *");
      if (!/^[a-z][a-z0-9._-]{0,79}$/.test(body.name)) throw badRequest("name: a schema name is up to 80 lowercase letters, numbers, and ._-, starting with a letter");
      if (body.version > 99999) throw badRequest("version: a schema version is at most 99,999");
      if (body.description !== undefined && body.description.length > 2000) throw badRequest("description: a schema description is at most 2,000 characters");
      const id = `${body.name}@${body.version}`;
      if (BUILT_IN_SCHEMAS.some((schema) => schema.name === body.name)) throw conflict("reserved_schema", `${body.name} is a built-in schema: register yours under another name`);
      const problem = checkDefinition(body.schema);
      if (problem !== null) throw badRequest(problem, "invalid_schema");
      const description = body.description ?? null;
      return guarded(() => {
        const existing = schemaRows().find((found) => found.name === body.name && found.version === body.version);
        if (existing) {
          const differs = canonical(existing.schema) !== canonical(body.schema) ? "definition" : existing.description !== description ? "description" : null;
          if (differs !== null) throw conflict("schema_immutable", `${id} is registered with another ${differs}, and a version never changes: register a new version`);
          return { schema: schemaView(existing), created: false };
        }
        if (schemaRows().length >= 500) throw badRequest("a board registers at most 500 schema versions", "too_many_schemas");
        exec("insert into board_schemas (name, version, description, schema, by_actor, at) values (?, ?, ?, ?, ?, ?)", body.name, body.version, description, JSON.stringify(body.schema), actor.id, clock());
        return { schema: schemaView(schemaRows().find((found) => found.name === body.name && found.version === body.version)), created: true };
      });
    },

    createSync: async () => {
      throw noManagedSync();
    },
    syncs: async () => {
      throw noManagedSync();
    },
    removeSync: async () => {
      throw noManagedSync();
    },
    ...syncRoutes.methods,
    async schedule(caller, parsed) {
      if (!seam.alarm) throw noScheduler();
      withinLimits(parsed);
      const identity = identityOf(caller);
      const body = { ...parsed, re: parsed.re === undefined ? undefined : messageAt(parsed.re) };
      return writing(() => {
        authorizePost(identity.principal.access, body);
        return schedules.create(identity, body, attachmentsFor(identity.principal, body.attachments));
      });
    },
    async schedules(caller, query) {
      const identity = identityOf(caller);
      let root;
      if (query.re !== undefined) {
        const at = messageAt(query.re);
        root = authorizeMessage(identity.principal.access, "read", at).message.re ?? at;
      }
      return { schedules: schedules.visible(identity, { ...query, ...(root !== undefined ? { root } : {}) }) };
    },
    async cancelSchedule(caller, { id }) {
      const identity = identityOf(caller);
      return writing(() => schedules.cancel(identity, scheduleAt(id)));
    },

    // tasks
    tasks: async (caller, query) => tasks.list(identityOf(caller), query),
    async createTask(caller, body) {
      if (body.re === undefined) withinLimits({ text: body.text ?? "", attachments: body.attachments });
      taskLimits.needs(body.needs ?? []);
      taskLimits.lease(body.lease);
      return writing(() => tasks.createTask(caller, body));
    },
    async createTasks(caller, body) {
      taskLimits.batch(body.tasks);
      for (const [at, task] of body.tasks.entries()) {
        if (task.text.length > TEXT_MAX) throw textTooLong();
        if ((task.attachments?.length ?? 0) > FILES_PER_MESSAGE_MAX) throw badRequest(`tasks.${at}.attachments: a message carries at most 10`);
      }
      return writing(() => tasks.createTasks(caller, body));
    },
    createdTasks: async (caller, query) => tasks.createdTasks(caller, query),
    async claimReadyTask(caller, body, signal = NEVER) {
      taskLimits.lease(body.lease);
      taskLimits.from(body.from);
      const identity = identityOf(caller);
      const deadline = clock() + (body.wait ?? 0) * 1000;
      for (let pause = 100; ; pause = Math.min(pause * 2, 1000)) {
        if (signal.aborted) return { task: null };
        const next = writing(() => tasks.claimNext(identity, body, signal));
        if (next) return { task: viewFor(identity, next.root), claim: next.claim };
        const left = deadline - clock();
        if (left <= 0) return { task: null };
        await untilWrite(Math.min(pause, left), signal);
      }
    },
    async claimTask(caller, { id, lease, token }) {
      taskLimits.lease(lease);
      const identity = identityOf(caller);
      return writing(() => tasks.claim(identity, messageAt(id), lease, token));
    },
    async renewTask(caller, { id, epoch, token, lease }) {
      taskLimits.lease(lease);
      const identity = identityOf(caller);
      return writing(() => tasks.renew(identity, messageAt(id), { epoch, token }, lease));
    },
    async releaseTask(caller, { id, epoch, token }) {
      const identity = identityOf(caller);
      return writing(() => tasks.settle(identity, messageAt(id), { epoch, token }, { type: "task.released" }));
    },
    async completeTask(caller, { id, epoch, token, result }) {
      taskLimits.result(result);
      const identity = identityOf(caller);
      return writing(() => tasks.settle(identity, messageAt(id), { epoch, token }, { type: "task.completed", result: result ?? null }));
    },
    async failTask(caller, { id, epoch, token, reason }) {
      taskLimits.note("reason", reason);
      const identity = identityOf(caller);
      return writing(() => tasks.settle(identity, messageAt(id), { epoch, token }, { type: "task.failed", reason }));
    },
    async blockTask(caller, { id, reason, kind, epoch, token }) {
      taskLimits.note("reason", reason);
      taskLimits.kind(kind);
      const identity = identityOf(caller);
      return writing(() => tasks.block(identity, messageAt(id), { reason, kind, ...(epoch !== undefined && token !== undefined ? { proof: { epoch, token } } : {}) }));
    },
    async unblockTask(caller, { id }) {
      const identity = identityOf(caller);
      return writing(() => tasks.unblock(identity, messageAt(id)));
    },
    async reopenTask(caller, { id }) {
      const identity = identityOf(caller);
      return writing(() => tasks.reopen(identity, messageAt(id)));
    },
    async assignTask(caller, { id, for: actor }) {
      const identity = identityOf(caller);
      return writing(() => tasks.assign(identity, messageAt(id), actor));
    },
    async setTaskNeeds(caller, { id, needs }) {
      taskLimits.needs(needs);
      const identity = identityOf(caller);
      return writing(() => tasks.needs(identity, messageAt(id), needs));
    },
    async cancelTask(caller, { id, reason }) {
      taskLimits.note("reason", reason);
      const identity = identityOf(caller);
      return writing(() => tasks.cancel(identity, messageAt(id), reason));
    },
  };

  const builtIns = BUILT_IN_SCHEMAS.map((schema) => ({ id: `${schema.name}@${schema.version}`, ...schema, builtIn: true, by: null, at: null }));
  const schemaRows = () =>
    exec("select name, version, description, schema, by_actor as by, at from board_schemas order by name, version").map((row) => ({
      name: row.name,
      version: Number(row.version),
      description: row.description ?? null,
      schema: JSON.parse(String(row.schema)),
      by: row.by,
      at: Number(row.at),
    }));
  const schemaView = (row) => ({ id: `${row.name}@${row.version}`, name: row.name, version: row.version, description: row.description, schema: row.schema, builtIn: false, by: row.by, at: new Date(row.at).toISOString() });

  /** Stores a file: its record, and its bytes in rows under the store's value limit. */
  function storeUpload(bytes, { name, type, uploadedBy }, max) {
    if (bytes.byteLength === 0) throw badRequest("the file is empty");
    if (bytes.byteLength > max) throw new HttpError(413, "too_large", `attachments are at most ${max / 1024 / 1024} MB`);
    const named = fileName(name);
    if (named.startsWith(".")) throw badRequest(`attachment names can't start with a dot: ${JSON.stringify(named)}`, "invalid_attachment");
    if (/[\p{Cf}\u2028\u2029]/u.test(named)) throw badRequest(`attachment names can't hold invisible formatting characters: ${JSON.stringify(named)}`, "invalid_attachment");
    const attachment = { id: attachmentId(), name: named, type: mediaType(type), size: bytes.byteLength };
    const chunks = Math.ceil(bytes.byteLength / chunkBytes);
    for (let seq = 0; seq < chunks; seq++) {
      exec("insert into board_file_chunks (id, seq, data) values (?, ?, ?)", attachment.id, seq, bytes.slice(seq * chunkBytes, (seq + 1) * chunkBytes));
    }
    exec("insert into board_files (id, name, type, size, uploaded_by, chunks) values (?, ?, ?, ?, ?, ?)", attachment.id, attachment.name, attachment.type, attachment.size, uploadedBy ?? null, chunks);
    return attachment;
  }
  function readUpload(attachment) {
    const out = new Uint8Array(attachment.size);
    let at = 0;
    for (const row of exec("select data from board_file_chunks where id = ? order by seq", attachment.id)) {
      const part = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
      out.set(part, at);
      at += part.byteLength;
    }
    return out;
  }

  const redacting = Object.fromEntries(
    Object.entries(AGENT_TEXT).map(([name, clear]) => [name, async (caller, input, ...rest) => methods[name](caller, byAgent(identityOf(caller)) ? clear(input) : input, ...rest)]),
  );

  const backend = {
    ...methods,
    ...redacting,
    routes: [],
    keeps: true,
    trust: access.trust,
    bind(given) {
      if (binding) throw new Error("this backend already serves a board: create one per board()");
      binding = given;
    },
    /**
     * Lets a new `board()` take this backend over from the one it serves. A board's URL is made of
     * the gateway's public origin and a `board()` fixes it, so when the origin changes the object
     * serves the same board again at the new one; nothing of the board is rebuilt.
     */
    release() {
      binding = null;
    },
    /** What the object does when its alarm fires: ends the claims whose lease ran out, makes the sends that are due, and sets the alarm again. */
    async alarm() {
      try {
        writing(() => tasks.expireDue());
        await schedules.fireDue();
      } finally {
        rearm();
      }
      await watch.kick();
    },
    /** What a principal may do now, by the board's grants: asked where no request of theirs is at hand. */
    accessNow: (principal) => binding.accessNow(principal),
    /** A person's own automations (src/board/automations.js), and who they are for those calls. */
    automations,
    personIdentity,
    /** Sets the alarm to the earliest timer the board holds: what a freshly built object calls. */
    rearm,
    /** Matches the events that landed since watchers were last run: what a freshly built object calls. */
    resume: () => watch.kick(),
    /** Closes what the backend holds: nothing but the feeds waiting on the log. */
    async close() {
      wake();
    },
  };
  return backend;
}

/** `shot.png`, as the board stores a name: no paths, no control characters. */
function fileName(name) {
  return (name ?? "").split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255) || "file";
}
/** `image/png`, or `application/octet-stream` when the type is not one. */
function mediaType(type) {
  const value = (type ?? "").split(";")[0].trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(value) && value.length <= 255 ? value : "application/octet-stream";
}

