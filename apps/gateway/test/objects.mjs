// What a Durable Object is given, over an in-memory SQLite, for the objects and their parts to run in this process.
import { DatabaseSync } from "node:sqlite";

/** `ctx.storage`: its SQL, and the alarm it was last set to (`alarmAt`). */
export function objectStorage(database = new DatabaseSync(":memory:")) {
  const run = (statement, values) =>
    values.length === 0 && /;\s*\S/.test(statement.trim())
      ? (database.exec(statement), [])
      : database.prepare(statement).all(...values);
  const storage = {
    alarmAt: null,
    sql: {
      exec(statement, ...values) {
        const rows = run(statement, values);
        return { toArray: () => rows, one: () => rows[0] };
      },
    },
    getAlarm: async () => storage.alarmAt,
    setAlarm: async (at) => {
      storage.alarmAt = at;
    },
    deleteAlarm: async () => {
      storage.alarmAt = null;
    },
    transactionSync: (work) => work(),
  };
  return storage;
}

/** `ctx`: what an object's constructor takes. */
export const objectState = (storage = objectStorage()) => ({
  storage,
  blockConcurrencyWhile: (work) => work(),
});
