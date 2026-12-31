import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * The host's own firewall table over one converge.
 *
 * A firewall edit can lock the person out of the box that holds it, so the rules
 * are loaded together with a rollback timer that deletes them after five minutes,
 * and the engine cancels the timer only after a FRESH ssh connection works. The
 * state is derived, never remembered: every converge reads what the host says
 * about the table (`unchanged`, `armed`, `removed`) and feeds it in as an event,
 * and the timer itself is the recovery for a runner that dies between the load
 * and the confirmation.
 *
 * - `unobserved`: the converge has not touched the host's firewall yet.
 * - `confirmed`: the table on the host is the one the spec implies and a fresh
 *   connection reached the host with it in force (or it was already there).
 * - `off`: the spec turns the host firewall off, and no table is loaded.
 * - `armed`: new rules are loaded and the rollback timer is running; the only
 *   way out is the confirmation (effect `confirm-fresh-connection`).
 * - `unconfirmed`: the fresh connection failed. The timer is left running so
 *   the host opens itself again, and the verb FAILS loudly (`fail-loudly`).
 */
export const hostFirewallLifecycle = defineLifecycle({
  name: "host-firewall",
  initial: "unobserved",
  events: [
    "observe_unchanged",
    "observe_loaded",
    "observe_removed",
    "confirm_ok",
    "confirm_failed",
  ],
  states: {
    unobserved: {
      on: {
        observe_unchanged: { to: "confirmed" },
        observe_loaded: { to: "armed", effects: ["confirm-fresh-connection"] },
        observe_removed: { to: "off" },
      },
    },
    confirmed: {
      on: {
        observe_unchanged: { to: "confirmed" },
        observe_loaded: { to: "armed", effects: ["confirm-fresh-connection"] },
        observe_removed: { to: "off" },
      },
    },
    off: {
      on: {
        observe_unchanged: { to: "confirmed" },
        observe_loaded: { to: "armed", effects: ["confirm-fresh-connection"] },
        observe_removed: { to: "off" },
      },
    },
    armed: {
      on: {
        confirm_ok: { to: "confirmed", effects: ["cancel-rollback"] },
        confirm_failed: { to: "unconfirmed", effects: ["fail-loudly"] },
      },
    },
    unconfirmed: {
      on: {
        observe_unchanged: { to: "confirmed" },
        observe_loaded: { to: "armed", effects: ["confirm-fresh-connection"] },
        observe_removed: { to: "off" },
      },
    },
  },
});
