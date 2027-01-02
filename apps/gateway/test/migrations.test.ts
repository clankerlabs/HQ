// A store on a server has run its first steps already, so a table added to one of THOSE never reaches it: the step a
// release carried keeps the tables it had, and what is new comes in a step of its own.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { tempDir } from "@clankerlabs/common/testing";
import { AUTH_MIGRATIONS } from "../src/auth/migrations.ts";
import { migrate, type Migration } from "../src/shared/sql.ts";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/migrations.ts";
import { testServer } from "./helpers.ts";
import { objectFiles } from "./kit.ts";
import { objectStorage } from "./objects.ts";

/** Runs the first `n` steps on a database. */
const migrated = (db: DatabaseSync, steps: readonly Migration[], n: number) =>
  migrate(
    objectStorage(db) as unknown as DurableObjectStorage,
    steps.slice(0, n),
  );

/** The tables and columns after each step, in short. */
const shapes = (steps: readonly Migration[]): string[] =>
  steps.map((_, i) => {
    const db = new DatabaseSync(":memory:");
    migrated(db, steps, i + 1);
    const columns = db
      .prepare(
        `SELECT t.name AS t, c.name AS c, c.type, c."notnull", c.dflt_value, c.pk FROM sqlite_master t, pragma_table_info(t.name) c
         WHERE t.type = 'table' ORDER BY t.name, c.cid`,
      )
      .all();
    return createHash("sha256")
      .update(JSON.stringify(columns))
      .digest("hex")
      .slice(0, 12);
  });

test("a step that was released keeps its tables: a change is a new step at the end, with a new line here", () => {
  assert.deepEqual(
    {
      auth: shapes(AUTH_MIGRATIONS),
      workspace: shapes(WORKSPACE_MIGRATIONS),
    },
    {
      auth: ["ae778c150f99", "8961d4c6d1ed", "2b87270129f5"],
      workspace: ["3ed412bf48b0", "967fae236bbb", "20c1b3e9fb99"],
    },
  );
});

for (let n = 1; n < AUTH_MIGRATIONS.length; n++)
  test(`a server starts on a sign-in store that has run ${n} of its steps`, async () => {
    const dataDir = tempDir("cb-migrations-");
    const github = {
      GATEWAY_GITHUB_USERS: "octocat",
      GATEWAY_PUBLIC_ORIGIN: "https://gw.example",
      GATEWAY_APP_ORIGIN: "https://app.example",
    };
    const secrets = { GATEWAY_BROKER_SECRET: "x".repeat(44) };
    const ask = async () => {
      const server = await testServer({ dataDir, github, secrets });
      try {
        const answer = await fetch(`${server.url}/b`, {
          headers: { authorization: "Bearer nobody" },
        });
        await answer.body?.cancel();
        return answer.status;
      } finally {
        await server.stop();
      }
    };
    assert.equal(await ask(), 401);
    const [file] = objectFiles(dataDir, "clankbase-auth");
    const db = new DatabaseSync(file!);
    for (const { name } of db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'",
      )
      .all())
      db.exec(`DROP TABLE "${String(name)}"`);
    migrated(db, AUTH_MIGRATIONS, n);
    db.close();
    assert.equal(await ask(), 401);
  });
