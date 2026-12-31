// The Durable Object SQLite adapter, with Node's own SQLite as the stand-in for `ctx.storage.sql`.
import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { Kysely } from "kysely";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import {
  BETTER_AUTH_SQLITE_DDL,
  doSqliteDialect,
  ensureBetterAuthTables,
} from "../src/auth/adapters/do-sqlite.ts";

// `ctx.storage.sql` over node:sqlite: exec(query, ...bindings) -> a cursor.
function fakeSqlStorage() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  return {
    db,
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      if (
        /^\s*(select|pragma|with)\b/i.test(query) ||
        /\breturning\b/i.test(query)
      ) {
        const rows = stmt.all(...(bindings as SQLInputValue[]));
        return {
          toArray: () => rows.map((r) => ({ ...r })),
          rowsWritten: /^\s*select/i.test(query) ? 0 : rows.length,
        };
      }
      const r = stmt.run(...(bindings as SQLInputValue[]));
      return { toArray: () => [], rowsWritten: Number(r.changes) };
    },
  };
}

const columns = (db: DatabaseSync) =>
  Object.fromEntries(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
      .map(({ name }) => [
        name,
        db
          .prepare(`PRAGMA table_info("${name}")`)
          .all()
          .map(
            (c) =>
              `${c.name}:${String(c.type).toLowerCase()}:${c.notnull ? "notnull" : "null"}`,
          )
          .sort(),
      ]),
  );

function authOver(sql: ReturnType<typeof fakeSqlStorage>) {
  return betterAuth({
    secret: "x".repeat(32),
    baseURL: "https://app.example.test",
    basePath: "/auth",
    database: {
      db: new Kysely({ dialect: doSqliteDialect(sql) }),
      type: "sqlite",
    },
  });
}

test("the pinned DDL is the table set Better Auth's own migration creates", async () => {
  const mine = fakeSqlStorage();
  ensureBetterAuthTables(mine);

  const theirs = fakeSqlStorage();
  const auth = authOver(theirs);
  const { runMigrations, toBeCreated } = await getMigrations(auth.options);
  assert.deepEqual(toBeCreated.map((t) => t.table).sort(), [
    "account",
    "session",
    "user",
    "verification",
  ]);
  await runMigrations();

  assert.deepEqual(columns(mine.db), columns(theirs.db));
});

test("ensureBetterAuthTables is idempotent", () => {
  const sql = fakeSqlStorage();
  ensureBetterAuthTables(sql);
  ensureBetterAuthTables(sql);
  assert.ok(BETTER_AUTH_SQLITE_DDL.includes('"verification"'));
});

test("Better Auth reads and writes through the dialect: a user, an account, a session, a lookup by token", async () => {
  const sql = fakeSqlStorage();
  ensureBetterAuthTables(sql);
  const auth = authOver(sql);
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.createUser(
    {
      name: "Octo",
      email: "octo@example.test",
      emailVerified: true,
    },
    { method: "email" },
  );
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: "github",
    accountId: "583231",
  });
  const session = await ctx.internalAdapter.createSession(user.id, false);
  const found = await ctx.internalAdapter.findSession(session.token);
  assert.ok(found);
  assert.equal(found.user.email, "octo@example.test");
  assert.ok(found.session.expiresAt instanceof Date);
  const byAccount = await ctx.internalAdapter.findAccountOwnerByKey({
    providerId: "github",
    accountId: "583231",
  });
  assert.ok(byAccount?.kind === "owned");
  assert.equal(byAccount.user.id, user.id);
  await ctx.internalAdapter.deleteSession(session.token);
  assert.equal(await ctx.internalAdapter.findSession(session.token), null);
});

test("a transaction is refused, never faked", async () => {
  const sql = fakeSqlStorage();
  const db = new Kysely({ dialect: doSqliteDialect(sql) });
  await assert.rejects(
    db.transaction().execute(async () => 1),
    /no BEGIN/,
  );
});
