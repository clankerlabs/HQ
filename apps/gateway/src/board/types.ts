// What a board keeps, as types: its messages, its tasks, the events of its log, and the filters its reads take. What a
// reader is shown (`MessageView`, `TaskView`, `BoardEventView`) is the protocol's and comes from its package.
import type {
  BoardBinding,
  Identity,
  LinkView,
  MessageView,
  Protocol,
  SyncCopiesView,
  TaskView,
} from "@vercel/board";

export type Input<Method extends keyof Protocol> = Protocol[Method]["input"];
export type Output<Method extends keyof Protocol> = Protocol[Method]["output"];

export type Actor = Identity["actor"];
export type Author = Identity["author"];
export type StoredGrant = NonNullable<
  Parameters<BoardBinding["accessNow"]>[1]
>[number];
export type GrantPrincipal = StoredGrant["principals"][number];
export type Labels = Record<string, string>;
export type Attachment = MessageView["attachments"][number];
/** Where a message came from on a platform. */
export type Origin = NonNullable<
  Extract<Input<"syncImport">, { op: "post" }>["origin"]
>;
/** A message's copy on a platform. `by` is the principal whose sync recorded it: none for the board's own. */
export type ExternalCopy = SyncCopiesView["copies"][string][string];

/** A link in a message: `message` is the board message it names, by its index in the log. */
export type Link = Omit<LinkView, "message"> & { message: number | null };
/** Who holds a task, until when; `token` is the hash of the claim's secret. */
interface Claim {
  actor: string;
  until: string;
  token: string;
}
export type Task = Omit<TaskView, "needs" | "claim"> & {
  needs: number[];
  claim: Claim | null;
};
export type TaskState = Task["state"];
/** A claim as the one who made it proves it. */
export interface ClaimProof {
  readonly epoch: number;
  readonly token: string;
}

export type Message = Omit<
  MessageView,
  "id" | "re" | "replyTo" | "links" | "schedule" | "task" | "author" | "blocks"
> & {
  id: number;
  re: number | null;
  replyTo: number | null;
  links: Link[];
  schedule?: { id: number; n: number };
  task?: Task;
  /** Its last edit is one a platform brought in, though it was written on the board. */
  platformText?: true;
};

/** Which message of which thread an event is about. */
interface About {
  readonly id: number;
  readonly thread: string;
}
interface Signed {
  readonly by: Author;
}
interface Sent extends About, Signed {
  /** The sync key it came through, or null for one made on the board. */
  readonly from: string | null;
}
interface OfClaim extends About {
  readonly epoch: number;
}
export type TargetKind = "thread" | "channel";

/** What each event of the log carries. */
export interface EventPayloads {
  "actor.seen": Omit<Actor, "id"> & { readonly actor: string };
  "channel.created": Signed & { readonly channel: string };
  "message.posted": Signed & {
    readonly channel: string;
    readonly text: string;
    readonly re: number | null;
    readonly replyTo: number | null;
    readonly thread: string;
    readonly labels: Labels;
    readonly noSync: boolean;
    readonly origin: Origin | null;
    readonly from: string | null;
    readonly attachments?: Attachment[];
    readonly links?: Link[];
    readonly schedule?: { readonly id: number; readonly n: number };
    readonly blind?: true;
    /** The principal whose sync brought it in. */
    readonly importedBy?: string;
  };
  "message.edited": Sent & { readonly text: string };
  "message.deleted": Sent;
  "message.linked": Sent & { readonly links: Link[] };
  "reaction.added": Sent & { readonly emoji: string };
  "reaction.removed": Sent & { readonly emoji: string };
  "labels.changed": About &
    Signed & { readonly set: Labels; readonly unset: readonly string[] };
  "thread.synced": Signed & {
    readonly thread: string;
    readonly target: string;
    readonly kind?: TargetKind;
    readonly cause: unknown;
  };
  "message.synced": About & {
    readonly target: string;
    readonly external: ExternalCopy;
    readonly syncedBy?: string;
  };
  "message.files_synced": About & {
    readonly target: string;
    readonly files: string[] | null;
    readonly syncedBy?: string;
  };
  "message.sync_failed": About & {
    readonly target: string;
    readonly error: string;
  };
  "task.created": About &
    Signed & { readonly needs: readonly number[]; readonly for: string | null };
  "task.assigned": About & Signed & { readonly for: string | null };
  "task.needs_changed": About & Signed & { readonly needs: readonly number[] };
  "task.ready": About;
  "task.claimed": OfClaim &
    Signed & { readonly until: string; readonly token: string };
  "task.renewed": OfClaim & Signed & { readonly until: string };
  "task.released": OfClaim & Signed;
  "task.expired": OfClaim;
  "task.completed": OfClaim & Signed & { readonly result: string | null };
  "task.failed": OfClaim & Signed & { readonly reason: string };
  "task.blocked": About &
    Signed & { readonly kind: string | null; readonly reason: string };
  "task.unblocked": About & Signed;
  "task.canceled": About & Signed & { readonly reason: string };
  "task.reopened": About & Signed;
}
export type EventType = keyof EventPayloads;
/** An event that is not in the log yet. */
export type NewEvent<T extends EventType = EventType> = {
  [K in T]: { readonly type: K; readonly payload: EventPayloads[K] };
}[T];
/** An event of the log: `index` is its place there. */
export type BoardEvent<T extends EventType = EventType> = {
  [K in T]: {
    readonly index: number;
    readonly id: string;
    readonly type: K;
    readonly payload: EventPayloads[K];
    readonly createdAt: number;
  };
}[T];

/** One channel, or with `subtree` everything under it too. */
export interface ChannelScope {
  readonly path: string;
  readonly subtree: boolean;
}
/** The filters of a read as the tables take them: handles and mentions resolved to who and what they cover. */
export interface MessageFilter {
  readonly channel?: ChannelScope;
  readonly channels?: readonly string[];
  readonly re?: number;
  readonly by?: {
    readonly actors: readonly string[];
    readonly principals: readonly string[];
  };
  readonly mentions?: MentionFilter;
  readonly from?: string;
  readonly text?: string;
  /** Every one of them is in the text, in any order. */
  readonly words?: readonly string[];
  readonly labels?: readonly LabelFilter[];
}
export interface MentionFilter {
  readonly terms: readonly string[];
  readonly prefixes: readonly string[];
}
/** A label by its key, with one of `values`, or null for any. */
interface LabelFilter {
  readonly key: string;
  readonly values: readonly string[] | null;
}
/** A thread at a glance: its root, how many replies it has, and the latest one. */
export interface ThreadSummary {
  readonly root: Message;
  readonly replies: number;
  readonly last: Message | null;
}
