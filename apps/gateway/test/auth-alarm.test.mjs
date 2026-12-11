// The Auth object's alarm sweeps EVERY table that expires, and is armed for the next expiry
// whatever kind it is (before: it was armed only while a pod ticket or a connect state was
// pending, so tokens, board-frontend tickets and sessions and rate rows were swept only when
// something else happened to come along). The object runs here over an in-memory SQLite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Auth } from "../src/auth.js";

function durableObject() {
  const db = new DatabaseSync(":memory:");
  const run = (q, ...p) => (p.length === 0 && /;\s*\S/.test(q.trim()) ? (db.exec(q), []) : db.prepare(q).all(...p));
  let alarm = null;
  const state = {
    storage: {
      sql: { exec: (q, ...p) => { const rows = run(q, ...p); return { toArray: () => rows }; } },
      getAlarm: async () => alarm,
      setAlarm: async (t) => {
        alarm = t;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
      transactionSync: (f) => f(),
    },
    blockConcurrencyWhile: (f) => f(),
  };
  return { db, run, state, alarmAt: () => alarm, clear: () => (alarm = null), auth: new Auth(state, {}) };
}
const op = (auth, body) => auth.fetch(new Request("https://auth/", { method: "POST", body: JSON.stringify(body) })).then((r) => r.json());

test("14 the alarm sweeps tokens, tickets, sessions and rate rows, and is armed for the next expiry of any of them", async () => {
  const o = durableObject();
  await sleepTick();
  const now = Date.now();
  const past = now - 1000;
  const later = now + 3_600_000;
  const row = (q, ...p) => o.run(q, ...p);
  // One expired and one live row of each table that expires.
  row("INSERT INTO tokens (id, hash, login, github_id, agent, created_at, expires_at) VALUES ('tdead', 'h1', 'a', 1, 'a', ?, ?), ('tlive', 'h2', 'a', 1, 'a', ?, ?)", past - 5, past, now, now + 86_400_000);
  row("INSERT INTO pod_tickets (hash, host, login, github_id, expires_at) VALUES ('p1', 'h', 'a', 1, ?), ('p2', 'h', 'a', 1, ?)", past, later);
  row("INSERT INTO connect_states (hash, login, github_id, name, verifier, expires_at) VALUES ('c1', 'a', 1, 'n', 'v', ?), ('c2', 'a', 1, 'n', 'v', ?)", past, later);
  row("INSERT INTO frontend_tickets (hash, frontend, login, github_id, expires_at) VALUES ('f1', 'x', 'a', 1, ?), ('f2', 'x', 'a', 1, ?)", past, later);
  row("INSERT INTO frontend_sessions (id, hash, frontend, login, github_id, created_at, expires_at) VALUES ('s1', 'sh1', 'x', 'a', 1, ?, ?), ('s2', 'sh2', 'x', 'a', 1, ?, ?)", past - 5, past, now, later);
  // Rate rows are written by the op that counts them, which says how long each is wanted.
  await op(o.auth, { op: "rate_hit", key: "k:live", limit: 5, window_ms: 600_000 });
  row("INSERT INTO rate_hits (key, at, until) VALUES ('k:old', ?, ?)", now - 7_200_000, past);

  o.clear();
  await o.auth.alarm();
  const left = (t) => row(`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
  assert.deepEqual(["tokens", "pod_tickets", "connect_states", "frontend_tickets", "frontend_sessions", "rate_hits"].map(left), [1, 1, 1, 1, 1, 1], "each table keeps its live row and loses its expired one");
  // Armed for the earliest of what is left: the live rate row (ten minutes), not a token's day.
  assert.ok(o.alarmAt() > now && o.alarmAt() <= now + 600_000 + 5_000, `next alarm ${o.alarmAt() - now} ms away`);
});

test("14 an object that starts with rows owed to expire arms its alarm at once (a restart forgets nothing)", async () => {
  const o = durableObject();
  await sleepTick();
  o.run("INSERT INTO tokens (id, hash, login, github_id, agent, created_at, expires_at) VALUES ('t1', 'h1', 'a', 1, 'a', ?, ?)", Date.now(), Date.now() + 86_400_000);
  o.clear();
  const again = new Auth(o.state, {}); // the same storage, a new start
  await sleepTick();
  assert.ok(again && o.alarmAt() !== null, "armed on start for the token's expiry");
  assert.ok(Math.abs(o.alarmAt() - (Date.now() + 86_400_000)) < 5_000);
});

test("14 the alarm also sweeps what the web sign-in left: expired sessions and verifications, and the GitHub token of a sign-in nobody finished", async () => {
  const o = durableObject();
  await sleepTick();
  const now = Date.now();
  const iso = (t) => new Date(t).toISOString();
  o.run('CREATE TABLE "user" ("id" text PRIMARY KEY)');
  o.run('CREATE TABLE "session" ("id" text PRIMARY KEY, "expiresAt" date NOT NULL, "userId" text NOT NULL)');
  o.run('CREATE TABLE "verification" ("id" text PRIMARY KEY, "expiresAt" date NOT NULL)');
  o.run('CREATE TABLE "account" ("id" text PRIMARY KEY, "userId" text NOT NULL, "accessToken" text, "refreshToken" text, "idToken" text, "updatedAt" date NOT NULL)');
  o.run("INSERT INTO session (id, expiresAt, userId) VALUES ('dead', ?, 'u1'), ('live', ?, 'u2')", iso(now - 1000), iso(now + 600_000));
  o.run("INSERT INTO verification (id, expiresAt) VALUES ('dead', ?), ('live', ?)", iso(now - 1000), iso(now + 600_000));
  // u1 never finished (no live session, old); u2 is mid sign-in (live session); u3 just arrived (no session yet).
  o.run("INSERT INTO account (id, userId, accessToken, updatedAt) VALUES ('a1', 'u1', 'gho_1', ?), ('a2', 'u2', 'gho_2', ?), ('a3', 'u3', 'gho_3', ?)", iso(now - 3_600_000), iso(now - 3_600_000), iso(now - 5000));
  o.clear();
  await o.auth.alarm();
  const ids = (t) => o.run(`SELECT id FROM ${t} ORDER BY id`).map((r) => r.id);
  assert.deepEqual(ids("session"), ["live"]);
  assert.deepEqual(ids("verification"), ["live"]);
  const tokens = Object.fromEntries(o.run("SELECT id, accessToken FROM account").map((r) => [r.id, r.accessToken]));
  assert.deepEqual(tokens, { a1: null, a2: "gho_2", a3: "gho_3" }, "only the abandoned sign-in loses its GitHub token");
  assert.ok(o.alarmAt() > now && o.alarmAt() <= now + 600_000 + 5_000, "armed for the live row's expiry");
});

test("14 a web sign-in that failed to build is built again on the next request, not remembered as failed", async () => {
  const o = durableObject();
  const env = { GATEWAY_AUTH: "github", GATEWAY_GITHUB_CLIENT_ID: "id", GATEWAY_GITHUB_CLIENT_SECRET: "secret", GATEWAY_BROKER_SECRET: "b".repeat(32), GATEWAY_APP_ORIGIN: "https://app.test" };
  // The shared package is TypeScript that Node cannot read here, so the build rejects: that is the failure.
  const auth = new Auth(o.state, env);
  const failed = await auth.webAuth().then(() => null, (e) => e);
  assert.ok(failed, "the build fails under Node (precondition of this test)");
  assert.equal(auth.ba ?? null, null, "a rejected build is not kept as the answer");
});

const sleepTick = () => new Promise((r) => setTimeout(r, 10));
