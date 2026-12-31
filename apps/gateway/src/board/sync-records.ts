// What sync keeps of a board: which board thread each platform thread is, where a thread is
// synced, and each message's copy on a platform. Folded from the log's events as they land, in the
// same transaction, so a read answers from rows and never from a replay.
import { externalMessageKey, isThreadTarget } from "./external.ts";
import { own } from "./model.ts";
import type { Store } from "./store.ts";
import { clean } from "./support.ts";
import type {
  BoardEvent,
  EventPayloads,
  ExternalCopy,
  TargetKind,
} from "./types.ts";

/** Where a thread is synced: its targets, what each of them is, and the platform thread it is on each. */
export interface SyncedThread {
  readonly root: number;
  readonly channel: string;
  readonly targets: string[];
  readonly kinds?: Record<string, TargetKind>;
  readonly external: Record<string, string>;
}

const kindOf = (target: string): TargetKind =>
  isThreadTarget(target) ? "thread" : "channel";
const withTarget = (
  thread: SyncedThread,
  target: string,
  kind?: TargetKind,
): SyncedThread => ({
  ...thread,
  targets: [...new Set([...thread.targets, target])],
  ...(kind ? { kinds: { ...thread.kinds, [target]: kind } } : {}),
});
const onPlatform = (
  thread: SyncedThread,
  target: string,
  external: string,
): SyncedThread => ({
  ...thread,
  external: { ...thread.external, [target]: external },
});

export function createSyncRecords(store: Store) {
  const threadOf = (key: string): SyncedThread | null =>
    store.document<SyncedThread>(
      "select data from board_sync_threads where thread = ?",
      clean(key),
    );
  /** The board thread a platform thread is, or null. */
  const ownerOf = (external: string): string | null =>
    store.first<{ thread: string }>(
      "select thread from board_external_threads where external = ?",
      clean(external),
    )?.thread ?? null;
  /** The copies of `ids`, by message and target. */
  function copiesOf(
    ids: readonly number[],
  ): Map<number, Record<string, ExternalCopy>> {
    const copies = (id: number) =>
      store
        .rows<{
          target: string;
          data: string;
        }>("select target, data from board_copies where message_id = ?", id)
        .map(({ target, data }) => [target, JSON.parse(data) as ExternalCopy]);
    return new Map(
      [...new Set(ids)].map((id) => [
        id,
        Object.fromEntries(copies(id)) as Record<string, ExternalCopy>,
      ]),
    );
  }

  const saveThread = (key: string, thread: SyncedThread): void => {
    store.rows(
      "insert into board_sync_threads (thread, data) values (?, ?) on conflict (thread) do update set data = excluded.data",
      clean(key),
      JSON.stringify(thread),
    );
  };
  const saveOwner = (external: string, thread: string): void => {
    store.rows(
      "insert into board_external_threads (external, thread) values (?, ?) on conflict (external) do update set thread = excluded.thread",
      clean(external),
      clean(thread),
    );
  };
  const saveCopy = (id: number, target: string, copy: ExternalCopy): void => {
    store.rows(
      "insert into board_copies (message_id, target, data) values (?, ?, ?) on conflict (message_id, target) do update set data = excluded.data",
      id,
      clean(target),
      JSON.stringify(copy),
    );
  };
  const saveMessage = (thread: string, message: string, id: number): void => {
    store.rows(
      "insert into board_external_messages (key, message_id) values (?, ?) on conflict (key) do update set message_id = excluded.message_id",
      clean(externalMessageKey(thread, message)),
      id,
    );
  };

  function posted({
    index,
    payload: { re, channel, thread, origin, importedBy },
  }: BoardEvent<"message.posted">): void {
    const root: SyncedThread = {
      root: index,
      channel,
      targets: [],
      external: {},
    };
    if (re === null)
      saveThread(
        thread,
        origin
          ? onPlatform(
              withTarget(root, origin.thread, "thread"),
              origin.thread,
              origin.thread,
            )
          : root,
      );
    if (!origin) return;
    if (re === null) saveOwner(origin.thread, thread);
    const precise = origin.subthread ?? origin.thread;
    saveCopy(index, origin.thread, {
      thread: precise,
      message: origin.message,
      ...(importedBy ? { by: importedBy } : {}),
    });
    saveMessage(precise, origin.message, index);
    if (precise !== origin.thread)
      saveMessage(origin.thread, origin.message, index);
  }

  function attached({
    thread: key,
    target,
    kind,
  }: EventPayloads["thread.synced"]): void {
    const thread = threadOf(key);
    if (!thread) return;
    const isThread = (kind ?? kindOf(target)) === "thread";
    const owner = isThread ? ownerOf(target) : null;
    if (owner !== null && owner !== key) return;
    const synced = withTarget(thread, target, kind);
    saveThread(key, isThread ? onPlatform(synced, target, target) : synced);
    if (isThread) saveOwner(target, key);
  }

  function filesSynced({
    id,
    target,
    files,
    syncedBy,
  }: EventPayloads["message.files_synced"]): void {
    const copy = copiesOf([id]).get(id)?.[target];
    if (copy && copy.by === syncedBy) saveCopy(id, target, { ...copy, files });
  }

  function delivered({
    id,
    thread: key,
    target,
    external,
    syncedBy,
  }: EventPayloads["message.synced"]): void {
    saveCopy(id, target, {
      ...external,
      ...(syncedBy ? { by: syncedBy } : {}),
    });
    saveMessage(external.thread, external.message, id);
    const thread = threadOf(key);
    if (!thread) return;
    const main = own(thread.external, target);
    if (main && main !== external.thread)
      saveMessage(main, external.message, id);
    // A thread sent to a channel becomes the platform thread its root landed as.
    if (
      thread.root !== id ||
      (own(thread.kinds ?? {}, target) ?? kindOf(target)) !== "channel"
    )
      return;
    saveThread(key, onPlatform(thread, target, external.thread));
    saveOwner(external.thread, key);
  }

  return {
    threadOf,
    ownerOf,
    copiesOf,
    /** The board message a platform message in a platform thread is, or null. */
    messageOf: (thread: string, message: string): number | null =>
      store.first<{ id: number }>(
        "select message_id as id from board_external_messages where key = ?",
        clean(externalMessageKey(thread, message)),
      )?.id ?? null,

    /** Applies one event of the log, if it is one sync keeps something of. */
    apply(event: BoardEvent): void {
      if (event.type === "message.posted") posted(event);
      else if (event.type === "thread.synced") attached(event.payload);
      else if (event.type === "message.files_synced")
        filesSynced(event.payload);
      else if (event.type === "message.synced") delivered(event.payload);
    },
  };
}
export type SyncRecords = ReturnType<typeof createSyncRecords>;
