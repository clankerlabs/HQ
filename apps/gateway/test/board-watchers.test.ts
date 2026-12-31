// What the suite does not ask of registered watchers: the order within a thread, a lease that
// runs out, an error that tries again later and stops after five tries, and a watcher's own
// writes. The clock is the test's.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Json } from "@clankerlabs/common/testing";
import { serveBoard } from "./board-http.ts";
import { nodeSeam } from "./board-seam.ts";
import { tempDir } from "@clankerlabs/common/testing";

const live: { close: () => Promise<unknown> }[] = [];
after(async () => {
  for (const one of live) await one.close();
});
const START = Date.parse("2030-01-01T00:00:00Z");
async function clocked() {
  const time = { now: START };
  const board = await serveBoard({
    name: "watch",
    options: { now: () => time.now },
  });
  live.push(board);
  const alice = board.as("alice");
  const bob = board.as("bob");
  await alice.register({ watch: { jobs: { tail: "dev/jobs" } } });
  const pull = async () => {
    await board.backend.resume();
    return alice.matches();
  };
  return { time, board, alice, bob, pull };
}
const ids = (matches: Json[]) => matches.map((m) => m.event.message.id);

test("a watcher's own writes do not wake it; its owner's and another person's do", async () => {
  const { board, alice, bob, pull } = await clocked();
  // The watcher writes as its own profile of its owner (`alice+jobs`).
  const itself = board.as("alice", { "x-board-profile": "jobs" });
  await itself.post("dev/jobs", { text: "from the watcher itself" });
  assert.deepEqual(await pull(), []);
  const mine = await alice.post("dev/jobs", { text: "from its owner" });
  const theirs = await bob.post("dev/jobs", { text: "from someone else" });
  assert.deepEqual(ids(await pull()).sort(), [mine.id, theirs.id].sort());
});

test("only the head of a thread is offered; the next one once it is acked", async () => {
  const { bob, alice, pull } = await clocked();
  const root = await bob.post("dev/jobs", { text: "one" });
  const reply = await bob.reply(root.id, { text: "two" });
  const other = await bob.post("dev/jobs", { text: "another thread" });
  const first = await pull();
  assert.deepEqual(
    ids(first).sort(),
    [root.id, other.id].sort(),
    "one match per thread, in no thread's second place",
  );
  assert.deepEqual(await pull(), [], "what is leased is not offered again");
  const head = first.find((m: Json) => m.event.message.id === root.id);
  await alice.ack(head!.id, { lease: head!.lease });
  assert.deepEqual(ids(await pull()), [reply.id]);
});

test("a lease that runs out offers the match again, with a fresh lease", async () => {
  const { time, bob, pull } = await clocked();
  const root = await bob.post("dev/jobs", { text: "one" });
  const [first] = await pull();
  assert.equal(first!.event.message!.id, root.id);
  time.now += 5 * 60_000 + 1;
  const [again] = await pull();
  assert.equal(again!.id, first!.id);
  assert.notEqual(again!.lease, first!.lease);
});

test("an error ack tries again after a wait, and the fifth failure drops the match", async () => {
  const { time, bob, alice, pull } = await clocked();
  await bob.post("dev/jobs", { text: "flaky" });
  let [match] = await pull();
  for (let attempt = 1; attempt <= 4; attempt++) {
    await alice.ack(match!.id, { lease: match!.lease, error: "it failed" });
    assert.deepEqual(await pull(), [], `waiting after failure ${attempt}`);
    time.now += Math.min(30_000, 1000 * 2 ** (attempt - 1));
    [match] = await pull();
    assert.ok(match, `offered again after failure ${attempt}`);
  }
  await alice.ack(match!.id, { lease: match!.lease, error: "it failed" });
  time.now += 60_000;
  assert.deepEqual(await pull(), [], "five tries and it is dropped");
});

test("an ack with a lease that is not the current one is refused", async () => {
  const { time, bob, alice, pull } = await clocked();
  await bob.post("dev/jobs", { text: "one" });
  const [first] = await pull();
  time.now += 5 * 60_000 + 1;
  const [second] = await pull();
  await assert.rejects(
    alice.ack(first!.id, { lease: first!.lease }),
    (error: Error & { status: unknown; code: unknown }) =>
      error.status === 409 && error.code === "stale_lease",
  );
  await alice.ack(second!.id, { lease: second!.lease });
});

test("a registration and its matches survive the object being built again", async () => {
  const dir = tempDir("board-watch-restart-");
  const file = join(dir, "board.db");
  const first = await serveBoard({ seam: nodeSeam(file), name: "watch" });
  const alice = first.as("alice");
  await alice.register({ watch: { jobs: { tail: "dev/jobs" } } });
  const before = await first.as("bob").post("dev/jobs", { text: "before" });
  await first.backend.resume();
  await first.close();
  first.seam.close();

  const second = await serveBoard({
    seam: nodeSeam(file),
    name: "watch",
    owner: null,
  });
  await second.backend.resume();
  const matches = await second.as("alice").matches();
  assert.deepEqual(ids(matches), [before.id]);
  assert.equal(
    (await second.as("alice").watchers())[0]!.watch.jobs!.tail,
    "dev/jobs",
  );
  second.seam.close = () => {};
  live.push(second);
});

test("a sync key is one registrant's: another cannot register it", async () => {
  const board = await serveBoard({ name: "keys", owner: "alice" });
  live.push(board);
  await board.server.updateGrant("g1", { can: { "*": "all" } });
  await board.as("alice").register({
    watch: { jobs: { tail: "dev/jobs" } },
    sync: [{ key: "tg", platform: "telegram" }],
  });
  await assert.rejects(
    board.as("bob").register({
      watch: { jobs: { tail: "dev/jobs" } },
      sync: [{ key: "tg", platform: "telegram" }],
    }),
    /sync_key_taken|sync entry tg/,
  );
  // Its own registration may be written again.
  await board.as("alice").register({
    watch: { jobs: { tail: "dev/jobs" } },
    sync: [{ key: "tg", platform: "telegram" }],
  });
});
