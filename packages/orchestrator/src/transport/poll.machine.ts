import { defineMachine } from "../machine/machine.js";

/**
 * A wait that asks again: the ssh transport's wait for a host to answer (`waitReady`, attempts) and the
 * `kube` transport's wait for a pod's workloads (`waitReady`, a deadline). The loops differ in what
 * runs out (a count of attempts, a clock); what a probe's answer means is one table.
 *
 *   polling    asked, and the last answer did not end the wait
 *   ready      the probe answered (final)
 *   refused    the probe was refused in a way that waiting does not mend (a host key that is not the
 *              recorded one) (final)
 *   exhausted  the probe did not answer and nothing is left to wait with (final)
 *
 * `probe_failed` is the one event that depends on the budget: `more` says there is still an attempt, or
 * time, left.
 */
export interface PollBudget {
  more: boolean;
}

export const pollMachine = defineMachine<
  "polling" | "ready" | "refused" | "exhausted",
  "probe_ok" | "probe_refused" | "probe_failed",
  PollBudget
>({
  name: "transport_poll",
  initial: "polling",
  events: ["probe_ok", "probe_refused", "probe_failed"],
  states: {
    polling: {
      on: {
        probe_ok: { to: "ready" },
        probe_refused: { to: "refused" },
        probe_failed: [
          { to: "polling", guard: (c) => c.more, effects: ["wait"] },
          { to: "exhausted" },
        ],
      },
    },
    ready: { terminal: true },
    refused: { terminal: true },
    exhausted: { terminal: true },
  },
});
