import { defineMachine } from "../machine/machine.js";

/**
 * One command run in a container over the cluster's exec socket (`run`, kube.ts), as the socket tells it:
 * a status frame (how the command ended), the socket closing, the socket failing, and the caller's
 * deadline. The first event that ends the call wins; whatever the socket says after is refused and
 * changes nothing, so the call settles once.
 *
 *   open       the command was started and has not said how it ended
 *   answered   the status frame arrived (the command's exit is known); the socket has yet to close
 *   exited     the socket closed after the status frame: the command's exit is the call's answer (final)
 *   failed     the socket closed before the command said how it ended, or failed, or the deadline passed (final)
 *
 * A socket that closes with no status frame is a failure, not an exit: the older exec protocol ends a
 * command's input by closing the connection and the answer goes with it, which the call explains.
 */
export const kubeExecMachine = defineMachine<
  "open" | "answered" | "exited" | "failed",
  "status" | "close" | "error" | "deadline"
>({
  name: "kube_exec",
  initial: "open",
  events: ["status", "close", "error", "deadline"],
  states: {
    open: {
      on: {
        status: { to: "answered" },
        close: { to: "failed" },
        error: { to: "failed" },
        deadline: { to: "failed", effects: ["close-socket"] },
      },
    },
    answered: {
      on: {
        // A second frame replaces the first: the last one is the command's.
        status: { to: "answered" },
        close: { to: "exited" },
        error: { to: "failed" },
        deadline: { to: "failed", effects: ["close-socket"] },
      },
    },
    exited: { terminal: true },
    failed: { terminal: true },
  },
});

export type KubeExecState = (typeof kubeExecMachine.stateNames)[number];
export type KubeExecEvent = (typeof kubeExecMachine.events)[number];
