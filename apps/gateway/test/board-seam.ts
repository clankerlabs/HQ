// The second implementation of the board backend's storage seam: `node:sqlite`, for tests. The
// Durable Object's is over `ctx.storage.sql` (src/board/object.ts); both give the backend the
// same four things, so what the tests prove of the backend holds in workerd.
import {
  DatabaseSync,
  type SQLInputValue,
  type StatementSync,
} from "node:sqlite";

/**
 * A seam over one SQLite database: a file (so a test can close it and open it again to prove
 * what survives a restart) or memory. `alarms` records what the backend asked to be woken for.
 */
export function nodeSeam(file = ":memory:") {
  const db = new DatabaseSync(file);
  db.exec("pragma journal_mode = wal");
  const statements = new Map<string, StatementSync>();
  let depth = 0;
  const seam = {
    db,
    alarms: [] as (number | null)[],
    exec(sql: string, ...params: SQLInputValue[]) {
      let statement = statements.get(sql);
      if (!statement) statements.set(sql, (statement = db.prepare(sql)));
      return statement.all(...params);
    },
    transaction<T>(work: () => T): T {
      if (depth > 0) return work();
      db.exec("begin immediate");
      depth++;
      try {
        const result = work();
        db.exec("commit");
        return result;
      } catch (error) {
        db.exec("rollback");
        throw error;
      } finally {
        depth--;
      }
    },
    alarm: {
      set(at: number | null) {
        seam.alarms.push(at);
      },
    },
    close() {
      db.close();
    },
  };
  return seam;
}
