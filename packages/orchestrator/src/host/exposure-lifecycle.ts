import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * The public TCP/22 of a host whose spec says it is closed (`access: tailscale`, no
 * `firewall.ssh: true`), as one lifecycle.
 *
 * It is DERIVED, never remembered: every verb that touches the host observes the live
 * firewall (does the public 22 answer?) and the tailnet (can this runner reach the host
 * over it?) and feeds the answer in as an event. A runner that died between `host up`'s two
 * applies leaves 22 open and nothing on disk says so; the next run still finds it, because
 * it looks.
 *
 * - `unobserved`: nothing looked yet (the initial state of a run).
 * - `closed`: 22 does not answer from the internet. The only good end.
 * - `bootstrap_open`: 22 answers and the host is reachable over the tailnet, so the closing
 *   apply is safe and is the way out (effect `apply-closing-firewall`).
 * - `open_unreachable`: 22 answers and the tailnet cannot reach the host (or the closing
 *   apply did not close it). Closing now would strand the host, leaving it open strands the
 *   exposure: the run FAILS loudly (effect `fail-loudly`) until a person fixes the path.
 */
export const exposureLifecycle = defineLifecycle({
  name: "exposure",
  initial: "unobserved",
  events: [
    "observe_closed",
    "observe_open_reachable",
    "observe_open_unreachable",
    "close_applied",
    "close_failed",
  ],
  states: {
    unobserved: {
      on: {
        observe_closed: { to: "closed" },
        observe_open_reachable: {
          to: "bootstrap_open",
          effects: ["apply-closing-firewall"],
        },
        observe_open_unreachable: {
          to: "open_unreachable",
          effects: ["fail-loudly"],
        },
      },
    },
    closed: {
      on: {
        observe_closed: { to: "closed" },
        observe_open_reachable: {
          to: "bootstrap_open",
          effects: ["apply-closing-firewall"],
        },
        observe_open_unreachable: {
          to: "open_unreachable",
          effects: ["fail-loudly"],
        },
      },
    },
    bootstrap_open: {
      on: {
        observe_closed: { to: "closed" },
        observe_open_reachable: {
          to: "bootstrap_open",
          effects: ["apply-closing-firewall"],
        },
        observe_open_unreachable: {
          to: "open_unreachable",
          effects: ["fail-loudly"],
        },
        close_applied: { to: "closed" },
        close_failed: { to: "open_unreachable", effects: ["fail-loudly"] },
      },
    },
    open_unreachable: {
      on: {
        observe_closed: { to: "closed" },
        observe_open_reachable: {
          to: "bootstrap_open",
          effects: ["apply-closing-firewall"],
        },
        observe_open_unreachable: {
          to: "open_unreachable",
          effects: ["fail-loudly"],
        },
      },
    },
  },
});

export type ExposureState = (typeof exposureLifecycle.stateNames)[number];
export type ExposureEvent = (typeof exposureLifecycle.events)[number];
