// What sync keeps of a board: which board thread each platform thread is, where a thread is
// synced, and each message's copy on a platform. Folded from the log's events as they land, in the
// same transaction, so a read answers from rows and never from a replay.
import { externalMessageKey, isThreadTarget } from "./external.js";
import { clean } from "./support.js";

const parse = (row) =>
  row === undefined || row === null ? null : JSON.parse(String(row.data));
const own = (object, key) =>
  Object.hasOwn(object, key) ? object[key] : undefined;
const addTarget = (thread, target) => {
  if (!thread.targets.includes(target)) thread.targets.push(target);
};
/** The events that change what sync keeps. */
export const SYNC_EVENTS = new Set([
  "message.posted",
  "thread.synced",
  "message.synced",
  "message.files_synced",
]);

export function createSyncState(seam) {
  const exec = (sql, ...params) => seam.exec(sql, ...params);
  const first = (sql, ...params) => seam.exec(sql, ...params)[0];

  const state = {
    /** A thread's sync: its root, channel, targets, and the platform thread it is on each. */
    syncOf(thread) {
      return parse(
        first(
          "select data from board_sync_threads where thread = ?",
          clean(thread),
        ),
      );
    },
    /** The board thread a platform thread is, or null. */
    threadOf(external) {
      const row = first(
        "select thread from board_external_threads where external = ?",
        clean(external),
      );
      return row ? String(row.thread) : null;
    },
    /** The copies of `ids`, by message and target. */
    copiesOf(ids) {
      const out = new Map();
      for (const id of new Set(ids)) {
        for (const row of exec(
          "select target, data from board_copies where message_id = ?",
          id,
        )) {
          const copies = out.get(id) ?? {};
          copies[String(row.target)] = JSON.parse(String(row.data));
          out.set(id, copies);
        }
      }
      return out;
    },
    /** The board message a platform message in a platform thread is, or null. */
    messageOf(externalThread, platformMessage) {
      const row = first(
        "select message_id from board_external_messages where key = ?",
        clean(externalMessageKey(externalThread, platformMessage)),
      );
      return row ? Number(row.message_id) : null;
    },
    /** Every platform thread some board thread is synced with. */
    externalThreads() {
      return exec("select external from board_external_threads").map((row) =>
        String(row.external),
      );
    },

    /** Applies one event of the log to sync's records. */
    apply(event) {
      const { payload } = event;
      switch (event.type) {
        case "message.posted":
          return posted(event);
        case "thread.synced":
          return attached(payload);
        case "message.files_synced":
          return filesSynced(payload);
        case "message.synced":
          return delivered(payload);
        default:
      }
    },
  };

  const saveThread = (key, thread) =>
    exec(
      "insert into board_sync_threads (thread, data) values (?, ?) on conflict (thread) do update set data = excluded.data",
      clean(key),
      JSON.stringify(thread),
    );
  const saveExternal = (external, thread) =>
    exec(
      "insert into board_external_threads (external, thread) values (?, ?) on conflict (external) do update set thread = excluded.thread",
      clean(external),
      clean(thread),
    );
  const saveCopy = (id, target, copy) =>
    exec(
      "insert into board_copies (message_id, target, data) values (?, ?, ?) on conflict (message_id, target) do update set data = excluded.data",
      id,
      clean(target),
      JSON.stringify(copy),
    );
  const saveMessage = (thread, message, id) =>
    exec(
      "insert into board_external_messages (key, message_id) values (?, ?) on conflict (key) do update set message_id = excluded.message_id",
      clean(externalMessageKey(thread, message)),
      id,
    );

  function posted(event) {
    const { payload } = event;
    if (payload.re === null)
      saveThread(payload.thread, {
        root: event.index,
        channel: payload.channel,
        targets: [],
        external: {},
      });
    const origin = payload.origin;
    if (!origin) return;
    const thread = state.syncOf(payload.thread);
    if (thread && payload.re === null) {
      addTarget(thread, origin.thread);
      (thread.kinds ??= {})[origin.thread] = "thread";
      thread.external[origin.thread] = origin.thread;
      saveThread(payload.thread, thread);
      saveExternal(origin.thread, payload.thread);
    }
    const precise = origin.subthread ?? origin.thread;
    saveCopy(event.index, origin.thread, {
      thread: precise,
      message: origin.message,
      ...(payload.importedBy ? { by: payload.importedBy } : {}),
    });
    saveMessage(precise, origin.message, event.index);
    if (precise !== origin.thread)
      saveMessage(origin.thread, origin.message, event.index);
  }

  function attached(payload) {
    const thread = state.syncOf(payload.thread);
    if (!thread) return;
    const claims =
      (payload.kind ??
        (isThreadTarget(payload.target) ? "thread" : "channel")) === "thread";
    const owner = claims ? state.threadOf(payload.target) : null;
    if (owner !== null && owner !== payload.thread) return;
    addTarget(thread, payload.target);
    if (payload.kind) (thread.kinds ??= {})[payload.target] = payload.kind;
    if (claims) {
      thread.external[payload.target] = payload.target;
      saveExternal(payload.target, payload.thread);
    }
    saveThread(payload.thread, thread);
  }

  function filesSynced(payload) {
    const copy = state.copiesOf([payload.id]).get(payload.id)?.[payload.target];
    if (copy && copy.by === payload.syncedBy)
      saveCopy(payload.id, payload.target, { ...copy, files: payload.files });
  }

  function delivered(payload) {
    const { id, target, external, syncedBy } = payload;
    saveCopy(id, target, {
      ...external,
      ...(syncedBy ? { by: syncedBy } : {}),
    });
    saveMessage(external.thread, external.message, id);
    const thread = state.syncOf(payload.thread);
    const main = thread ? own(thread.external, target) : undefined;
    if (main && main !== external.thread)
      saveMessage(main, external.message, id);
    if (
      thread &&
      thread.root === id &&
      ((thread.kinds && own(thread.kinds, target)) ??
        (isThreadTarget(target) ? "thread" : "channel")) === "channel"
    ) {
      thread.external[target] = external.thread;
      saveThread(payload.thread, thread);
      saveExternal(external.thread, payload.thread);
    }
  }

  return state;
}
