import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * How ONE run of the program behind `machine.exec` ends (`spawnProgram`, exec.ts). Four things can end
 * it, and the first one wins; whatever arrives after (the pipes of a child that outlives the program, a
 * data event already queued) is refused and changes nothing.
 *
 *   running       the program was started and has not ended
 *   exited        it closed its pipes and exited, with a code (none: a signal killed it from outside)
 *   spawn-failed  it could not be started at all (no such file), with the system's words
 *   timed-out     it did not answer by its deadline and was stopped
 *   overflowed    it wrote more than an answer may be and was stopped
 *
 * `deadline` and `flood` are the two ways the engine stops the run itself: each names the effect that
 * kills the program's whole process group, so a wrapper's children are stopped with it.
 */
export const execRunLifecycle = defineLifecycle<
  "running" | "exited" | "spawn-failed" | "timed-out" | "overflowed",
  "close" | "error" | "deadline" | "flood"
>({
  name: "exec_run",
  initial: "running",
  events: ["close", "error", "deadline", "flood"],
  states: {
    running: {
      on: {
        close: { to: "exited" },
        error: { to: "spawn-failed" },
        deadline: { to: "timed-out", effects: ["kill-group"] },
        flood: { to: "overflowed", effects: ["kill-group"] },
      },
    },
    exited: { terminal: true },
    "spawn-failed": { terminal: true },
    "timed-out": { terminal: true },
    overflowed: { terminal: true },
  },
});
