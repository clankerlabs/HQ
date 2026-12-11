// The launcher's states as DATA (`gateway-server serve`, lib/launcher.mjs runs it).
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
//
// The shape is the one every machine of this repository has,
// `{ name, initial, states, events, transitions }`, so a table test enumerates every
// (state, event) pair and a pair that is not a transition is a REFUSAL with a reason,
// never a silent no-op.
export const LAUNCHER = Object.freeze({
  name: "launcher",
  initial: "STARTING",
  states: Object.freeze(["STARTING", "READY", "DEGRADED", "STOPPING", "STOPPED"]),
  // ready: the server answered. degraded: it did not become ready. stop: a signal or a fatal condition.
  // exited: the shutdown finished its work.
  events: Object.freeze(["ready", "degraded", "stop", "exited"]),
  transitions: Object.freeze({
    STARTING: { ready: { to: "READY" }, degraded: { to: "DEGRADED" }, stop: { to: "STOPPING" } },
    READY: { ready: { to: "READY" }, degraded: { to: "DEGRADED" }, stop: { to: "STOPPING" } },
    // No `ready` out of DEGRADED: the launcher exits instead of waiting to recover.
    DEGRADED: { degraded: { to: "DEGRADED" }, stop: { to: "STOPPING" } },
    // A second signal while stopping is the same stop.
    STOPPING: { stop: { to: "STOPPING" }, exited: { to: "STOPPED" } },
    STOPPED: {},
  }),
});

/** The one way to move: `{ ok: true, to }`, or `{ ok: false, reason }` naming the pair. */
export function launcherStep(state, event) {
  const t = LAUNCHER.transitions[state]?.[event];
  return t ? { ok: true, to: t.to } : { ok: false, reason: `a ${state} launcher cannot take the event ${event}` };
}
