// src/composer/workflow-run-lifecycle.ts -- "Run on <service>…" from a channel as ONE lifecycle.
// Its state is held ABOVE the sheet (src/composer/run-flow.ts), so
// closing the sheet, reopening it or crossing the phone/desktop breakpoint (which swaps the
// dialog for a drawer) cannot lose a run that is on its way.
//
//   idle           nothing is open
//   loading        the person's workflows are being read
//   ready          the list is here; the form is filled in; the person may run one
//   submitting     the run request is on its way: a second tap is not a second run
//   started        the service started the run but the channel could not be told
//   announced      started, and the message with its link is on the board
//   not_connected  the service is not connected (or its consent no longer allows running)
//   error          the workflows could not be read
//
// A run that fails goes back to `ready`, form intact, with its words: the person tries again,
// and a retry whose first answer never came is the SAME request (the idempotency key in
// run-flow.ts), so it cannot start two. The table is decided in workflow-run-lifecycle.test.ts.

import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/** What the guard reads: the first ask has hung for too long. */
export interface WorkflowRunContext {
  readonly stale?: boolean;
}

const reload = { to: "loading", effects: ["fetch-list"] } as const;

export const workflowRun = defineLifecycle({
  name: "workflow_run",
  initial: "idle",
  events: [
    "open",
    "listed",
    "list_failed",
    "need_connect",
    "submit",
    "invalid",
    "run_announced",
    "run_started",
    "run_failed",
    "dismiss",
  ],
  states: {
    idle: {
      on: {
        open: reload,
      },
    },
    loading: {
      on: {
        // Asked again only when the first ask has hung for too long (ctx.stale).
        open: [
          {
            ...reload,
            guard: (ctx?: WorkflowRunContext) => !!ctx && ctx.stale === true,
          },
        ],
        listed: { to: "ready" },
        list_failed: { to: "error" },
        need_connect: { to: "not_connected" },
      },
    },
    ready: {
      on: {
        open: { to: "ready" },
        submit: { to: "submitting", effects: ["post-run"] },
        invalid: { to: "ready" },
      },
    },
    submitting: {
      on: {
        open: { to: "submitting" },
        run_announced: { to: "announced", effects: ["say-started"] },
        run_started: { to: "started", effects: ["say-started-unannounced"] },
        run_failed: { to: "ready", effects: ["say-error"] },
        need_connect: { to: "not_connected" },
      },
    },
    started: {
      on: {
        open: reload,
        dismiss: { to: "idle" },
      },
    },
    announced: {
      on: {
        open: reload,
        dismiss: { to: "idle" },
      },
    },
    not_connected: {
      on: {
        open: reload,
        dismiss: { to: "idle" },
      },
    },
    error: {
      on: {
        open: reload,
        dismiss: { to: "idle" },
      },
    },
  },
});

export type WorkflowRunState = (typeof workflowRun.stateNames)[number];
