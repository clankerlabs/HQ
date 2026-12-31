import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * Two small lifecycles of `pod run`, both read off the one script's output (container/run.ts). The
 * script's markers are lines `::hq-run::<name>`.
 *
 * 1. THE PHASE OF THE STREAM, for what a person sees while the run streams. The command's own
 *    output comes first; the script's exit marker ends it, and after that only the script
 *    speaks: its markers are hidden, and the files coming back are base64 between two markers,
 *    never shown.
 *
 *      run      the command's own output; its lines are shown
 *      after    the exit marker was read; the script's markers are hidden
 *      payload  between `payload-begin` and `payload-end`; every line is hidden
 *
 * 2. HOW THE RUN ENDED, from what the parsed output holds. The facts (`started`, `lockTimeout`,
 *    `stopped`, `exitCode`, `installFailed`) are independent flags, and some combinations are
 *    impossible; `runEnding` is the ONE place that says what each combination means, in the order
 *    that decides it: a stopped run first, then a lock that was never won, then a command that
 *    never began, then an install that failed, else the command's own exit.
 */

const RUN_STREAM_PHASES = ["run", "after", "payload"] as const;
export type RunStreamPhase = (typeof RUN_STREAM_PHASES)[number];

const RUN_STREAM_EVENTS = ["exit", "payload_begin", "payload_end"] as const;
type RunStreamEvent = (typeof RUN_STREAM_EVENTS)[number];

export const runStreamLifecycle = defineLifecycle<
  RunStreamPhase,
  RunStreamEvent
>({
  name: "pod_run_stream",
  initial: "run",
  events: RUN_STREAM_EVENTS,
  states: {
    run: { on: { exit: { to: "after" } } },
    after: {
      on: {
        exit: { to: "after" },
        payload_begin: { to: "payload" },
      },
    },
    payload: { on: { payload_end: { to: "after" } } },
  },
});

const MARK = "::hq-run::";

/** The event a line is, when it is one of the script's markers. */
function eventOf(line: string): RunStreamEvent | undefined {
  if (/^::hq-run::exit=\d+$/.test(line)) return "exit";
  if (line === `${MARK}payload-begin`) return "payload_begin";
  if (line === `${MARK}payload-end`) return "payload_end";
  return undefined;
}

/** The markers the script prints while the command runs (hidden from the person in every phase). */
const WHILE_RUNNING = new Set([
  `${MARK}started`,
  `${MARK}command`,
  `${MARK}alive`,
  `${MARK}stopped`,
  `${MARK}lock-timeout`,
]);

/**
 * The phase after `line`, and whether a person sees it. A line that is not a marker of this
 * phase leaves the phase as it was; inside the payload every line is hidden, the markers
 * a command prints included.
 */
export function runStreamNext(
  phase: RunStreamPhase,
  line: string,
): { phase: RunStreamPhase; show: boolean } {
  const event = eventOf(line);
  const moved = event
    ? transition(runStreamLifecycle, phase, event)
    : undefined;
  const next = moved?.ok ? moved.state : phase;
  switch (phase) {
    case "payload":
      return { phase: next, show: false };
    case "run":
    case "after": {
      if (moved?.ok) return { phase: next, show: false };
      const hidden =
        WHILE_RUNNING.has(line) ||
        /^::hq-run::install-failed=\d+$/.test(line) ||
        (phase === "after" && line.startsWith(MARK));
      return { phase: next, show: !hidden };
    }
    default: {
      const unreachable: never = phase;
      throw new Error(`pod run: unhandled stream phase ${String(unreachable)}`);
    }
  }
}

/** What the parsed output of a run says (the fields `runEnding` reads). */
export interface RunFacts {
  started: boolean;
  lockTimeout: boolean;
  stopped: boolean;
  exitCode: number | null;
  /** The code of the install command that failed (the command then never ran). */
  installFailed?: number | undefined;
}

export type RunEnding =
  /** The run was stopped before it ended (a signal, a cut transport). */
  | { kind: "stopped" }
  /** Another run held the pod's lock for the whole wait; the command did not run. */
  | { kind: "lock-timeout" }
  /** The command never began, or the script never reported its exit. */
  | { kind: "not-started" }
  /** An install command failed; `code` is its exit and the command never ran. */
  | { kind: "install-failed"; code: number }
  /** The command ran and exited with `code`. */
  | { kind: "exited"; code: number };

export function runEnding(facts: RunFacts): RunEnding {
  if (facts.stopped) return { kind: "stopped" };
  if (facts.lockTimeout) return { kind: "lock-timeout" };
  if (!facts.started || facts.exitCode === null) return { kind: "not-started" };
  if (facts.installFailed !== undefined)
    return { kind: "install-failed", code: facts.installFailed };
  return { kind: "exited", code: facts.exitCode };
}
