// What a board's messages are, as plain functions: how an event changes a message, how a
// message is shown to a reader, and what its text mentions. No storage here: the backend
// (backend.js) loads a message, applies an event with `foldMessage`, and writes it back.
import { findBlocks } from "@vercel/board/schemas";
import { step } from "../../lib/machine-kit.mjs";
import { task as taskMachine } from "./task.machine.js";

/** A message's or a cursor's id as clients see it: the log index, in decimal. */
export const ref = (index) => String(index);
/** A schedule's id as clients see it, `s12`, so it reads apart from message `12`. */
export const scheduleRef = (index) => `s${index}`;
/** The log index a ref names, or null for a string that names nothing here. */
export const indexOf = (value) => (/^(0|[1-9]\d{0,15})$/.test(String(value)) ? Number(value) : null);

export const TASK_LABEL = "board.task";

const iso = (time) => (typeof time === "string" ? time : new Date(time).toISOString());

/** `{ actor, principal, profile }`: who wrote something, as views show it. */
export const authorView = ({ actor, principal, profile }) => ({ actor, principal, profile });

// ---- mentions -------------------------------------------------------------------------------

const FENCED_CODE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]*`/g;
const NAME = "[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?";
const MENTION = new RegExp(`(?<![\\w@.-])@(${NAME}(?:/${NAME})?)(?!:\\S|[a-z0-9_/-]|\\.(?=[a-z0-9]))`, "gi");
const EXACT = /(?<![\w@.-])@\[([^\]\s]+)\]/g;

/** Text with code blanked out, so a mention inside code never counts. A block's fence is code too. */
function proseOnly(text) {
  let prose = text.replace(FENCED_CODE, (m) => " ".repeat(m.length)).replace(INLINE_CODE, (m) => " ".repeat(m.length));
  if (text.includes("json#")) {
    for (const { start, end } of findBlocks(text)) prose = `${prose.slice(0, start)}${" ".repeat(end - start)}${prose.slice(end)}`;
  }
  return prose;
}

/** The mentions of a text in prose order, once each: `{ kind: "actor", actor }` or `{ kind: "handle", handle }`. */
export function extractMentions(text) {
  const prose = proseOnly(text);
  const found = [];
  for (const match of prose.matchAll(EXACT)) found.push({ index: match.index, token: { kind: "actor", actor: match[1] }, key: `actor:${match[1]}` });
  for (const match of prose.replace(EXACT, (m) => " ".repeat(m.length)).matchAll(MENTION)) {
    const handle = match[1].toLowerCase();
    found.push({ index: match.index, token: { kind: "handle", handle }, key: `handle:${handle}` });
  }
  const seen = new Set();
  return found
    .sort((a, b) => a.index - b.index)
    .filter(({ key }) => !seen.has(key) && seen.add(key))
    .map(({ token }) => token);
}

/**
 * Rewrites each mention in prose with `replace(token, written)`; one it returns null for stays as
 * written. Code is left alone, as in `extractMentions`.
 */
export function replaceMentions(text, replace) {
  const prose = proseOnly(text);
  const found = [];
  for (const match of prose.matchAll(EXACT)) found.push({ index: match.index, length: match[0].length, token: { kind: "actor", actor: match[1] } });
  for (const match of prose.replace(EXACT, (m) => " ".repeat(m.length)).matchAll(MENTION)) found.push({ index: match.index, length: match[0].length, token: { kind: "handle", handle: match[1].toLowerCase() } });
  let out = "";
  let at = 0;
  for (const { index, length, token } of found.sort((a, b) => a.index - b.index)) {
    const written = text.slice(index, index + length);
    out += text.slice(at, index) + (replace(token, written) ?? written);
    at = index + length;
  }
  return out + text.slice(at);
}

/** A mention as filters match it: an actor id (it has a colon) as written, anything else lowercased. */
export const mentionTerm = (name) => (name.includes(":") ? name : name.toLowerCase());
export const mentionTerms = (text) => [...new Set(extractMentions(text).map((t) => mentionTerm(t.kind === "handle" ? t.handle : t.actor)))];
/** What `--mentions me` matches: the caller's actor id and handle. */
export const meTerms = (me) => [me.id, ...(me.handle ? [mentionTerm(me.handle)] : [])];
const MENTION_TERM_MAX = 500;
const indexedMentions = (text) => mentionTerms(text).filter((t) => t.length <= MENTION_TERM_MAX);

/** The blocks a text holds, as a view lists them: each fence that names a schema and holds a JSON object. */
function blocksIn(text) {
  if (!text.includes("json#")) return [];
  return findBlocks(text).flatMap(({ name, version, data }) => (name !== undefined && version !== undefined && data !== undefined ? [{ schema: name, version, data }] : []));
}

// ---- folding --------------------------------------------------------------------------------

/**
 * A new message from a `message.posted` event at log index `index`.
 */
function newMessage(index, payload, createdAt) {
  return {
    id: index,
    channel: payload.channel,
    text: payload.text,
    re: payload.re,
    replyTo: payload.replyTo,
    thread: payload.thread,
    labels: { ...payload.labels },
    reactions: {},
    by: payload.by,
    noSync: payload.noSync,
    origin: payload.origin,
    from: payload.from,
    createdAt: iso(createdAt),
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: payload.attachments ?? [],
    links: payload.links ?? [],
    ...(payload.schedule ? { schedule: { ...payload.schedule } } : {}),
    ...(payload.blind ? { blind: true } : {}),
    version: index,
    revision: index,
  };
}

/** A message wearing its task's state as `board.task`. A tombstone wears no labels. */
function labeled(message) {
  if (!message.deleted) message.labels[TASK_LABEL] = message.task.state;
  return message;
}

/** Whether a claim's write is by the claim that holds the task: the same epoch, while it's claimed. */
const holds = (task, epoch) => task.state === "claimed" && task.epoch === epoch;

/** The machine's event for each event of the log that moves a task (`task.assigned` and `task.created` move none). */
export const TASK_EVENTS = {
  "task.needs_changed": "needs_changed",
  "task.ready": "ready",
  "task.claimed": "claim",
  "task.renewed": "renew",
  "task.released": "release",
  "task.expired": "expire",
  "task.completed": "complete",
  "task.failed": "fail",
  "task.blocked": "block",
  "task.unblocked": "unblock",
  "task.canceled": "cancel",
  "task.reopened": "reopen",
};

/**
 * Applies a task's event to it, and says whether it changed anything. The move of its state is the
 * machine's (src/board/task.machine.js: what a state does with an event, and where it goes); what is
 * here is what the event carries, and that a claim's own writes hold only while its epoch does.
 */
export function foldTask(task, event) {
  const p = event.payload;
  const name = TASK_EVENTS[event.type];
  if (event.type === "task.assigned") {
    if (task.for === p.for) return false;
    task.for = p.for;
    return true;
  }
  if (name === undefined) return false;
  // A claim is made on the next epoch only, and a claim's writes are the holder's.
  if (name === "claim" && p.epoch !== task.epoch + 1) return false;
  if (["renew", "release", "expire", "complete", "fail"].includes(name) && !holds(task, p.epoch)) return false;
  const moved = step(taskMachine, task.state, name, { needs: (p.needs ?? task.needs).length });
  if (!moved.ok) return false;
  const effects = new Set(moved.effects);
  if (effects.has("set-needs")) task.needs = [...p.needs];
  if (effects.has("take-claim")) {
    task.epoch = p.epoch;
    task.claim = { actor: p.by.actor, until: p.until, token: p.token };
  }
  if (effects.has("extend-lease")) task.claim.until = p.until;
  if (effects.has("drop-claim")) task.claim = null;
  if (effects.has("store-result")) task.result = p.result;
  if (effects.has("store-reason") || effects.has("end")) task.reason = p.reason;
  if (effects.has("hold")) task.blocked = { kind: p.kind, reason: p.reason };
  if (effects.has("lift-hold") || effects.has("end")) task.blocked = null;
  if (effects.has("clear-reason")) task.reason = null;
  task.state = moved.state;
  return true;
}

/**
 * Applies an event to the message it concerns (null for one that is being created) and returns
 * the changed message, or null when it changes nothing. `message` is mutated: pass a copy.
 */
export function foldMessage(message, event, index) {
  const p = event.payload;
  if (event.type === "message.posted") return newMessage(index, p, event.createdAt);
  if (!message) return null;
  switch (event.type) {
    case "message.edited":
      if (message.deleted) return null;
      message.text = p.text;
      message.editedAt = iso(event.createdAt);
      if (message.from === null && p.from !== null) message.platformText = true;
      else delete message.platformText;
      break;
    case "message.deleted":
      if (message.deleted) return null;
      message.deleted = true;
      message.text = "";
      message.reactions = {};
      message.labels = {};
      message.attachments = [];
      message.links = [];
      break;
    case "reaction.added": {
      if (message.deleted) return null;
      const actors = Object.hasOwn(message.reactions, p.emoji) ? message.reactions[p.emoji] : undefined;
      if (actors?.includes(p.by.actor)) return null;
      if (actors) actors.push(p.by.actor);
      else message.reactions[p.emoji] = [p.by.actor];
      break;
    }
    case "reaction.removed": {
      if (message.deleted) return null;
      const had = Object.hasOwn(message.reactions, p.emoji) ? message.reactions[p.emoji] : undefined;
      if (!had?.includes(p.by.actor)) return null;
      const left = had.filter((a) => a !== p.by.actor);
      if (left.length > 0) message.reactions[p.emoji] = left;
      else delete message.reactions[p.emoji];
      break;
    }
    case "labels.changed":
      if (message.deleted) return null;
      for (const [key, value] of Object.entries(p.set)) message.labels[key] = value;
      for (const key of p.unset) delete message.labels[key];
      break;
    case "message.linked":
      if (message.deleted) return null;
      message.links = p.links;
      break;
    case "message.sync_failed":
      message.undelivered[p.target] = p.error;
      break;
    case "message.synced":
      if (!Object.hasOwn(message.undelivered, p.target)) return null;
      delete message.undelivered[p.target];
      break;
    case "task.created": {
      if (message.deleted || message.re !== null || message.task) return null;
      message.task = {
        state: p.needs.length > 0 ? "waiting" : "ready",
        owner: p.by.principal,
        by: p.by.actor,
        for: p.for,
        needs: [...p.needs],
        epoch: 0,
        claim: null,
        blocked: null,
        result: null,
        reason: null,
      };
      labeled(message);
      break;
    }
    default:
      if (event.type.startsWith("task.")) {
        if (!message.task || !foldTask(message.task, event)) return null;
        labeled(message);
        break;
      }
      return null;
  }
  message.version = index;
  if (event.type === "message.edited" || event.type === "message.deleted") message.revision = index;
  return message;
}

/** The message an event concerns, if any. */
export function concernedMessageId(event, index) {
  if (event.type === "message.posted") return index;
  return event.payload && "id" in event.payload && typeof event.payload.id === "number" ? event.payload.id : null;
}

/** The files a message carries: its own, and the ones copied for the messages it links to. */
export const carriedFiles = (message) => [
  ...new Set([...message.attachments.map((f) => f.id), ...message.links.flatMap((l) => l.snapshot?.files.flatMap((f) => (f.attachment ? [f.attachment.id] : [])) ?? [])]),
];

/** The terms a message is found by: its labels, mentions and files. */
export function termsOf(message) {
  return [
    ...Object.entries(message.labels).map(([key, value]) => [key, value]),
    ...indexedMentions(message.text).map((t) => ["@", t]),
    ...carriedFiles(message).map((id) => ["^", id]),
  ];
}

// ---- views ----------------------------------------------------------------------------------

/** Who an actor acts through, as the record says. An agent recorded before records said acts through the person its handle names. */
export function viaOfRecord(actor) {
  if (actor.via) return { ...actor.via };
  const slash = actor.handle.indexOf("/");
  return actor.id.includes("+") && slash > 0 ? { name: actor.handle.slice(0, slash), environment: null } : undefined;
}

/** An actor as a message's `author` shows it, or null for one the board has not met. */
export function actorView(actors, id) {
  const found = actors.get(id);
  if (!found) return null;
  const via = viaOfRecord(found);
  return {
    kind: found.kind,
    handle: found.handle,
    name: found.name,
    avatar: found.avatar,
    ...(via ? { via } : {}),
    ...(found.platform ? { platform: found.platform } : {}),
    ...(found.person ? { person: found.person } : {}),
    ...(found.verified === true ? { verified: true } : {}),
  };
}

/** A task as every reader sees it: the tasks it waits for as refs, and its claim without the token. */
function taskView(task) {
  const { needs, claim, ...shown } = task;
  return { ...shown, needs: needs.map(ref), claim: claim && { actor: claim.actor, until: claim.until }, blocked: task.blocked && { ...task.blocked } };
}

/** Links as `reader` may see them: a snapshot shows only where the linked message is known to be readable. */
export function readableLinks(links, reader) {
  return links.map((link) => {
    if (link.message === null) return { ...link, message: null };
    const channel = reader.access.readsAll ? undefined : reader.channelOf(link.message);
    return reader.access.readsAll || (channel !== undefined && reader.access.readable(channel))
      ? { ...link, message: ref(link.message) }
      : { url: link.url, message: null, snapshot: null, unavailable: "not_readable" };
  });
}

/** A message as `reader` sees it. `actors` is a Map of the board's actor records. */
export function messageView(message, actors, reader) {
  const { blind, version, revision, schedule, task, platformText, mentions: _mentions, ...shown } = message;
  return {
    ...shown,
    ...(task ? { task: taskView(task) } : {}),
    by: authorView(message.by),
    ...(blind ? { blind } : {}),
    id: ref(message.id),
    re: message.re === null ? null : ref(message.re),
    replyTo: message.replyTo === null ? null : ref(message.replyTo),
    version: version ?? message.id,
    revision: revision ?? message.id,
    ...(schedule ? { schedule: { id: scheduleRef(schedule.id), n: schedule.n } } : {}),
    links: readableLinks(message.links, reader),
    labels: { ...message.labels },
    reactions: Object.fromEntries(Object.entries(message.reactions).map(([emoji, ids]) => [emoji, [...ids]])),
    author: actorView(actors, message.by.actor),
    blocks: message.from === null && !platformText ? blocksIn(message.text) : [],
  };
}

/** An event's payload as clients see it: message ids are refs, and a claim's token is left out. */
function payloadView(payload, links) {
  const { token: _token, mentions: _mentions, along: _along, ...shown } = payload;
  for (const key of ["id", "re", "replyTo"]) if (typeof shown[key] === "number") shown[key] = ref(shown[key]);
  if (Array.isArray(shown.needs)) shown.needs = shown.needs.map(ref);
  if (typeof shown.by === "object" && shown.by !== null) shown.by = authorView(shown.by);
  if (shown.schedule) shown.schedule = { id: scheduleRef(shown.schedule.id), n: shown.schedule.n };
  if (links) shown.links = links;
  return shown;
}

/** An event as subscribers receive it, with its message as it is afterwards. */
export function eventView(event, index, after, actors, reader) {
  const by = event.payload.by?.actor;
  const actor = by ? actors.get(by) : undefined;
  const { links } = event.payload;
  return {
    cursor: ref(index),
    type: event.type,
    createdAt: iso(event.createdAt),
    payload: payloadView(event.payload, links ? readableLinks(links, reader) : undefined),
    ...(after ? { message: messageView(after, actors, reader) } : {}),
    ...(actor ? { actor: { id: actor.id, ...actorView(actors, actor.id) } } : {}),
  };
}

/** The log index of each board message a list of links points to. */
export const linkedIds = (links) => links.flatMap((link) => (link.message === null ? [] : [link.message]));
