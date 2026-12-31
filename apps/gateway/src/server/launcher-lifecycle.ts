// The launcher's lifecycle (`gateway-server serve`, run by launcher.ts).
//
// The launcher owns one thing, workerd, which holds the whole server (the boards are Durable
// Objects of its Worker), and the container is healthy only while it answers. Its life:
//
//   STARTING  workerd is coming up; /healthz answers 503 until the server, and the list of
//             its boards, answer
//   READY     it answers
//   DEGRADED  it failed to become ready; a launcher does not limp: it goes straight on to
//             stopping, with a non-zero code, so the container is restarted instead of
//             answering 5xx
//   STOPPING  workerd is being stopped (TERM, then KILL after a timeout)
//   STOPPED   the process may exit
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export type LauncherState =
  | "STARTING"
  | "READY"
  | "DEGRADED"
  | "STOPPING"
  | "STOPPED";
/** ready: the server answered. degraded: it did not become ready. stop: a signal or a fatal condition. exited: workerd is gone. */
export type LauncherEvent = "ready" | "degraded" | "stop" | "exited";

export const launcherLifecycle = defineLifecycle<LauncherState, LauncherEvent>({
  name: "launcher",
  initial: "STARTING",
  events: ["ready", "degraded", "stop", "exited"],
  states: {
    STARTING: {
      on: {
        ready: { to: "READY" },
        degraded: { to: "DEGRADED" },
        stop: { to: "STOPPING" },
      },
    },
    READY: { on: { degraded: { to: "DEGRADED" }, stop: { to: "STOPPING" } } },
    // No `ready` out of DEGRADED: the launcher exits instead of waiting to recover.
    DEGRADED: { on: { stop: { to: "STOPPING" } } },
    // A second signal while stopping is the same stop, not another.
    STOPPING: { on: { exited: { to: "STOPPED" } } },
    STOPPED: { terminal: true },
  },
});
