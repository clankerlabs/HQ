import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  POD_GUARD_ATTEMPTS,
  PodRecordReadRefused,
  podRecordReadLifecycle,
  podRecordReadNext,
  podRecordReadStart,
  type PodRecordRead,
} from "../../src/container/pod-record-read-lifecycle.ts";

const at = (
  state: PodRecordRead["state"],
  more: Partial<PodRecordRead> = {},
): PodRecordRead => ({ ...podRecordReadStart(), state, ...more });

describe("the pod record read loop: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: true } as const;
    const pairs = expectTable(podRecordReadLifecycle, {
      reading: {
        read: [
          {
            to: "finishing-leftover",
            effects: ["finish-leftover-start"],
            ctx: { leftoverPending: true, leftoverDone: false },
          },
          {
            to: "applying",
            effects: ["plan-and-apply"],
            ctx: { leftoverPending: false },
          },
          {
            to: "applying",
            effects: ["plan-and-apply"],
            ctx: { leftoverPending: true, leftoverDone: true },
          },
        ],
        leftover_finished: no,
        applied: no,
        moved: no,
      },
      "finishing-leftover": {
        read: no,
        leftover_finished: { to: "reading", effects: ["read-again"] },
        applied: no,
        moved: no,
      },
      applying: {
        read: no,
        leftover_finished: no,
        applied: { to: "done" },
        moved: [
          { to: "exhausted", ctx: { attempt: POD_GUARD_ATTEMPTS } },
          {
            to: "reading",
            effects: ["read-again"],
            ctx: { attempt: POD_GUARD_ATTEMPTS - 1 },
          },
        ],
      },
      done: { read: no, leftover_finished: no, applied: no, moved: no },
      exhausted: { read: no, leftover_finished: no, applied: no, moved: no },
    });
    assert.equal(pairs, 20);
  });
});

describe("the loop that carries the state and its two counters", () => {
  it("a clean read goes to applying and then done on the first read", () => {
    let l = podRecordReadStart();
    assert.deepEqual(l, { state: "reading", attempt: 1, leftoverDone: false });
    l = podRecordReadNext(l, "read");
    assert.equal(l.state, "applying");
    l = podRecordReadNext(l, "applied");
    assert.deepEqual(l, { state: "done", attempt: 1, leftoverDone: false });
  });

  it("a leftover start is finished once and does not use up a read", () => {
    let l = podRecordReadNext(podRecordReadStart(), "read", {
      leftoverPending: true,
    });
    assert.equal(l.state, "finishing-leftover");
    l = podRecordReadNext(l, "leftover_finished");
    assert.deepEqual(l, { state: "reading", attempt: 1, leftoverDone: true });
    // A start still in the record is not finished a second time.
    l = podRecordReadNext(l, "read", { leftoverPending: true });
    assert.equal(l.state, "applying");
    assert.equal(l.attempt, 1);
  });

  it("a record that moved is read again, and counted", () => {
    let l = podRecordReadNext(podRecordReadStart(), "read");
    l = podRecordReadNext(l, "moved");
    assert.deepEqual(l, { state: "reading", attempt: 2, leftoverDone: false });
  });

  it("gives up after the last allowed read", () => {
    let l = podRecordReadStart();
    for (let i = 1; i < POD_GUARD_ATTEMPTS; i++) {
      l = podRecordReadNext(podRecordReadNext(l, "read"), "moved");
      assert.equal(l.state, "reading");
      assert.equal(l.attempt, i + 1);
    }
    l = podRecordReadNext(l, "read");
    l = podRecordReadNext(l, "moved");
    assert.equal(l.state, "exhausted");
    assert.equal(l.attempt, POD_GUARD_ATTEMPTS);
  });

  it("the moved reads keep the leftover mark, so a start is never finished twice", () => {
    let l = podRecordReadNext(podRecordReadStart(), "read", {
      leftoverPending: true,
    });
    l = podRecordReadNext(l, "leftover_finished");
    l = podRecordReadNext(podRecordReadNext(l, "read"), "moved");
    assert.deepEqual(l, { state: "reading", attempt: 2, leftoverDone: true });
  });

  it("refuses a pair the table does not allow and names the state", () => {
    assert.throws(
      () => podRecordReadNext(podRecordReadStart(), "applied"),
      PodRecordReadRefused,
    );
    assert.throws(() => podRecordReadNext(at("done"), "read"), {
      message: /read is not allowed while done/,
    });
    assert.throws(() => podRecordReadNext(at("exhausted"), "moved"), {
      message: /moved is not allowed while exhausted/,
    });
  });
});
