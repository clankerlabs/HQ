import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * `host up`, from the first refusal to a host that is up, as one lifecycle. It owns the order the safety
 * of the verb rests on: the expiry is armed BEFORE anything is created; the server's host key intent is
 * recorded before the apply that can replace the server; a host the runner cannot reach over the tailnet
 * gets TWO applies (22 open for the one converge that joins it, then the committed spec that closes it),
 * and the closing apply comes only after a converge and a look from the tailnet that found the host.
 * Port 22's own life is `exposure-lifecycle.ts` and the recorded key's is `host-key-lifecycle.ts`; this is
 * the verb's.
 *
 * The state is the step the run has reached; each step is begun by the event that names it, and a step
 * that throws ends the verb.
 *
 * - `requested` ... `opened`: the refusals passed (`checked`); the expiry of an ephemeral host is armed
 *   (`armed`, or nothing to arm); the host's own key pair exists (`keyed`); the stack is open with its
 *   lock and the machine, if the program made one in this call, is known (`opened`).
 * - `direct`: the runner reaches the host over the tailnet, or the spec keeps 22 open: one apply is
 *   enough (`applied`), then the converge (`converged`), then the cloud's firewall is given its time
 *   (`settle`, ending `up`).
 * - `bootstrapping`: the host is new, or the tailnet path is broken, and the spec closes 22. The first
 *   apply opens 22 (`boot_applied`), the converge joins the host to the tailnet (`boot_converged`), and
 *   the runner looks for it over the tailnet (`probed`).
 * - `stranded`: the look did not find it. 22 stays open and the verb fails; closing now would leave a
 *   host nothing can manage.
 * - `closing`, `closed`: the look found it, so the committed spec is applied and 22 closes; the cloud's
 *   firewall is given its time (`settle`, ending `up`).
 * - `up`: the host is up.
 */
export const hostUpLifecycle = defineLifecycle<
  | "requested"
  | "checked"
  | "armed"
  | "keyed"
  | "opened"
  | "direct"
  | "applied"
  | "converged"
  | "bootstrapping"
  | "boot_applied"
  | "boot_converged"
  | "probed"
  | "stranded"
  | "closing"
  | "closed"
  | "up",
  | "check"
  | "arm"
  | "key"
  | "open"
  | "direct"
  | "bootstrap"
  | "apply"
  | "converge"
  | "probe"
  | "strand"
  | "close"
  | "settle"
>({
  name: "host_up",
  initial: "requested",
  events: [
    "check",
    "arm",
    "key",
    "open",
    "direct",
    "bootstrap",
    "apply",
    "converge",
    "probe",
    "strand",
    "close",
    "settle",
  ],
  states: {
    requested: { on: { check: { to: "checked" } } },
    checked: { on: { arm: { to: "armed", effects: ["arm-expiry"] } } },
    armed: { on: { key: { to: "keyed", effects: ["ensure-keypair"] } } },
    keyed: { on: { open: { to: "opened", effects: ["open-stack"] } } },
    opened: {
      on: {
        direct: { to: "direct" },
        bootstrap: { to: "bootstrapping", effects: ["open-bootstrap-stack"] },
      },
    },
    direct: { on: { apply: { to: "applied", effects: ["apply-spec"] } } },
    applied: {
      on: { converge: { to: "converged", effects: ["converge-host"] } },
    },
    converged: {
      on: { settle: { to: "up", effects: ["settle-exposure"] } },
    },
    bootstrapping: {
      on: { apply: { to: "boot_applied", effects: ["apply-open-firewall"] } },
    },
    boot_applied: {
      on: { converge: { to: "boot_converged", effects: ["converge-host"] } },
    },
    boot_converged: {
      on: { probe: { to: "probed", effects: ["look-over-tailnet"] } },
    },
    probed: {
      on: {
        strand: { to: "stranded", effects: ["leave-22-open", "fail-loudly"] },
        close: { to: "closing", effects: ["open-closing-stack"] },
      },
    },
    stranded: { terminal: true },
    closing: {
      on: { apply: { to: "closed", effects: ["apply-closing-firewall"] } },
    },
    closed: {
      on: { settle: { to: "up", effects: ["settle-exposure"] } },
    },
    up: { terminal: true },
  },
});

export type HostUpEvent = (typeof hostUpLifecycle.events)[number];
