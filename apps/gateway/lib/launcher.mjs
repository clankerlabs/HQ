// The launcher's supervision (`gateway-server serve`): one controller over workerd, driven by the
// machine in lib/launcher-machine.mjs. workerd holds the whole server, the boards included.
//
//   - it is READY when the server answers (the caller says so after /healthz does: the Worker
//     answers 200 only when the list of boards answers too);
//   - a server that never becomes ready is DEGRADED and ends the launcher non-zero, so the
//     container is restarted instead of answering 5xx for good;
//   - workerd exiting by itself ends it too, with its own code (a signal it did not get
//     from us is a failure, not a clean stop);
//   - a stop (a signal, or either of the above) is ONE orderly shutdown: workerd gets
//     SIGTERM and, if it is still there after a few seconds, SIGKILL; then the process exits.
import { launcherStep } from "./launcher-machine.mjs";

/** How long workerd may take to stop on SIGTERM before it is killed. Under a container runtime's own 10 s. */
export const STOP_TIMEOUT_MS = 5000;
/** How long the server may take to answer /healthz for the first time. */
export const START_TIMEOUT_MS = 120_000;

/** `child` is workerd's ChildProcess; `exit` ends the process (injected for tests). */
export function createLauncher({ child, exit = process.exit, log = console.error, killAfterMs = STOP_TIMEOUT_MS }) {
  let state = "STARTING";
  let stopping = null;
  let childGone = child.exitCode !== null || child.signalCode !== null;
  let onGone;
  const gone = new Promise((r) => (onGone = r));
  if (childGone) onGone();

  const step = (event) => {
    const r = launcherStep(state, event);
    if (r.ok) state = r.to;
    return r;
  };

  function stop(reason, code = 0) {
    if (stopping) {
      step("stop"); // a second signal is the same stop
      return stopping;
    }
    if (!step("stop").ok) return Promise.resolve();
    stopping = shutdown(reason, code);
    return stopping;
  }

  async function shutdown(reason, code) {
    log(`[launcher] STOPPING: ${reason}`);
    if (!childGone) {
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      const timer = setTimeout(() => {
        log(`[launcher] workerd did not stop within ${killAfterMs} ms; killing it`);
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }, killAfterMs);
      await gone;
      clearTimeout(timer);
    }
    step("exited");
    exit(code);
  }

  function degrade(reason) {
    if (!step("degraded").ok) return;
    log(`[launcher] DEGRADED: ${reason}`);
    stop(reason, 1);
  }

  child.once("exit", (code, signal) => {
    childGone = true;
    onGone();
    // Our own stop is being awaited in shutdown(); anything else is workerd dying on its own.
    if (stopping) return;
    stop(signal ? `workerd was killed by ${signal}` : `workerd exited with code ${code ?? 0}`, signal ? 1 : (code ?? 0));
  });
  // A spawn that failed never exits; a failed signal has nothing left to wait for.
  child.on("error", (e) => {
    childGone = true;
    onGone();
    stop(`could not start workerd: ${e?.message ?? e}`, 1);
  });

  return {
    get state() {
      return state;
    },
    /** The server answered: STARTING becomes READY (refused once degraded or stopping). */
    ready() {
      return step("ready").ok;
    },
    /** Something failed that the caller saw: DEGRADED, then the shutdown, non-zero. */
    degrade,
    stop,
  };
}
