// Incoming hooks, the orderings a live server cannot be made to hold still for: the Hooks object
// run in this process over an in-memory SQLite, with a board whose post waits on a gate.
// A revoke that lands while an ingest is posting wins: the sender is told the hook is not there,
// the message is retracted, and nothing counts the hook as used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { Hooks } from "../src/workspace/hooks.ts";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/migrations.ts";
import { objectStorage } from "./objects.ts";
import { migrate } from "../src/shared/sql.ts";

const ID = "ws~h0123456789abcdef";
const HASH = "a".repeat(64);
const BODY = JSON.stringify({ text: "built" });
const REVOKE: Parameters<Hooks["route"]> = [
  "DELETE",
  [ID],
  {},
  standIn({ id: "alice", login: null }),
  new URL("https://gateway.test/"),
];

/** The hooks of a workspace with one hook, whose board answers as `answer(method, path, body)` says. */
function hooksOver(
  answer: (method: string, path: string, body: Json) => Promise<Response>,
) {
  const storage = objectStorage();
  migrate(standIn(storage), WORKSPACE_MIGRATIONS);
  const one = (statement: string, ...values: string[]) =>
    storage.sql.exec(statement, ...values).one() as Record<string, number>;
  const fetch = async (address: string, init: RequestInit) => {
    const request = new Request(address, init);
    const { pathname } = new URL(request.url);
    return answer(
      request.method,
      pathname.replace(/^\/b\/ws/, ""),
      request.method === "POST" ? await request.text().then(JSON.parse) : null,
    );
  };
  const board = { getByName: () => ({ fetch, has: async () => true }) };
  const env = {
    GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
    BOARD: board,
    BOARD_REGISTRY: board,
  };
  storage.sql.exec(
    "INSERT INTO hooks (id, name, conversation, created_by, secret_hash, created_at) VALUES (?, 'ci', 'deploys', 'alice', ?, ?)",
    ID,
    HASH,
    Date.now(),
  );
  return {
    hooks: new Hooks({
      env: standIn(env),
      sql: standIn(storage.sql),
      log: standIn({}),
      name: "ws",
    }),
    one,
  };
}

test("13.4 a revoke during an ingest that is posting wins: 404, the message retracted, the hook never used", async () => {
  const calls: string[][] = [];
  let release: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let posting: () => void;
  const started = new Promise<void>((r) => (posting = r));
  const board = async (
    method: string,
    path: string,
    body: { text: unknown },
  ) => {
    calls.push([method, path]);
    if (path === "/messages") {
      posting();
      await gate; // the board takes its time
      return Response.json(
        { message: { id: "m1", text: body.text } },
        { status: 201 },
      );
    }
    return Response.json({ ok: true });
  };
  const { hooks, one } = hooksOver(board);
  const ingest = hooks.ingest(ID, HASH, BODY);
  await started;
  assert.equal(
    (await hooks.route(...REVOKE)).status,
    200,
    "its maker revokes it while the post is in flight",
  );
  release!();
  const answer = await ingest;
  assert.equal(
    answer.status,
    404,
    "the sender is told what any revoked hook is told",
  );
  assert.ok(
    calls.some(([m, p]) => m === "POST" && p === "/messages/m1/delete"),
    "the message that landed is retracted",
  );
  assert.equal(one("SELECT COUNT(*) AS n FROM hooks").n, 0);
});

test("13.5 the same ingest with no revoke is a 201 and marks the hook used; a post that fails gives its budget back", async () => {
  let fail = false;
  const board = async () =>
    fail
      ? Response.json({ error: { code: "x" } }, { status: 500 })
      : Response.json({ message: { id: "m2" } }, { status: 201 });
  const { hooks, one } = hooksOver(board);
  assert.equal((await hooks.ingest(ID, HASH, BODY)).status, 201);
  assert.ok(
    one("SELECT last_used_at FROM hooks WHERE id = ?", ID).last_used_at! > 0,
  );
  assert.equal(
    one("SELECT win_count FROM hooks WHERE id = ?", ID).win_count,
    1,
  );
  fail = true;
  assert.equal((await hooks.ingest(ID, HASH, BODY)).status, 502);
  assert.equal(
    one("SELECT win_count FROM hooks WHERE id = ?", ID).win_count,
    1,
    "the failed post cost nothing",
  );
});
