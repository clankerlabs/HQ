/**
 * Better Auth's storage on a Durable Object's SQLite (`ctx.storage.sql`): a Kysely dialect
 * over `SqlStorage` plus the DDL of the tables Better Auth's core uses, pinned equal to
 * Better Auth's own migration by a test (do-sqlite.test.ts).
 *
 * Why a dialect and not Better Auth's own SQLite support: every SQLite driver Better Auth
 * knows is a native or a WASM module, and a Worker has neither. A Durable Object's
 * `SqlStorage` is synchronous and in-process, so the dialect is small: one connection, no
 * pool, `exec` per query.
 *
 * What it does NOT do: transactions. `SqlStorage` refuses `BEGIN`; its own atomicity is
 * `ctx.storage.transactionSync`, which a dialect cannot wrap around a callback it never sees.
 * Better Auth's Kysely adapter does not open transactions unless asked (`transaction: true`),
 * and this driver throws if anything does, rather than letting a rollback silently not roll back.
 */
import {
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type Kysely,
  type QueryResult,
} from "kysely";

/** The part of a Durable Object's `SqlStorage` this adapter uses. */
export interface SqlStorageLike {
  exec(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): Record<string, unknown>[]; readonly rowsWritten: number };
}

/** A binding `SqlStorage` accepts: string, number, null or bytes. */
function binding(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "bigint") return Number(value);
  if (value instanceof Date) return value.toISOString();
  return value;
}

// Plain fields, no parameter properties: Node runs this file with type-stripping in its test.
class DoSqliteConnection implements DatabaseConnection {
  private readonly sql: SqlStorageLike;
  constructor(sql: SqlStorageLike) {
    this.sql = sql;
  }

  async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
    const cursor = this.sql.exec(
      compiled.sql,
      ...compiled.parameters.map(binding),
    );
    const rows = cursor.toArray() as R[];
    return {
      rows,
      numAffectedRows: BigInt(cursor.rowsWritten ?? 0),
    };
  }

  // eslint-disable-next-line require-yield
  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("do-sqlite: streaming queries are not supported");
  }
}

class DoSqliteDriver implements Driver {
  private readonly connection: DoSqliteConnection;
  constructor(sql: SqlStorageLike) {
    this.connection = new DoSqliteConnection(sql);
  }
  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection;
  }
  async beginTransaction(): Promise<void> {
    throw new Error(
      "do-sqlite: a Durable Object's SQL storage has no BEGIN; use ctx.storage.transactionSync",
    );
  }
  async commitTransaction(): Promise<void> {
    throw new Error("do-sqlite: no transactions");
  }
  async rollbackTransaction(): Promise<void> {
    throw new Error("do-sqlite: no transactions");
  }
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {}
}

/** The Kysely dialect over a Durable Object's `ctx.storage.sql`. */
export function doSqliteDialect(sql: SqlStorageLike): Dialect {
  return {
    createDriver: () => new DoSqliteDriver(sql),
    createQueryCompiler: () => new SqliteQueryCompiler(),
    createAdapter: () => new SqliteAdapter(),
    createIntrospector: (db: Kysely<unknown>) => new SqliteIntrospector(db),
  };
}

/**
 * Better Auth's core tables (user, session, account, verification) as SQLite creates them
 * from Better Auth's own migration, with the names Better Auth uses by default. Idempotent:
 * run it on every start of the object. The column set is pinned by a test that runs Better
 * Auth's migration on an empty database and compares, so a Better Auth upgrade that adds a
 * column fails there, not in production.
 */
export const BETTER_AUTH_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS "user" (
  "id" text NOT NULL PRIMARY KEY,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "emailVerified" integer NOT NULL,
  "image" text,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL
);
CREATE TABLE IF NOT EXISTS "session" (
  "id" text NOT NULL PRIMARY KEY,
  "expiresAt" date NOT NULL,
  "token" text NOT NULL UNIQUE,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS "account" (
  "id" text NOT NULL PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" date,
  "refreshTokenExpiresAt" date,
  "scope" text,
  "password" text,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL
);
CREATE TABLE IF NOT EXISTS "verification" (
  "id" text NOT NULL PRIMARY KEY,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expiresAt" date NOT NULL,
  "createdAt" date NOT NULL,
  "updatedAt" date NOT NULL
);
CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");
CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");
`;

/** Creates Better Auth's tables on a Durable Object's storage; safe to run on every start. */
export function ensureBetterAuthTables(sql: SqlStorageLike): void {
  for (const statement of BETTER_AUTH_SQLITE_DDL.split(/;\s*\n/)) {
    const s = statement.trim();
    if (s) sql.exec(s);
  }
}
