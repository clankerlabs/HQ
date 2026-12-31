// The SQLite inside a Durable Object: its rows with a type, and its schema as numbered migrations.

export type Row = Record<string, SqlStorageValue>;

/** The rows a statement answers. A statement that writes runs here and now, whoever reads what it returns. */
export const rows = <T extends Row>(
  sql: SqlStorage,
  statement: string,
  ...values: SqlStorageValue[]
): T[] => sql.exec<T>(statement, ...values).toArray();

/** The one row of a statement that always has one (a count, an insert that returns). */
export function row<T extends Row>(
  sql: SqlStorage,
  statement: string,
  ...values: SqlStorageValue[]
): T {
  return sql.exec<T>(statement, ...values).one();
}

/** One step of an object's schema. Its place in the list is its number, so a step that was released is never changed. */
export type Migration = (sql: SqlStorage) => void;

/**
 * Brings an object's tables to where the code expects them: every step it has not run yet, in order, each once.
 * Called in the constructor; the step and the note that it ran are one transaction.
 */
export function migrate(
  storage: DurableObjectStorage,
  steps: readonly Migration[],
): void {
  const { sql } = storage;
  sql.exec(
    "CREATE TABLE IF NOT EXISTS _sql_schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)",
  );
  const { done } = row<{ done: number }>(
    sql,
    "SELECT COALESCE(MAX(id), 0) AS done FROM _sql_schema_migrations",
  );
  steps.forEach((step, i) => {
    const id = i + 1;
    if (id <= done) return;
    storage.transactionSync(() => {
      step(sql);
      sql.exec(
        "INSERT INTO _sql_schema_migrations (id, applied_at) VALUES (?, ?)",
        id,
        Date.now(),
      );
    });
  });
}

/**
 * Adds a column to a table that may have it already. Only for a FIRST step, which also meets the stores written before
 * steps were numbered; a later step knows what it finds. Says whether the column was missing.
 */
export function addColumn(
  sql: SqlStorage,
  table: string,
  column: string,
  definition: string,
): boolean {
  const names = rows<{ name: string }>(
    sql,
    "SELECT name FROM pragma_table_info(?)",
    table,
  ).map((c) => c.name);
  if (names.includes(column)) return false;
  sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}
