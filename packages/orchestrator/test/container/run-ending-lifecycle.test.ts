import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  runEnding,
  runStreamLifecycle,
  runStreamNext,
  type RunFacts,
} from "../../src/container/run-ending-lifecycle.ts";

describe("the pod run stream lifecycle: every (phase, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: true } as const;
    const pairs = expectTable(runStreamLifecycle, {
      run: {
        exit: { to: "after" },
        // Only the script's own markers after the exit begin a payload.
        payload_begin: no,
        payload_end: no,
      },
      after: {
        exit: { to: "after" },
        payload_begin: { to: "payload" },
        payload_end: no,
      },
      payload: {
        // A command cannot end the payload early with an exit marker of its own.
        exit: no,
        payload_begin: no,
        payload_end: { to: "after" },
      },
    });
    assert.equal(pairs, 9);
  });
});

describe("what a person sees, line by line", () => {
  it("shows the command's lines and hides the script's markers, in every phase", () => {
    assert.deepEqual(runStreamNext("run", "hello"), {
      phase: "run",
      show: true,
    });
    for (const marker of [
      "::hq-run::started",
      "::hq-run::command",
      "::hq-run::alive",
      "::hq-run::stopped",
      "::hq-run::lock-timeout",
      "::hq-run::install-failed=3",
    ]) {
      assert.equal(runStreamNext("run", marker).show, false);
      assert.equal(runStreamNext("after", marker).show, false);
    }
  });

  it("the exit marker ends the run phase, and after it every marker is hidden", () => {
    assert.deepEqual(runStreamNext("run", "::hq-run::exit=2"), {
      phase: "after",
      show: false,
    });
    assert.deepEqual(runStreamNext("after", "::hq-run::exit=2"), {
      phase: "after",
      show: false,
    });
    assert.deepEqual(runStreamNext("after", "::hq-run::remove-failed"), {
      phase: "after",
      show: false,
    });
    // Before the exit a marker the script does not print while running is the command's own line.
    assert.equal(runStreamNext("run", "::hq-run::remove-failed").show, true);
    assert.deepEqual(runStreamNext("run", "::hq-run::payload-begin"), {
      phase: "run",
      show: true,
    });
  });

  it("hides everything between the payload markers, and only payload-end leaves it", () => {
    assert.deepEqual(runStreamNext("after", "::hq-run::payload-begin"), {
      phase: "payload",
      show: false,
    });
    assert.deepEqual(runStreamNext("payload", "Zm9yZ2Vk"), {
      phase: "payload",
      show: false,
    });
    assert.deepEqual(runStreamNext("payload", "::hq-run::exit=0"), {
      phase: "payload",
      show: false,
    });
    assert.deepEqual(runStreamNext("payload", "::hq-run::payload-end"), {
      phase: "after",
      show: false,
    });
  });
});

describe("how a run ended", () => {
  const ran: RunFacts = {
    started: true,
    lockTimeout: false,
    stopped: false,
    exitCode: 0,
  };

  it("the command exited with its own code", () => {
    assert.deepEqual(runEnding(ran), { kind: "exited", code: 0 });
    assert.deepEqual(runEnding({ ...ran, exitCode: 7 }), {
      kind: "exited",
      code: 7,
    });
  });

  it("an install that failed ends it with the install's code", () => {
    assert.deepEqual(runEnding({ ...ran, exitCode: 9, installFailed: 3 }), {
      kind: "install-failed",
      code: 3,
    });
  });

  it("a lock that was never won is its own ending", () => {
    assert.deepEqual(
      runEnding({ ...ran, started: false, lockTimeout: true, exitCode: null }),
      { kind: "lock-timeout" },
    );
  });

  it("a command that never began, or whose exit was never reported, is refused as not started", () => {
    assert.deepEqual(runEnding({ ...ran, started: false }), {
      kind: "not-started",
    });
    assert.deepEqual(runEnding({ ...ran, exitCode: null }), {
      kind: "not-started",
    });
    // An install verdict without an exit is not an ending of its own.
    assert.deepEqual(runEnding({ ...ran, exitCode: null, installFailed: 3 }), {
      kind: "not-started",
    });
  });

  it("a stopped run wins over every other fact", () => {
    assert.deepEqual(
      runEnding({ ...ran, stopped: true, lockTimeout: true, installFailed: 1 }),
      { kind: "stopped" },
    );
    assert.deepEqual(runEnding({ ...ran, stopped: true }), { kind: "stopped" });
  });

  it("a lock timeout wins over a missing start and an install verdict", () => {
    assert.deepEqual(
      runEnding({
        ...ran,
        lockTimeout: true,
        started: false,
        installFailed: 2,
      }),
      { kind: "lock-timeout" },
    );
  });
});
