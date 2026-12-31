// What a board's messages are, as plain functions: how an event changes a message, how a
// message is shown to a reader, and what its text mentions. No storage here: the backend
// (writes.ts, tables.ts) loads a message, applies an event with `foldMessage`, and writes it back.
import type {
  ActorView,
  BlockView,
  BoardEventView,
  LinkView,
  MessageView,
  TaskView,
} from "@vercel/board";
import type { Access } from "@vercel/board/access";
import { findBlocks } from "@vercel/board/schemas";
import { transition } from "@clankerlabs/common/core/lifecycle";
import { type TaskEvent, taskLifecycle } from "./task-lifecycle.ts";
import type {
  Actor,
  Author,
  BoardEvent,
  EventType,
  Link,
  Message,
  Task,
} from "./types.ts";

/** A message's or a cursor's id as clients see it: the log index, in decimal. */
export const ref = (index: number): string => String(index);
/** A schedule's id as clients see it, `s12`, so it reads apart from message `12`. */
export const scheduleRef = (index: number): string => `s${index}`;
/** The log index a ref names, or null for a string that names nothing here. */
export const indexOf = (value: unknown): number | null =>
  /^(0|[1-9]\d{0,15})$/.test(String(value)) ? Number(value) : null;

export const TASK_LABEL = "board.task";

/** What `object` itself holds under `key`: never what every object has. */
export const own = <T>(
  object: Readonly<Record<string, T>>,
  key: string,
): T | undefined => (Object.hasOwn(object, key) ? object[key] : undefined);

const iso = (time: number): string => new Date(time).toISOString();

/** `{ actor, principal, profile }`: who wrote something, as views show it. */
export const authorView = ({ actor, principal, profile }: Author): Author => ({
  actor,
  principal,
  profile,
});

// ---- mentions -------------------------------------------------------------------------------

const FENCED_CODE = /```[\s\S]*?```/g;
const INLINE_CODE = /`[^`\n]*`/g;
const NAME = "[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?";
const MENTION = new RegExp(
  `(?<![\\w@.-])@(${NAME}(?:/${NAME})?)(?!:\\S|[a-z0-9_/-]|\\.(?=[a-z0-9]))`,
  "gi",
);
const EXACT = /(?<![\w@.-])@\[([^\]\s]+)\]/g;

/** Text with code blanked out, so a mention inside code never counts. A block's fence is code too. */
function proseOnly(text: string): string {
  let prose = text
    .replace(FENCED_CODE, (m) => " ".repeat(m.length))
    .replace(INLINE_CODE, (m) => " ".repeat(m.length));
  if (text.includes("json#")) {
    for (const { start, end } of findBlocks(text))
      prose = `${prose.slice(0, start)}${" ".repeat(end - start)}${prose.slice(end)}`;
  }
  return prose;
}

/** Whom a text names: an actor by its exact id (`@[id]`), or whoever has a handle (`@name`). */
export type Mention =
  | { readonly kind: "actor"; readonly actor: string }
  | { readonly kind: "handle"; readonly handle: string };

/** Each mention of a text and where it stands, in prose order. */
function mentionsIn(
  text: string,
): { index: number; written: string; mention: Mention }[] {
  const prose = proseOnly(text);
  const exact = [...prose.matchAll(EXACT)].map((m) => ({
    index: m.index,
    written: m[0],
    mention: { kind: "actor" as const, actor: m[1] ?? "" },
  }));
  const handles = [
    ...prose.replace(EXACT, (m) => " ".repeat(m.length)).matchAll(MENTION),
  ].map((m) => ({
    index: m.index,
    written: m[0],
    mention: { kind: "handle" as const, handle: (m[1] ?? "").toLowerCase() },
  }));
  return [...exact, ...handles].sort((a, b) => a.index - b.index);
}

/** The mentions of a text in prose order, once each. */
export function extractMentions(text: string): Mention[] {
  const found = mentionsIn(text).map(({ mention }) => mention);
  return [
    ...new Map(
      found.map((m) => [
        m.kind === "actor" ? `actor:${m.actor}` : `handle:${m.handle}`,
        m,
      ]),
    ).values(),
  ];
}

/** Rewrites each mention in prose with `replace`; one it returns null for stays as written. Code is left alone. */
export function replaceMentions(
  text: string,
  replace: (mention: Mention) => string | null,
): string {
  let out = "";
  let at = 0;
  for (const { index, written, mention } of mentionsIn(text)) {
    out += text.slice(at, index) + (replace(mention) ?? written);
    at = index + written.length;
  }
  return out + text.slice(at);
}

/** A mention as filters match it: an actor id (it has a colon) as written, anything else lowercased. */
export const mentionTerm = (name: string): string =>
  name.includes(":") ? name : name.toLowerCase();
export const mentionTerms = (text: string): string[] => [
  ...new Set(
    extractMentions(text).map((mention) =>
      mentionTerm(mention.kind === "handle" ? mention.handle : mention.actor),
    ),
  ),
];
/** What `--mentions me` matches: the caller's actor id and handle. */
export const meTerms = (me: {
  readonly id: string;
  readonly handle: string;
}): string[] => [me.id, ...(me.handle ? [mentionTerm(me.handle)] : [])];
const MENTION_TERM_MAX = 500;
const indexedMentions = (text: string): string[] =>
  mentionTerms(text).filter((t) => t.length <= MENTION_TERM_MAX);

/** The blocks a text holds, as a view lists them: each fence that names a schema and holds a JSON object. */
function blocksIn(text: string): BlockView[] {
  if (!text.includes("json#")) return [];
  return findBlocks(text).flatMap(({ name, version, data }) =>
    name !== undefined && version !== undefined && data !== undefined
      ? [{ schema: name, version, data }]
      : [],
  );
}

// ---- folding --------------------------------------------------------------------------------

/** The message a post makes: its id is the place of the post in the log. */
function newMessage({
  index,
  payload,
  createdAt,
}: BoardEvent<"message.posted">): Message {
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

/** The lifecycle's event for each event of the log that moves a task (`task.assigned` and `task.created` move none). */
export const TASK_EVENTS: Partial<Record<EventType, TaskEvent>> = {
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
/** What a claim's holder does with it: it counts only while that claim holds the task. */
const BY_HOLDER: ReadonlySet<EventType> = new Set([
  "task.renewed",
  "task.released",
  "task.expired",
  "task.completed",
  "task.failed",
]);

/** What the events of a task carry between them. Which of it an event has follows from its type, and so from the effects of the move it makes. */
interface TaskEventData {
  readonly needs: readonly number[];
  readonly epoch: number;
  readonly until: string;
  readonly token: string;
  readonly by: Author;
  readonly result: string | null;
  readonly reason: string;
  readonly kind: string | null;
}

/**
 * Applies a task's event to it, and says whether it changed anything. The move of its state is the
 * lifecycle's (src/board/task-lifecycle.ts: what a state does with an event, and where it goes); what is
 * here is what the event carries, and that a claim's own writes hold only while its epoch does.
 */
export function foldTask(task: Task, event: BoardEvent): boolean {
  if (event.type === "task.assigned") {
    if (task.for === event.payload.for) return false;
    task.for = event.payload.for;
    return true;
  }
  const name = TASK_EVENTS[event.type];
  if (name === undefined) return false;
  const data = event.payload as unknown as TaskEventData;
  // A claim is made on the next epoch only, and a claim's writes are the holder's.
  if (event.type === "task.claimed" && data.epoch !== task.epoch + 1)
    return false;
  if (
    BY_HOLDER.has(event.type) &&
    !(task.state === "claimed" && task.epoch === data.epoch)
  )
    return false;
  const moved = transition(taskLifecycle, task.state, name, {
    needs: (data.needs ?? task.needs).length,
  });
  if (!moved.ok) return false;
  const effects = new Set(moved.effects);
  if (effects.has("set-needs")) task.needs = [...data.needs];
  if (effects.has("take-claim")) {
    task.epoch = data.epoch;
    task.claim = { actor: data.by.actor, until: data.until, token: data.token };
  }
  if (effects.has("extend-lease") && task.claim) task.claim.until = data.until;
  if (effects.has("drop-claim")) task.claim = null;
  if (effects.has("store-result")) task.result = data.result;
  if (effects.has("store-reason") || effects.has("end"))
    task.reason = data.reason;
  if (effects.has("hold"))
    task.blocked = { kind: data.kind, reason: data.reason };
  if (effects.has("lift-hold") || effects.has("end")) task.blocked = null;
  if (effects.has("clear-reason")) task.reason = null;
  task.state = moved.state;
  return true;
}

/** Changes `message` as `event` says, and says whether it did. A deleted message only hears of its task and of its copies. */
function applyEvent(
  message: Message,
  event: Exclude<BoardEvent, BoardEvent<"message.posted">>,
): boolean {
  switch (event.type) {
    case "message.sync_failed":
      message.undelivered[event.payload.target] = event.payload.error;
      return true;
    case "message.synced":
      if (!Object.hasOwn(message.undelivered, event.payload.target))
        return false;
      delete message.undelivered[event.payload.target];
      return true;
    default:
  }
  if (event.type.startsWith("task.") && event.type !== "task.created") {
    if (!message.task || !foldTask(message.task, event)) return false;
    // A tombstone wears no labels, its task's state included.
    if (!message.deleted) message.labels[TASK_LABEL] = message.task.state;
    return true;
  }
  if (message.deleted) return false;
  switch (event.type) {
    case "message.edited":
      message.text = event.payload.text;
      message.editedAt = iso(event.createdAt);
      if (message.from === null && event.payload.from !== null)
        message.platformText = true;
      else delete message.platformText;
      return true;
    case "message.deleted":
      Object.assign(message, {
        deleted: true,
        text: "",
        reactions: {},
        labels: {},
        attachments: [],
        links: [],
      });
      return true;
    case "message.linked":
      message.links = event.payload.links;
      return true;
    case "reaction.added": {
      const { emoji, by } = event.payload;
      const actors = own(message.reactions, emoji) ?? [];
      if (actors.includes(by.actor)) return false;
      message.reactions[emoji] = [...actors, by.actor];
      return true;
    }
    case "reaction.removed": {
      const { emoji, by } = event.payload;
      const actors = own(message.reactions, emoji);
      if (!actors?.includes(by.actor)) return false;
      const left = actors.filter((actor) => actor !== by.actor);
      if (left.length > 0) message.reactions[emoji] = left;
      else delete message.reactions[emoji];
      return true;
    }
    case "labels.changed":
      Object.assign(message.labels, event.payload.set);
      for (const key of event.payload.unset) delete message.labels[key];
      return true;
    case "task.created": {
      if (message.re !== null || message.task) return false;
      const { needs, by } = event.payload;
      const state = needs.length > 0 ? "waiting" : "ready";
      message.task = {
        state,
        owner: by.principal,
        by: by.actor,
        for: event.payload.for,
        needs: [...needs],
        epoch: 0,
        claim: null,
        blocked: null,
        result: null,
        reason: null,
      };
      message.labels[TASK_LABEL] = state;
      return true;
    }
    default:
      return false;
  }
}

/** The message an event leaves (`before` is null for a post, which makes one), or null when the event changes nothing. */
export function foldMessage(
  before: Message | null,
  event: BoardEvent,
): Message | null {
  if (event.type === "message.posted") return newMessage(event);
  if (!before) return null;
  const message = structuredClone(before);
  if (!applyEvent(message, event)) return null;
  message.version = event.index;
  if (event.type === "message.edited" || event.type === "message.deleted")
    message.revision = event.index;
  return message;
}

/** The message an event concerns, if any. */
export function concernedMessageId(event: BoardEvent): number | null {
  if (event.type === "message.posted") return event.index;
  return "id" in event.payload ? event.payload.id : null;
}

/** The files a message carries: its own, and the ones copied for the messages it links to. */
const carriedFiles = (message: Message): string[] => [
  ...new Set([
    ...message.attachments.map((file) => file.id),
    ...message.links.flatMap(
      (link) =>
        link.snapshot?.files.flatMap((file) =>
          file.attachment ? [file.attachment.id] : [],
        ) ?? [],
    ),
  ]),
];

/** The terms a message is found by: its labels, mentions and files. */
export function termsOf(message: Message): [term: string, value: string][] {
  return [
    ...Object.entries(message.labels),
    ...indexedMentions(message.text).map((term): [string, string] => [
      "@",
      term,
    ]),
    ...carriedFiles(message).map((id): [string, string] => ["^", id]),
  ];
}

// ---- views ----------------------------------------------------------------------------------

/** Who the board has met, by id. */
export type ActorMap = ReadonlyMap<string, Actor>;
/** Who reads, and in which channel each message a link points to is: undefined for one that is not known. */
export interface Reader {
  readonly access: Access;
  channelOf(id: number): string | undefined;
}

/** Who an actor acts through, as the record says. An agent recorded before records said acts through the person its handle names. */
function viaOfRecord({
  id,
  handle,
  via,
}: Pick<Actor, "id" | "handle" | "via">): Actor["via"] {
  if (via) return { ...via };
  const slash = handle.indexOf("/");
  return id.includes("+") && slash > 0
    ? { name: handle.slice(0, slash), environment: null }
    : undefined;
}

/** An actor as a message's `author` shows it. */
export function actorView(actor: Actor): ActorView {
  const via = viaOfRecord(actor);
  return {
    kind: actor.kind,
    handle: actor.handle,
    name: actor.name,
    avatar: actor.avatar,
    ...(via ? { via } : {}),
    ...(actor.platform ? { platform: actor.platform } : {}),
    ...(actor.person ? { person: actor.person } : {}),
    ...(actor.verified === true ? { verified: true as const } : {}),
  };
}

/** A task as every reader sees it: the tasks it waits for as refs, and its claim without the token. */
function taskView({ needs, claim, blocked, ...shown }: Task): TaskView {
  return {
    ...shown,
    needs: needs.map(ref),
    claim: claim && { actor: claim.actor, until: claim.until },
    blocked: blocked && { ...blocked },
  };
}

/** Links as `reader` may see them: a snapshot shows only where the linked message is known to be readable. */
export function readableLinks(
  links: readonly Link[],
  { access, channelOf }: Reader,
): LinkView[] {
  const readable = (id: number): boolean => {
    if (access.readsAll) return true;
    const channel = channelOf(id);
    return channel !== undefined && access.readable(channel);
  };
  return links.map((link) => {
    if (link.message === null) return { ...link, message: null };
    return readable(link.message)
      ? { ...link, message: ref(link.message) }
      : {
          url: link.url,
          message: null,
          snapshot: null,
          unavailable: "not_readable",
        };
  });
}

/** The board messages a list of links points to. */
export const linkedIds = (
  links: readonly { readonly message: number | null }[],
): number[] =>
  links.flatMap(({ message }) => (message === null ? [] : [message]));

/** A message as `reader` sees it. */
export function messageView(
  message: Message,
  actors: ActorMap,
  reader: Reader,
): MessageView {
  const { schedule, task, platformText, ...shown } = message;
  const author = actors.get(message.by.actor);
  return {
    ...shown,
    ...(task ? { task: taskView(task) } : {}),
    by: authorView(message.by),
    id: ref(message.id),
    re: message.re === null ? null : ref(message.re),
    replyTo: message.replyTo === null ? null : ref(message.replyTo),
    ...(schedule
      ? { schedule: { id: scheduleRef(schedule.id), n: schedule.n } }
      : {}),
    links: readableLinks(message.links, reader),
    author: author ? actorView(author) : null,
    blocks:
      message.from === null && !platformText ? blocksIn(message.text) : [],
  };
}

/** The links an event itself carries. */
export const linksOf = (event: BoardEvent): readonly Link[] =>
  "links" in event.payload && event.payload.links ? event.payload.links : [];
/** Who made an event happen, for one that says so. */
export const authorOfEvent = (event: BoardEvent): string | undefined =>
  "by" in event.payload ? event.payload.by.actor : undefined;

/** An event's payload as clients see it: message ids are refs, and a claim's token is left out. */
function payloadView(
  event: BoardEvent,
  reader: Reader,
): Record<string, unknown> {
  const { token: _token, ...shown } = {
    token: undefined,
    ...event.payload,
  } as Record<string, unknown>;
  for (const key of ["id", "re", "replyTo"])
    if (typeof shown[key] === "number") shown[key] = ref(shown[key]);
  if ("needs" in event.payload) shown.needs = event.payload.needs.map(ref);
  if ("by" in event.payload) shown.by = authorView(event.payload.by);
  if (event.type === "message.posted" && event.payload.schedule)
    shown.schedule = {
      id: scheduleRef(event.payload.schedule.id),
      n: event.payload.schedule.n,
    };
  if ("links" in event.payload && event.payload.links)
    shown.links = readableLinks(event.payload.links, reader);
  return shown;
}

/** An event as subscribers receive it, with its message as it is afterwards. */
export function eventView(
  event: BoardEvent,
  after: Message | undefined,
  actors: ActorMap,
  reader: Reader,
): BoardEventView {
  const actor = actors.get(authorOfEvent(event) ?? "");
  // The payload is the one of the event's own type, which the compiler cannot follow through `payloadView`.
  return {
    cursor: ref(event.index),
    type: event.type,
    createdAt: iso(event.createdAt),
    payload: payloadView(event, reader),
    ...(after ? { message: messageView(after, actors, reader) } : {}),
    ...(actor ? { actor: { id: actor.id, ...actorView(actor) } } : {}),
  } as unknown as BoardEventView;
}
