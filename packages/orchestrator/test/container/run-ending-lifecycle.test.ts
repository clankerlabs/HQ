import { expectTable } from "../../src/lifecycle/lifecycle-test.js";
import {
  runEnding,
  runStreamLifecycle,
  runStreamNext,
  type RunFacts,
} from "../../src/container/run-ending-lifecycle.js";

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
    expect(pairs).toBe(9);
  });
});

describe("what a person sees, line by line", () => {
  it("shows the command's lines and hides the script's markers, in every phase", () => {
    expect(runStreamNext("run", "hello")).toEqual({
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
      expect(runStreamNext("run", marker).show).toBe(false);
      expect(runStreamNext("after", marker).show).toBe(false);
    }
  });

  it("the exit marker ends the run phase, and after it every marker is hidden", () => {
    expect(runStreamNext("run", "::hq-run::exit=2")).toEqual({
      phase: "after",
      show: false,
    });
    expect(runStreamNext("after", "::hq-run::exit=2")).toEqual({
      phase: "after",
      show: false,
    });
    expect(runStreamNext("after", "::hq-run::remove-failed")).toEqual({
      phase: "after",
      show: false,
    });
    // Before the exit a marker the script does not print while running is the command's own line.
    expect(runStreamNext("run", "::hq-run::remove-failed").show).toBe(true);
    expect(runStreamNext("run", "::hq-run::payload-begin")).toEqual({
      phase: "run",
      show: true,
    });
  });

  it("hides everything between the payload markers, and only payload-end leaves it", () => {
    expect(runStreamNext("after", "::hq-run::payload-begin")).toEqual({
      phase: "payload",
      show: false,
    });
    expect(runStreamNext("payload", "Zm9yZ2Vk")).toEqual({
      phase: "payload",
      show: false,
    });
    expect(runStreamNext("payload", "::hq-run::exit=0")).toEqual({
      phase: "payload",
      show: false,
    });
    expect(runStreamNext("payload", "::hq-run::payload-end")).toEqual({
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
    expect(runEnding(ran)).toEqual({ kind: "exited", code: 0 });
    expect(runEnding({ ...ran, exitCode: 7 })).toEqual({
      kind: "exited",
      code: 7,
    });
  });

  it("an install that failed ends it with the install's code", () => {
    expect(runEnding({ ...ran, exitCode: 9, installFailed: 3 })).toEqual({
      kind: "install-failed",
      code: 3,
    });
  });

  it("a lock that was never won is its own ending", () => {
    expect(
      runEnding({ ...ran, started: false, lockTimeout: true, exitCode: null }),
    ).toEqual({ kind: "lock-timeout" });
  });

  it("a command that never began, or whose exit was never reported, is refused as not started", () => {
    expect(runEnding({ ...ran, started: false })).toEqual({
      kind: "not-started",
    });
    expect(runEnding({ ...ran, exitCode: null })).toEqual({
      kind: "not-started",
    });
    // An install verdict without an exit is not an ending of its own.
    expect(runEnding({ ...ran, exitCode: null, installFailed: 3 })).toEqual({
      kind: "not-started",
    });
  });

  it("a stopped run wins over every other fact", () => {
    expect(
      runEnding({ ...ran, stopped: true, lockTimeout: true, installFailed: 1 }),
    ).toEqual({ kind: "stopped" });
    expect(runEnding({ ...ran, stopped: true })).toEqual({ kind: "stopped" });
  });

  it("a lock timeout wins over a missing start and an install verdict", () => {
    expect(
      runEnding({
        ...ran,
        lockTimeout: true,
        started: false,
        installFailed: 2,
      }),
    ).toEqual({ kind: "lock-timeout" });
  });
});
