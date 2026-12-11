// What runs on the object's alarm: a claim's lease ending, a scheduled message being sent, and
// that both survive the object being built again over the same storage.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveBoard } from "./board-http.mjs";
import { nodeSeam } from "./board-seam.mjs";

const live = [];
const dirs = [];
after(async () => {
  for (const one of live) await one.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const START = Date.parse("2030-01-01T00:00:00Z");
/** A board whose clock the test moves: `time.now` is the board's now. */
async function clocked(seam = nodeSeam()) {
  const time = { now: START };
  const board = await serveBoard({ seam, name: "timers", options: { now: () => time.now } });
  live.push(board);
  return { time, board, alice: board.as("alice") };
}
const state = async (alice, id) => (await alice.thread(id)).message.task.state;

test("a claim whose lease ran out is ended by the alarm, and its old token is fenced", async () => {
  const { time, board, alice } = await clocked();
  const { task } = await alice.tasks.create("dev/jobs", { text: "build it" });
  const claim = await alice.tasks.claim(task.id, { lease: 60 });
  assert.equal(board.seam.alarms.at(-1), Date.parse(claim.until), "the alarm is set to the end of the lease");
  assert.equal(await state(alice, task.id), "claimed");

  time.now += 30_000;
  const renewed = await claim.renew(120);
  assert.equal(board.seam.alarms.at(-1), Date.parse(renewed.until), "a renewal moves the alarm");

  time.now = Date.parse(claim.until) + 1;
  await board.backend.alarm();
  assert.equal(await state(alice, task.id), "claimed", "the lease was renewed, so the early timer ends nothing");
  time.now = Date.parse(renewed.until) + 1;
  await board.backend.alarm();
  assert.equal(await state(alice, task.id), "ready", "the lease ran out");
  assert.equal(board.seam.alarms.at(-1), null, "no timer is left");

  await assert.rejects(renewed.complete("late"), /claim_lost|claim on #\d+ is over/);
  const second = await alice.tasks.claim(task.id, { lease: 60 });
  assert.equal(second.epoch, claim.epoch + 1);
  await second.complete("done");
  assert.equal(await state(alice, task.id), "completed");
});

test("a lease that ran out is claimable at once, before the alarm is heard", async () => {
  const { time, alice } = await clocked();
  const { task } = await alice.tasks.create("dev/jobs", { text: "build it" });
  const first = await alice.tasks.claim(task.id, { lease: 30 });
  time.now = Date.parse(first.until) + 1;
  const second = await alice.tasks.claim(task.id, { lease: 30 });
  assert.equal(second.epoch, first.epoch + 1);
});

test("a scheduled message is sent on the alarm, as its creator, once", async () => {
  const { time, board, alice } = await clocked();
  const root = await alice.post("dev/jobs", { text: "a thread" });
  const schedule = await alice.schedule({ re: root.id }, { text: "later", in: "5m" });
  assert.equal(board.seam.alarms.at(-1), START + 5 * 60_000);

  await board.backend.alarm();
  assert.equal((await alice.thread(root.id)).replies.length, 0, "not due yet");

  time.now = START + 5 * 60_000 + 1;
  await board.backend.alarm();
  const { replies } = await alice.thread(root.id);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "later");
  assert.equal(replies[0].schedule?.id, schedule.id);
  const [done] = await alice.schedules({ re: root.id, all: true });
  assert.equal(done.state, "done");
  assert.equal(done.sent, 1);
  assert.equal(board.seam.alarms.at(-1), null);

  await board.backend.alarm();
  assert.equal((await alice.thread(root.id)).replies.length, 1, "hearing the alarm again sends nothing more");
});

test("a repeating schedule sends on each slot until it is out of sends", async () => {
  const { time, board, alice } = await clocked();
  const root = await alice.post("dev/jobs", { text: "a thread" });
  await alice.schedule({ re: root.id }, { text: "again", every: "1h", times: 2 });
  for (const hours of [1, 2]) {
    time.now = START + hours * 3_600_000 + 1;
    await board.backend.alarm();
  }
  assert.equal((await alice.thread(root.id)).replies.length, 2);
  const [done] = await alice.schedules({ re: root.id, all: true });
  assert.equal(done.state, "done");
  assert.equal(board.seam.alarms.at(-1), null);
});

test("a schedule is ended when its thread is deleted, and one canceled sends nothing", async () => {
  const { time, board, alice } = await clocked();
  const gone = await alice.post("dev/jobs", { text: "to delete" });
  const kept = await alice.post("dev/jobs", { text: "to keep" });
  await alice.schedule({ re: gone.id }, { text: "never", in: "1m" });
  const canceled = await alice.schedule({ re: kept.id }, { text: "never either", in: "1m" });
  await alice.cancelSchedule(canceled.id);
  await alice.delete(gone.id);
  time.now = START + 61_000;
  await board.backend.alarm();
  assert.equal((await alice.thread(gone.id)).replies.length, 0);
  assert.equal((await alice.thread(kept.id)).replies.length, 0);
  const [ended] = await alice.schedules({ re: gone.id, all: true });
  assert.equal(ended.state, "canceled");
  assert.equal(ended.canceled.reason, "thread_deleted");
});

test("timers and tasks survive the object being built again over the same storage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "board-restart-"));
  dirs.push(dir);
  const file = join(dir, "board.db");
  const first = await clocked(nodeSeam(file));
  const { task } = await first.alice.tasks.create("dev/jobs", { text: "survives" });
  const claim = await first.alice.tasks.claim(task.id, { lease: 60 });
  const root = await first.alice.post("dev/jobs", { text: "a thread" });
  await first.alice.schedule({ re: root.id }, { text: "after the restart", in: "2m" });
  await first.board.close();
  first.board.seam.close();

  const second = await clocked(nodeSeam(file));
  second.board.backend.rearm();
  assert.equal(second.board.seam.alarms.at(-1), Math.min(Date.parse(claim.until), START + 120_000), "the earliest timer is found in storage");
  second.time.now = START + 121_000;
  await second.board.backend.alarm();
  assert.equal((await second.alice.thread(root.id)).replies.at(-1)?.text, "after the restart");
  assert.equal(await state(second.alice, task.id), "ready", "the lease ended while the object was away");
});

test("a batch of tasks waits on its own keys, and a retry answers the same tasks", async () => {
  const { alice } = await clocked();
  const plan = [
    { key: "fix", text: "fix it" },
    { key: "review", text: "review it", needs: [{ key: "fix" }] },
  ];
  const made = await alice.tasks.createMany("dev/jobs", plan, { id: "batch-1" });
  assert.equal(made.length, 2);
  assert.equal(await state(alice, made[0].id), "ready");
  assert.equal(await state(alice, made[1].id), "waiting");
  const again = await alice.tasks.createMany("dev/jobs", plan, { id: "batch-1" });
  assert.deepEqual(again.map((root) => root.id), made.map((root) => root.id));
  await (await alice.tasks.claim(made[0].id, { lease: 60 })).complete();
  assert.equal(await state(alice, made[1].id), "ready", "completing a task readies what waited for it");
});

test("a schedule whose creator's access cannot be read for a while is sent once it can, not ended", async () => {
  const time = { now: START };
  const outage = { down: false };
  const board = await serveBoard({
    name: "timers",
    options: { now: () => time.now },
    accessNow: (real) => async (...args) => {
      if (outage.down) throw new Error("the sign-in service is unreachable");
      return real(...args);
    },
  });
  live.push(board);
  const alice = board.as("alice");
  const root = await alice.post("dev/jobs", { text: "a thread" });
  await alice.schedule({ re: root.id }, { text: "after the outage", in: "1m" });
  outage.down = true;
  // Far more ticks than a send is given tries: an outage of the lookup is not the schedule's fault.
  for (let tick = 0; tick < 12; tick++) {
    time.now = START + 61_000 + tick * 3_600_000;
    await board.backend.alarm();
  }
  assert.equal((await alice.thread(root.id)).replies.length, 0, "nothing is sent while the access cannot be read");
  outage.down = false;
  const [waiting] = await alice.schedules({ re: root.id, all: true });
  assert.equal(waiting.state, "pending", "the schedule waits");
  time.now += 3_600_000;
  await board.backend.alarm();
  assert.equal((await alice.thread(root.id)).replies.at(-1)?.text, "after the outage");
});
