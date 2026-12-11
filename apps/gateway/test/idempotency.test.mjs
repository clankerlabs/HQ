// The Auth object's idempotency ops (`idem_begin`, `idem_finish`, `idem_fail`), on an in-memory
// SQLite: one writer per transition, the expected prior state in the WHERE clause, a key per
// caller and per workflow, and the alarm sweeping what expired.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Auth } from "../src/auth.js";
import { DONE_MS, PENDING_MS } from "../src/idempotency.machine.js";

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
  return { db, run, alarmAt: () => alarm, clear: () => (alarm = null), auth: new Auth(state, {}) };
}
const op = (auth, body) => auth.fetch(new Request("https://auth/", { method: "POST", body: JSON.stringify(body) })).then((r) => r.json());
const begin = (o, over = {}) => op(o.auth, { op: "idem_begin", login: "ada", workflow: "nightly", key: "k1", ...over });
const finish = (o, nonce, over = {}) => op(o.auth, { op: "idem_finish", login: "ada", workflow: "nightly", key: "k1", nonce, status: 201, body: '{"runId":"r1"}', ...over });
const fail = (o, nonce, over = {}) => op(o.auth, { op: "idem_fail", login: "ada", workflow: "nightly", key: "k1", nonce, ...over });

test("26 begin: the first request runs, a repeat while it runs waits, a repeat after it finished replays its result", async () => {
  const o = durableObject();
  const first = await begin(o);
  assert.equal(first.action, "run");
  assert.ok(first.nonce);
  const during = await begin(o);
  assert.equal(during.action, "wait", "the first is still launching");
  assert.equal((await finish(o, first.nonce)).ok, true);
  const after = await begin(o);
  assert.deepEqual({ action: after.action, status: after.status, body: after.body }, { action: "replay", status: 201, body: '{"runId":"r1"}' });
  assert.equal((await begin(o)).action, "replay", "as often as it is asked, within ten minutes");
});

test("26 a key is per caller and per workflow", async () => {
  const o = durableObject();
  assert.equal((await begin(o)).action, "run");
  assert.equal((await begin(o, { login: "bob" })).action, "run", "another caller");
  assert.equal((await begin(o, { workflow: "pr-review" })).action, "run", "another workflow");
  assert.equal((await begin(o, { key: "k2" })).action, "run", "another key");
  assert.equal((await begin(o)).action, "wait", "the same key of the same caller and workflow");
  // Neither the login nor the key is stored as written.
  const rows = o.run("SELECT * FROM idempotency");
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => !JSON.stringify(r).includes("k1") && r.id.length === 64));
});

test("26 a failed launch keeps nothing: the retry runs; a late failure never takes back a finished request", async () => {
  const o = durableObject();
  const a = await begin(o);
  assert.equal((await fail(o, a.nonce)).ok, true);
  const b = await begin(o);
  assert.equal(b.action, "run", "the failure forgot the key");
  assert.equal((await finish(o, b.nonce)).ok, true);
  assert.equal((await fail(o, b.nonce)).ok, false, "done is done");
  assert.equal((await begin(o)).action, "replay");
  // Nor can a stale holder (its pending expired and another began) finish or fail the new one.
  const o2 = durableObject();
  const old = await begin(o2);
  o2.run("UPDATE idempotency SET expires_at = ?", Date.now() - 1);
  const fresh = await begin(o2);
  assert.equal(fresh.action, "run");
  assert.equal((await finish(o2, old.nonce)).ok, false);
  assert.equal((await fail(o2, old.nonce)).ok, false);
  assert.equal((await begin(o2)).action, "wait", "the new request still holds the key");
});

test("26 time: a request that died frees its key after PENDING_MS, a result is kept DONE_MS, then the key is free", async () => {
  const o = durableObject();
  const a = await begin(o);
  const [row] = o.run("SELECT created_at, expires_at FROM idempotency");
  assert.equal(row.expires_at - row.created_at, PENDING_MS);
  await finish(o, a.nonce);
  const [done] = o.run("SELECT created_at, expires_at FROM idempotency");
  assert.ok(Math.abs(done.expires_at - Date.now() - DONE_MS) < 5_000);
  o.run("UPDATE idempotency SET expires_at = ?", Date.now() - 1);
  assert.equal((await begin(o)).action, "run", "past its time the key is free again");
});

test("26 the alarm sweeps expired idempotency rows and is armed for the next one", async () => {
  const o = durableObject();
  const now = Date.now();
  await begin(o, { key: "live" });
  await begin(o, { key: "old" });
  o.run("UPDATE idempotency SET expires_at = ? WHERE rowid = 2", now - 1000);
  assert.ok(o.alarmAt() != null, "armed when a row is made");
  o.clear();
  await o.auth.alarm();
  assert.equal(o.run("SELECT COUNT(*) AS n FROM idempotency")[0].n, 1);
  assert.ok(o.alarmAt() > now && o.alarmAt() <= now + PENDING_MS + 5_000, "armed for the live row");
});

test("26 bad input is refused, and no key is no op at all", async () => {
  const o = durableObject();
  for (const key of ["", "x".repeat(300), "a\nb", "a\u0000b", null, 5]) assert.equal((await begin(o, { key })).ok, false, JSON.stringify(key));
  assert.equal(o.run("SELECT COUNT(*) AS n FROM idempotency")[0].n, 0);
});
