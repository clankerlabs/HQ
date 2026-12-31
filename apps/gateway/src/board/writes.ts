// What a write on a board may do, and the writes of its messages. Each write takes the answer of its own check
// (`Authorized`, `Place`), so none can be made that nobody allowed. They all run inside the caller's transaction.
import type { Caller, Identity, MessageView } from "@vercel/board";
import type { Access, Permission } from "@vercel/board/access";
import type { Told } from "../push/news.ts";
import type { Log } from "./log.ts";
import { own, ref } from "./model.ts";
import { type People, seenAs } from "./people.ts";
import {
  authored,
  authorize,
  badRequest,
  blindText,
  conflict,
  DERIVED_ID,
  duplicateId,
  forbidden,
  fromRequest,
  HttpError,
  notFound,
  sameAuthor,
  wroteAs,
} from "./support.ts";
import type { Channel, Tables } from "./tables.ts";
import type {
  Actor,
  Attachment,
  EventPayloads,
  Labels,
  Link,
  Message,
  Origin,
} from "./types.ts";
import type { Views } from "./views.ts";

/** What the host is told of the board's writes, to alert people by. */
export interface Listeners {
  readonly posted?: (message: Told) => void;
  readonly labelled?: (
    message: Told & { readonly startedAt: number },
    set: Readonly<Labels>,
  ) => void;
}
/** A message somebody may do one thing to. */
export interface Authorized<P extends Permission> {
  readonly permission: P;
  readonly message: Message;
}
/** Where a post may go: a channel, and for a reply the message it answers. */
export interface Place {
  readonly channel: string;
  readonly target: Message | null;
}
export interface NewPost {
  readonly identity: Identity;
  readonly place: Place;
  readonly text: string;
  readonly labels?: Labels | undefined;
  readonly noSync?: boolean | undefined;
  readonly id?: string | undefined;
  /** The message the writer had read up to: a newer one in the thread refuses the reply. */
  readonly after?: number | undefined;
  readonly attachments?: Attachment[];
  readonly links?: Link[] | undefined;
  readonly schedule?: { readonly id: number; readonly n: number } | undefined;
  /** What a sync brought in: where it is on its platform, the key it came through, whose sync it is, and whom its text names. */
  readonly origin?: Origin | null;
  readonly from?: string | null;
  readonly importedBy?: string | undefined;
  readonly introduces?: readonly Actor[];
  /** Writes what belongs with the message, right after it (what makes it a task). */
  readonly along?: (posted: {
    readonly id: number;
    readonly thread: string;
  }) => void;
}
/** How a change of a message was made: `asAuthor` is false for a platform's, whose own rules say who may. */
interface Change {
  readonly revision?: number | undefined;
  readonly from?: string | null;
  readonly asAuthor?: boolean;
}

export const messageNotFound = (id: number | string): HttpError =>
  notFound(`message not found: #${id}`, "message_not_found");
const messageDeleted = (): HttpError =>
  badRequest("message was deleted", "message_deleted");
const hasLabels = (labels: Labels | undefined): boolean =>
  Object.keys(labels ?? {}).length > 0;

/** The hold an edit of a task's root brings, by anyone but the task's owner: its words are what a worker was asked to do. */
function heldByEdit(
  { id, thread, task }: Message,
  editor: Identity,
): EventPayloads["task.blocked"] | null {
  if (!task || !["waiting", "ready", "claimed"].includes(task.state))
    return null;
  if (
    editor.principal.kind !== "external" &&
    wroteAs(editor, { principal: task.owner, actor: task.by })
  )
    return null;
  return {
    id,
    thread,
    kind: "edited",
    reason: "its text was edited by someone who does not own the task",
    by: editor.author,
  };
}

interface Parts {
  readonly tables: Tables;
  readonly people: People;
  readonly log: Log;
  readonly views: Views;
  readonly listeners: Listeners;
}

export function createWrites({ tables, people, log, views, listeners }: Parts) {
  function messageOf(id: number): Message {
    const message = tables.message(id);
    if (!message) throw messageNotFound(id);
    return message;
  }
  function authorizeMessage<P extends Permission>(
    access: Access,
    permission: P,
    id: number,
  ): Authorized<P> {
    const message = messageOf(id);
    authorize(access, permission, message.channel, () => messageNotFound(id));
    return { permission, message };
  }
  /** Notes the writer in the log, when the board does not know them as they show now. */
  function noteWriter(identity: Identity): void {
    const seen = people.unseen(identity);
    if (seen) log.append("actor.seen", seen);
  }
  /** Introduces the platform users a text names that the board has not met. One it knows keeps its record. */
  function introduce(actors: readonly Actor[]): void {
    for (const actor of actors)
      if (!people.find(actor.id)) log.append("actor.seen", seenAs(actor));
  }

  /** A post that landed, as its author may have it back: one in a channel they cannot read only if they posted it blind. */
  function landedFor(
    { author, actor, principal: { access } }: Identity,
    landed: Message,
  ): MessageView | null {
    if (!sameAuthor(landed.by, author)) return null;
    if (access.readable(landed.channel)) return views.one(access, landed);
    if (!landed.blind) return null;
    const posted =
      tables.messagesAt([landed.id], landed.id).get(landed.id) ?? landed;
    return {
      ...views.one(access, posted),
      text: blindText(posted.text, actor.id),
    };
  }

  /** Whether a change may be made to a message, given the revision it was made against. A deleted one takes none. */
  function checkRevision(
    { id, revision, deleted }: Message,
    expected: number | undefined,
  ): void {
    if (expected === undefined || expected === revision) return;
    throw conflict(
      "revision_conflict",
      deleted
        ? `#${id} was deleted since revision ${expected}`
        : `#${id} was edited since revision ${expected}: it's at ${revision}`,
    );
  }
  function checkAuthor(
    identity: Identity,
    message: Message,
    { asAuthor = true }: Change,
    verb: string,
  ): void {
    if (asAuthor && !authored(message, identity))
      throw forbidden(`only the author can ${verb} a message`);
  }

  return {
    authorizeMessage,
    noteWriter,
    landedFor,
    messageOf,
    /** Your own message, to edit or delete: `post` in its channel; someone else's answers 404 where you cannot read it, 403 where you can. */
    authorizeOwn(
      identity: Identity,
      id: number,
      verb: string,
    ): Authorized<"post"> {
      const { access } = identity.principal;
      const message = messageOf(id);
      const readable = access.readable(message.channel);
      if (!wroteAs(identity, message.by) || (!readable && !message.blind))
        throw readable
          ? forbidden(`only the author can ${verb} a message`)
          : messageNotFound(id);
      authorize(access, "post", message.channel);
      return { permission: "post", message };
    },
    /** Where a post goes, or a refusal: a reply goes where its message is, and labels need their own permission. */
    authorizePost(
      access: Access,
      {
        channel,
        re,
        labels,
      }: {
        readonly channel?: string | undefined;
        readonly re?: number | undefined;
        readonly labels?: Labels | undefined;
      },
    ): Place {
      const target =
        re === undefined ? null : authorizeMessage(access, "read", re).message;
      const place = target?.channel ?? channel;
      if (!place) throw badRequest("a post needs a channel");
      authorize(access, "post", place);
      if (hasLabels(labels)) authorize(access, "label", place);
      return { channel: place, target };
    },
    /** Refuses a request's post an id that is someone else's to post with: the board's own, another client's key, or a sync's import. */
    checkId(caller: Caller, principal: string, id: string | undefined): void {
      if (id === undefined || !fromRequest(caller)) return;
      if (DERIVED_ID.test(id))
        throw badRequest(
          "id: UUIDv8s are the board's own, for the writes it makes itself",
        );
      if (id.startsWith("key:") && !id.startsWith(`key:${principal}:`))
        throw badRequest(
          `id: key:… IDs derive from a client's key, and this token's are key:${principal}:…`,
        );
      if (id.startsWith("sync:"))
        throw badRequest(
          "id: sync:… IDs are what sync imports, under the principal that imports them",
        );
    },

    /** Posts one message. One whose id has landed already is that one again, when it is the same post. */
    post(input: NewPost): MessageView {
      const { identity, place, text, labels = {}, after } = input;
      const { channel, target } = place;
      const { access } = identity.principal;
      const re = target ? (target.re ?? target.id) : null;
      const replyTo = target && target.id !== re ? target.id : null;
      const id = input.id ?? crypto.randomUUID();
      const thread = target?.thread ?? id;
      if (!target && after !== undefined)
        throw badRequest("`after` is for replies", "invalid_after");
      // Whoever cannot read the channel is shown what they sent, never what the board made of it.
      const shownTo = (view: MessageView): MessageView =>
        access.readable(channel) ? view : { ...view, text };

      const landed = input.id === undefined ? null : tables.byEventId(input.id);
      if (landed) {
        const shown =
          landed.channel === channel &&
          landed.re === re &&
          landed.replyTo === replyTo
            ? landedFor(identity, landed)
            : null;
        if (!shown) throw duplicateId();
        return shownTo(shown);
      }
      if (after !== undefined && re !== null) {
        if (tables.message(after)?.thread !== thread)
          throw badRequest(
            `after names no message in #${re}'s thread`,
            "invalid_after",
          );
        const [newer] = tables.messages({ re }, { after, limit: 1 });
        if (newer)
          throw conflict("newer_message", `#${newer.id} came after #${after}`);
      }
      noteWriter(identity);
      introduce(input.introduces ?? []);
      const index = log.append(
        "message.posted",
        {
          channel,
          text,
          re,
          replyTo,
          thread,
          labels,
          noSync: input.noSync ?? false,
          by: identity.author,
          origin: input.origin ?? null,
          from: input.from ?? null,
          ...(input.attachments?.length
            ? { attachments: input.attachments }
            : {}),
          ...(input.links?.length ? { links: input.links } : {}),
          ...(input.schedule ? { schedule: input.schedule } : {}),
          ...(access.readable(channel) ? {} : { blind: true as const }),
          ...(input.importedBy !== undefined
            ? { importedBy: input.importedBy }
            : {}),
        },
        id,
      );
      input.along?.({ id: index, thread });
      if (input.importedBy === undefined)
        listeners.posted?.({
          channel,
          root: ref(re ?? index),
          text,
          labels,
          by: identity.author,
          name: identity.actor.handle,
        });
      return shownTo(views.one(access, messageOf(index)));
    },

    edit(
      identity: Identity,
      { message }: Authorized<"post">,
      change: Change & {
        readonly text: string;
        readonly introduces?: readonly Actor[];
      },
    ): void {
      checkAuthor(identity, message, change, "edit");
      checkRevision(message, change.revision);
      if (message.deleted) throw messageDeleted();
      noteWriter(identity);
      introduce(change.introduces ?? []);
      log.append("message.edited", {
        id: message.id,
        thread: message.thread,
        text: change.text,
        by: identity.author,
        from: change.from ?? null,
      });
      const hold = heldByEdit(message, identity);
      if (hold) log.append("task.blocked", hold);
    },
    /** Deletes a message. One that is a task's root takes the task with it, unless it was over. */
    remove(
      identity: Identity,
      { message }: Authorized<"post">,
      change: Change,
    ): void {
      checkAuthor(identity, message, change, "delete");
      checkRevision(message, change.revision);
      if (message.deleted) return;
      noteWriter(identity);
      const about = {
        id: message.id,
        thread: message.thread,
        by: identity.author,
      };
      if (
        message.task &&
        message.task.state !== "completed" &&
        message.task.state !== "canceled"
      )
        log.append("task.canceled", { ...about, reason: "deleted" });
      log.append("message.deleted", { ...about, from: change.from ?? null });
    },
    react(
      identity: Identity,
      { message }: Authorized<"react">,
      {
        emoji,
        remove,
        from,
      }: {
        readonly emoji: string;
        readonly remove?: boolean | undefined;
        readonly from?: string | null;
      },
    ): void {
      if (message.deleted) throw messageDeleted();
      noteWriter(identity);
      log.append(remove ? "reaction.removed" : "reaction.added", {
        id: message.id,
        thread: message.thread,
        emoji,
        by: identity.author,
        from: from ?? null,
      });
    },
    /** Changes a message's labels, while they are still as `expected` says (null for one that must not be there). */
    label(
      identity: Identity,
      { message }: Authorized<"label">,
      {
        set = {},
        unset = [],
        if: expected = {},
      }: {
        readonly set?: Labels | undefined;
        readonly unset?: readonly string[] | undefined;
        readonly if?: Readonly<Record<string, string | null>> | undefined;
      },
    ): void {
      if (message.deleted) throw messageDeleted();
      for (const [key, wanted] of Object.entries(expected).sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        const now = own(message.labels, key) ?? null;
        if (now !== wanted)
          throw conflict(
            "label_conflict",
            wanted === null
              ? `${key} is set`
              : now === null
                ? `${key} isn't set`
                : `${key} isn't ${wanted}`,
          );
      }
      noteWriter(identity);
      log.append("labels.changed", {
        id: message.id,
        thread: message.thread,
        set,
        unset,
        by: identity.author,
      });
      const { channel, text, labels, by } = message;
      listeners.labelled?.(
        {
          channel,
          root: ref(message.re ?? message.id),
          text,
          labels,
          by,
          name: identity.actor.handle,
          startedAt: Date.parse(message.createdAt),
        },
        set,
      );
    },
    /** Makes a channel before anything is posted to it. One that is there already is left as it is. */
    createChannel(
      identity: Identity,
      path: string,
    ): { channel: Channel; created: boolean } {
      const { access } = identity.principal;
      authorize(access, "read", path);
      authorize(access, "post", path);
      const found = tables.channel(path);
      if (found) return { channel: found, created: false };
      noteWriter(identity);
      log.append("channel.created", { channel: path, by: identity.author });
      return {
        channel: { path, lastIndex: 0, messages: 0, threads: 0 },
        created: true,
      };
    },
  };
}
export type Writes = ReturnType<typeof createWrites>;
