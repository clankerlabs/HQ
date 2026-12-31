// The task lifecycle (src/board/task-lifecycle.ts): every (state, event) pair decided, and the reducer of
// src/board/model.ts agrees with it on every pair (it takes its moves from the table).
import test from "node:test";
import assert from "node:assert/strict";
import { transition } from "@clankerlabs/common/core/lifecycle";
import { expectTable } from "./kit.ts";
import { taskLifecycle } from "../src/board/task-lifecycle.ts";

const no = { refused: "no-transition" } as const;
const needing = { ctx: { needs: 2 } };
const free = { ctx: { needs: 0 } };

test("task: every pair of (state, event) is decided", () => {
  const decided = expectTable(taskLifecycle, {
    // Waits for tasks that have not completed.
    waiting: {
      needs_changed: [
        { ...needing, to: "waiting", effects: ["set-needs"] },
        { ...free, to: "ready", effects: ["set-needs"] },
      ],
      ready: { to: "ready" }, // the last task it waited for completed
      claim: no, // a waiting task is not claimable
      renew: no,
      release: no,
      expire: no,
      complete: no,
      fail: no,
      block: { to: "blocked", effects: ["hold"] },
      unblock: no, // nothing holds it
      cancel: { to: "canceled", effects: ["end"] },
      reopen: no, // only a failed task reopens
    },
    // Claimable now.
    ready: {
      needs_changed: [
        { ...needing, to: "waiting", effects: ["set-needs"] },
        { ...free, to: "ready", effects: ["set-needs"] },
      ],
      ready: no, // already is
      claim: { to: "claimed", effects: ["take-claim"] },
      renew: no, // a claim's write needs the claim
      release: no,
      expire: no,
      complete: no,
      fail: no,
      block: { to: "blocked", effects: ["hold"] },
      unblock: no,
      cancel: { to: "canceled", effects: ["end"] },
      reopen: no,
    },
    // Held by a claim until its lease ends: what it needs does not change under a claim.
    claimed: {
      needs_changed: no,
      ready: no,
      claim: no, // another claim waits for the lease to end (the reducer's `expired` comes first)
      renew: { to: "claimed", effects: ["extend-lease"] },
      release: { to: "ready", effects: ["drop-claim"] },
      expire: { to: "ready", effects: ["drop-claim"] },
      complete: { to: "completed", effects: ["drop-claim", "store-result"] },
      fail: { to: "failed", effects: ["drop-claim", "store-reason"] },
      block: { to: "blocked", effects: ["drop-claim", "hold"] },
      unblock: no,
      cancel: { to: "canceled", effects: ["drop-claim", "end"] },
      reopen: no,
    },
    // Held for a person.
    blocked: {
      needs_changed: { to: "blocked", effects: ["set-needs"] },
      ready: no, // a hold outranks the last need completing
      claim: no,
      renew: no,
      release: no,
      expire: no,
      complete: no,
      fail: no,
      block: no, // held already
      unblock: [
        { ...needing, to: "waiting", effects: ["lift-hold"] },
        { ...free, to: "ready", effects: ["lift-hold"] },
      ],
      cancel: { to: "canceled", effects: ["end"] },
      reopen: no,
    },
    // Done, for good.
    completed: {
      needs_changed: no,
      ready: no,
      claim: no,
      renew: no,
      release: no,
      expire: no,
      complete: no,
      fail: no,
      block: no,
      unblock: no,
      cancel: no,
      reopen: no,
    },
    // Ended by a claim with a reason: its owner can reopen it, or cancel it.
    failed: {
      needs_changed: no,
      ready: no,
      claim: no,
      renew: no,
      release: no,
      expire: no,
      complete: no,
      fail: no,
      block: no,
      unblock: no,
      cancel: { to: "canceled", effects: ["end"] },
      reopen: { to: "ready", effects: ["clear-reason"] },
    },
    // Ended by its owner, for good.
    canceled: {
      needs_changed: no,
      ready: no,
      claim: no,
      renew: no,
      release: no,
      expire: no,
      complete: no,
      fail: no,
      block: no,
      unblock: no,
      cancel: no,
      reopen: no,
    },
  });
  assert.equal(decided, 84);
  assert.deepEqual([...taskLifecycle.terminalStates].sort(), [
    "canceled",
    "completed",
  ]);
});

// ---- the reducer agrees with the table on every pair -----------------------------------------------

import { TASK_EVENTS, foldTask } from "../src/board/model.ts";
import { standIn } from "@clankerlabs/common/testing";

const typeOf = (name: string) =>
  Object.entries(TASK_EVENTS).find(([, event]) => event === name)?.[0];

/** A task in `state`, as the reducer holds it (a claim of epoch 1 while it is claimed). */
const taskIn = (state: string, needs: number[]) => ({
  state,
  owner: "p:o",
  by: "a:o",
  for: null,
  needs: [...needs],
  epoch: 1,
  claim:
    state === "claimed"
      ? { actor: "a:c", until: "2030-01-01T00:00:00.000Z", token: "h" }
      : null,
  blocked: state === "blocked" ? { kind: null, reason: "r" } : null,
  result: null,
  reason: null,
});
const by = { actor: "a:c", principal: "p:c" };
/** The event of each name, as a claim of epoch 1 (or the next epoch for a claim) writes it. */
const eventOf = (name: string, needs: number[]) => ({
  type: typeOf(name),
  payload: {
    id: 1,
    thread: 1,
    epoch: name === "claim" ? 2 : 1,
    by,
    until: "2031-01-01T00:00:00.000Z",
    token: "h2",
    needs,
    result: "done",
    reason: "why",
    kind: null,
  },
});

test("task: the reducer takes every pair the way the table says", () => {
  for (const state of taskLifecycle.stateNames) {
    for (const name of taskLifecycle.events) {
      for (const needs of [[], [7, 8]]) {
        const before = taskIn(state, name === "needs_changed" ? [9] : needs);
        const folded = structuredClone(before);
        const changed = foldTask(
          standIn(folded),
          standIn(eventOf(name, needs)),
        );
        const moved =
          taskLifecycle.spec.states[state].on?.[name] === undefined
            ? { ok: false }
            : transition(taskLifecycle, state, name, {
                needs: (name === "needs_changed" ? needs : before.needs).length,
              });
        const at = `${state} on ${name} (needs ${needs.length})`;
        assert.equal(changed, moved.ok, `${at}: whether it moves`);
        if (moved.ok)
          assert.equal(
            folded.state,
            (moved as { state?: string }).state,
            `${at}: where it goes`,
          );
        else
          assert.deepEqual(
            folded,
            before,
            `${at}: a refused event changes nothing`,
          );
      }
    }
  }
});

test("task: a claim's own writes hold only while its epoch does, and a claim takes only the next one", () => {
  for (const name of ["renew", "release", "expire", "complete", "fail"]) {
    const stale = taskIn("claimed", []);
    assert.equal(
      foldTask(
        standIn(stale),
        standIn({
          type: typeOf(name),
          payload: { ...eventOf(name, []).payload, epoch: 0 },
        }),
      ),
      false,
      `${name} by an older claim`,
    );
    assert.equal(stale.state, "claimed");
  }
  const claimed = taskIn("ready", []);
  assert.equal(
    foldTask(
      standIn(claimed),
      standIn({
        type: "task.claimed",
        payload: { ...eventOf("claim", []).payload, epoch: 1 },
      }),
    ),
    false,
    "a claim of the same epoch",
  );
  assert.equal(foldTask(standIn(claimed), standIn(eventOf("claim", []))), true);
  assert.equal(claimed.epoch, 2);
});

test("task: what each move carries is kept", () => {
  const done = taskIn("claimed", []);
  foldTask(standIn(done), standIn(eventOf("complete", [])));
  assert.deepEqual(
    [done.state, done.claim, done.result],
    ["completed", null, "done"],
  );
  const failed = taskIn("claimed", []);
  foldTask(standIn(failed), standIn(eventOf("fail", [])));
  assert.deepEqual(
    [failed.state, failed.claim, failed.reason],
    ["failed", null, "why"],
  );
  foldTask(standIn(failed), standIn(eventOf("reopen", [])));
  assert.deepEqual([failed.state, failed.reason], ["ready", null]);
  const held = taskIn("claimed", []);
  foldTask(
    standIn(held),
    standIn({
      type: "task.blocked",
      payload: {
        ...eventOf("block", []).payload,
        kind: "permission",
        reason: "ask",
      },
    }),
  );
  assert.deepEqual(
    [held.state, held.claim, held.blocked],
    ["blocked", null, { kind: "permission", reason: "ask" }],
  );
  foldTask(standIn(held), standIn(eventOf("unblock", [])));
  assert.deepEqual([held.state, held.blocked], ["ready", null]);
  const waiting = taskIn("ready", []);
  foldTask(standIn(waiting), standIn(eventOf("needs_changed", [7])));
  assert.deepEqual([waiting.state, waiting.needs], ["waiting", [7]]);
  const canceled = taskIn("blocked", []);
  foldTask(standIn(canceled), standIn(eventOf("cancel", [])));
  assert.deepEqual(
    [canceled.state, canceled.blocked, canceled.reason],
    ["canceled", null, "why"],
  );
});

test("task: every event of the log that moves a task has a lifecycle event, and every lifecycle event a log event", () => {
  assert.deepEqual(
    Object.values(TASK_EVENTS).sort(),
    [...taskLifecycle.events].sort(),
  );
});
