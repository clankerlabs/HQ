// The Auth object's alarm sweeps EVERY table that expires, and is armed for the next expiry
// whatever kind it is (before: it was armed only while a pod ticket or a connect state was
// pending, so tokens, board-frontend tickets and sessions and rate rows were swept only when
// something else happened to come along). The object runs here over an in-memory SQLite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { standIn } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { Auth } from "../src/auth/object.ts";
import { WebSignIn } from "../src/auth/web-sign-in.ts";
import { objectState, objectStorage } from "./objects.ts";

function durableObject() {
  const db = new DatabaseSync(":memory:");
  const run = (statement: string, ...values: (number | string)[]) =>
    /^SELECT/.test(statement)
      ? db.prepare(statement).all(...values)
      : db.prepare(statement).run(...values);
  const state = objectState(objectStorage(db));
  return {
    run,
    state,
    alarmAt: () => state.storage.alarmAt,
    clear: () => (state.storage.alarmAt = null),
    auth: new Auth(standIn(state), standIn({})),
  };
}

test("14 the alarm sweeps tokens, tickets, sessions and rate rows, and is armed for the next expiry of any of them", async () => {
  const o = durableObject();
  await sleepTick();
  const now = Date.now();
  const past = now - 1000;
  const later = now + 3_600_000;
  const row = (q: string, ...p: number[]) => o.run(q, ...p);
  // One expired and one live row of each table that expires.
  row(
    "INSERT INTO tokens (id, hash, login, github_id, agent, created_at, expires_at) VALUES ('tdead', 'h1', 'a', 1, 'a', ?, ?), ('tlive', 'h2', 'a', 1, 'a', ?, ?)",
    past - 5,
    past,
    now,
    now + 86_400_000,
  );
  row(
    "INSERT INTO pod_tickets (hash, host, login, github_id, expires_at) VALUES ('p1', 'h', 'a', 1, ?), ('p2', 'h', 'a', 1, ?)",
    past,
    later,
  );
  row(
    "INSERT INTO connect_states (hash, login, github_id, name, verifier, expires_at) VALUES ('c1', 'a', 1, 'n', 'v', ?), ('c2', 'a', 1, 'n', 'v', ?)",
    past,
    later,
  );
  row(
    "INSERT INTO frontend_tickets (hash, frontend, login, github_id, expires_at) VALUES ('f1', 'x', 'a', 1, ?), ('f2', 'x', 'a', 1, ?)",
    past,
    later,
  );
  row(
    "INSERT INTO frontend_sessions (id, hash, frontend, login, github_id, created_at, expires_at) VALUES ('s1', 'sh1', 'x', 'a', 1, ?, ?), ('s2', 'sh2', 'x', 'a', 1, ?, ?)",
    past - 5,
    past,
    now,
    later,
  );
  // Rate rows are written by the op that counts them, which says how long each is wanted.
  await o.auth.limits.hit("k:live", { limit: 5, window_ms: 600_000 });
  row(
    "INSERT INTO rate_hits (key, at, until) VALUES ('k:old', ?, ?)",
    now - 7_200_000,
    past,
  );

  o.clear();
  await o.auth.alarm();
  const left = (t: string) =>
    (row(`SELECT COUNT(*) AS n FROM ${t}`) as Json[])[0].n;
  assert.deepEqual(
    [
      "tokens",
      "pod_tickets",
      "connect_states",
      "frontend_tickets",
      "frontend_sessions",
      "rate_hits",
    ].map(left),
    [1, 1, 1, 1, 1, 1],
    "each table keeps its live row and loses its expired one",
  );
  // Armed for the earliest of what is left: the live rate row (ten minutes), not a token's day.
  assert.ok(
    o.alarmAt()! > now && o.alarmAt()! <= now + 600_000 + 5_000,
    `next alarm ${o.alarmAt()! - now} ms away`,
  );
});

test("14 an object that starts with rows owed to expire arms its alarm at once (a restart forgets nothing)", async () => {
  const o = durableObject();
  await sleepTick();
  o.run(
    "INSERT INTO tokens (id, hash, login, github_id, agent, created_at, expires_at) VALUES ('t1', 'h1', 'a', 1, 'a', ?, ?)",
    Date.now(),
    Date.now() + 86_400_000,
  );
  o.clear();
  const again = new Auth(standIn(o.state), standIn({})); // the same storage, a new start
  await sleepTick();
  assert.ok(
    again && o.alarmAt() !== null,
    "armed on start for the token's expiry",
  );
  assert.ok(Math.abs(o.alarmAt()! - (Date.now() + 86_400_000)) < 5_000);
});

test("14 the alarm also sweeps what the web sign-in left: expired sessions and verifications, and the GitHub token of a sign-in nobody finished", async () => {
  const o = durableObject();
  await sleepTick();
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  o.run('CREATE TABLE "user" ("id" text PRIMARY KEY)');
  o.run(
    'CREATE TABLE "session" ("id" text PRIMARY KEY, "expiresAt" date NOT NULL, "userId" text NOT NULL)',
  );
  o.run(
    'CREATE TABLE "verification" ("id" text PRIMARY KEY, "expiresAt" date NOT NULL)',
  );
  o.run(
    'CREATE TABLE "account" ("id" text PRIMARY KEY, "userId" text NOT NULL, "accessToken" text, "refreshToken" text, "idToken" text, "updatedAt" date NOT NULL)',
  );
  o.run(
    "INSERT INTO session (id, expiresAt, userId) VALUES ('dead', ?, 'u1'), ('live', ?, 'u2')",
    iso(now - 1000),
    iso(now + 600_000),
  );
  o.run(
    "INSERT INTO verification (id, expiresAt) VALUES ('dead', ?), ('live', ?)",
    iso(now - 1000),
    iso(now + 600_000),
  );
  // u1 never finished (no live session, old); u2 is mid sign-in (live session); u3 just arrived (no session yet).
  o.run(
    "INSERT INTO account (id, userId, accessToken, updatedAt) VALUES ('a1', 'u1', 'gho_1', ?), ('a2', 'u2', 'gho_2', ?), ('a3', 'u3', 'gho_3', ?)",
    iso(now - 3_600_000),
    iso(now - 3_600_000),
    iso(now - 5000),
  );
  o.clear();
  await o.auth.alarm();
  const ids = (t: string) =>
    (o.run(`SELECT id FROM ${t} ORDER BY id`) as Json[]).map((r) => r.id);
  assert.deepEqual(ids("session"), ["live"]);
  assert.deepEqual(ids("verification"), ["live"]);
  const tokens = Object.fromEntries(
    (o.run("SELECT id, accessToken FROM account") as Json[]).map((r) => [
      r.id,
      r.accessToken,
    ]),
  );
  assert.deepEqual(
    tokens,
    { a1: null, a2: "gho_2", a3: "gho_3" },
    "only the abandoned sign-in loses its GitHub token",
  );
  assert.ok(
    o.alarmAt()! > now && o.alarmAt()! <= now + 600_000 + 5_000,
    "armed for the live row's expiry",
  );
});

test("14 a web sign-in that failed to build is built again on the next request, not remembered as failed", async () => {
  const storage = objectStorage();
  const { exec } = storage.sql;
  const env = {
    GATEWAY_AUTH: "github",
    GATEWAY_GITHUB_CLIENT_ID: "id",
    GATEWAY_GITHUB_CLIENT_SECRET: "secret",
    GATEWAY_BROKER_SECRET: "b".repeat(32),
    GATEWAY_PUBLIC_ORIGIN: "https://api.test",
    GATEWAY_APP_ORIGIN: "https://app.test",
  };
  const signIn = new WebSignIn(
    standIn(objectState(storage)),
    standIn(env),
    async () => assert.fail("nobody signed in"),
  );
  const ask = () =>
    signIn.fetch(
      new Request("https://api.test/auth/session", { method: "POST" }),
      new URL("https://api.test/auth/session"),
    );
  storage.sql.exec = () => {
    throw new Error("the storage is down");
  };
  await assert.rejects(ask);
  storage.sql.exec = exec;
  assert.equal(
    (await ask()).status,
    401,
    "built now: there is no session to exchange",
  );
});

const sleepTick = () => new Promise((r) => setTimeout(r, 10));
