// Incoming hooks, the orderings a live server cannot be made to hold still for: the Hooks object
// run in this process over an in-memory SQLite, with a board whose post waits on a gate.
// A revoke that lands while an ingest is posting wins: the sender is told the hook is not there,
// the message is retracted, and nothing counts the hook as used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Hooks } from "../src/hooks.js";

const ID = "ws~h0123456789abcdef";
const HASH = "a".repeat(64);

function workspace() {
  const db = new DatabaseSync(":memory:");
  const run = (q, ...p) => (p.length === 0 && /;\s*\S/.test(q.trim()) ? (db.exec(q), []) : db.prepare(q).all(...p));
  const sql = { exec: (q, ...p) => { const rows = run(q, ...p); return { toArray: () => rows }; } };
  return { db, env: { GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!" }, sql, q: run, one: (q, ...p) => run(q, ...p)[0], now: () => Date.now() };
}

function request(text = "built") {
  return new Request("https://gateway.test/_hook", {
    method: "POST",
    headers: { "x-gateway-hook-id": ID, "x-gateway-hook-hash": HASH, "x-gateway-workspace": "ws", "content-type": "application/json" },
    body: JSON.stringify({ text }),
  });
}

function hooksOver(ws, board) {
  const hooks = new Hooks(ws);
  hooks.init();
  hooks.boardAs = () => board;
  ws.q("INSERT INTO hooks (id, name, conversation, created_by, secret_hash, created_at) VALUES (?, 'ci', 'deploys', 'alice', ?, ?)", ID, HASH, Date.now());
  return hooks;
}

test("13.4 a revoke during an ingest that is posting wins: 404, the message retracted, the hook never used", async () => {
  const ws = workspace();
  const calls = [];
  let release;
  const gate = new Promise((r) => (release = r));
  let posting;
  const started = new Promise((r) => (posting = r));
  const board = async (method, path, body) => {
    calls.push([method, path]);
    if (path === "/messages") {
      posting();
      await gate; // the board takes its time
      return Response.json({ message: { id: "m1", text: body.text } }, { status: 201 });
    }
    return Response.json({ ok: true });
  };
  const hooks = hooksOver(ws, board);
  const ingest = hooks.ingest(request());
  await started;
  assert.equal(hooks.revoke(ID, "alice").status, 200, "its maker revokes it while the post is in flight");
  release();
  const answer = await ingest;
  assert.equal(answer.status, 404, "the sender is told what any revoked hook is told");
  assert.ok(calls.some(([m, p]) => m === "POST" && p === "/messages/m1/delete"), "the message that landed is retracted");
  assert.equal(ws.one("SELECT COUNT(*) AS n FROM hooks").n, 0);
});

test("13.5 the same ingest with no revoke is a 201 and marks the hook used; a post that fails gives its budget back", async () => {
  const ws = workspace();
  let fail = false;
  const board = async () => (fail ? Response.json({ error: { code: "x" } }, { status: 500 }) : Response.json({ message: { id: "m2" } }, { status: 201 }));
  const hooks = hooksOver(ws, board);
  assert.equal((await hooks.ingest(request())).status, 201);
  assert.ok(ws.one("SELECT last_used_at FROM hooks WHERE id = ?", ID).last_used_at > 0);
  assert.equal(ws.one("SELECT win_count FROM hooks WHERE id = ?", ID).win_count, 1);
  fail = true;
  assert.equal((await hooks.ingest(request())).status, 502);
  assert.equal(ws.one("SELECT win_count FROM hooks WHERE id = ?", ID).win_count, 1, "the failed post cost nothing");
});
