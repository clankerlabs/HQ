// The launcher's supervision (`gateway-server serve`): one controller over workerd, driven by the
// lifecycle in launcher-lifecycle.ts. workerd holds the whole server, the boards included.
//
//   - it is READY when the server answers (the caller says so after /healthz does: the Worker
//     answers 200 only when the list of boards answers too);
//   - a server that never becomes ready is DEGRADED and ends the launcher non-zero, so the
//     container is restarted instead of answering 5xx for good;
//   - workerd exiting by itself ends it too, with its own code (a signal it did not get
//     from us is a failure, not a clean stop);
//   - a stop (a signal, or either of the above) is ONE orderly shutdown: workerd gets
//     SIGTERM and, if it is still there after a few seconds, SIGKILL; then the process exits.
import type { ChildProcess } from "node:child_process";
import { transition } from "@clankerlabs/common/core/lifecycle";
import {
  type LauncherEvent,
  launcherLifecycle,
  type LauncherState,
} from "./launcher-lifecycle.ts";

/** How long workerd may take to stop on SIGTERM before it is killed. Under a container runtime's own 10 s. */
export const STOP_TIMEOUT_MS = 5000;
/** How long the server may take to answer /healthz for the first time. */
export const START_TIMEOUT_MS = 120_000;

interface LauncherParts {
  /** workerd. */
  readonly child: Pick<ChildProcess, "exitCode" | "signalCode" | "kill"> &
    NodeJS.EventEmitter;
  /** Ends the process. */
  readonly exit?: (code: number) => void;
  readonly log?: (line: string) => void;
  readonly killAfterMs?: number;
}
export interface Launcher {
  readonly state: LauncherState;
  /** The server answered: STARTING becomes READY. */
  ready(): void;
  /** The server did not become ready: DEGRADED, then the shutdown, non-zero. */
  degrade(reason: string): void;
  /** Stops workerd and ends the process with `code`. A stop while stopping is the one under way. */
  stop(reason: string, code: number): void;
}

export function createLauncher({
  child,
  exit = process.exit,
  log = console.error,
  killAfterMs = STOP_TIMEOUT_MS,
}: LauncherParts): Launcher {
  let state: LauncherState = launcherLifecycle.initial;
  /** Whether the lifecycle allowed `event`, and it was taken. */
  function take(event: LauncherEvent): boolean {
    const step = transition(launcherLifecycle, state, event);
    if (step.ok) state = step.state;
    return step.ok;
  }
  // A spawn that failed never exits, and has nothing left to wait for.
  const gone = new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });

  async function shutdown(code: number): Promise<void> {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    const timer = setTimeout(() => {
      log(
        `[launcher] workerd did not stop within ${killAfterMs} ms; killing it`,
      );
      child.kill("SIGKILL");
    }, killAfterMs);
    await gone;
    clearTimeout(timer);
    if (take("exited")) exit(code);
  }
  function stop(reason: string, code: number): void {
    if (!take("stop")) return;
    log(`[launcher] STOPPING: ${reason}`);
    void shutdown(code);
  }

  // Refused while stopping: then the end of workerd is what the shutdown waits for.
  child.on("exit", (code: number | null, signal: string | null) =>
    stop(
      signal
        ? `workerd was killed by ${signal}`
        : `workerd exited with code ${code ?? 0}`,
      signal ? 1 : (code ?? 0),
    ),
  );
  child.on("error", (error: Error) =>
    stop(`could not start workerd: ${error.message}`, 1),
  );

  return {
    get state() {
      return state;
    },
    ready: () => void take("ready"),
    degrade(reason) {
      if (!take("degraded")) return;
      log(`[launcher] DEGRADED: ${reason}`);
      stop(reason, 1);
    },
    stop,
  };
}
