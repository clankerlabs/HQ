import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

/**
 * `orchestrator bootstrap`: how far a team is from a running host, as one lifecycle.
 *
 * Each run OBSERVES what is true (are the files there and valid, does the store hold every
 * credential the host reads, did the person approve this exact preview, does the host exist) and
 * feeds the answers in as events in a fixed order; the lifecycle decides where that leaves the
 * team and what the run must tell the person. The only thing remembered between runs is the
 * state and the digest of the preview a person read (`.orchestrator/bootstrap/<host>.json`: names
 * and a hash, never a value), so a run that dies leaves the next one at the same place.
 *
 * - `planned`: the host file or the fleet file is missing or does not parse. Nothing else can start.
 * - `awaiting_grants`: the files are good; the store lacks credentials only a person can give
 *   (a browser approval, a key on their server, a token from a vendor's console).
 * - `ready`: every required credential is stored; no preview has been shown yet.
 * - `previewed`: the plan was shown, with its digest. An approval names that digest.
 * - `approved`: a person approved that digest. The host is created by the OWNER's run (their
 *   workflow, holding the state token), never from here; this state waits for it to appear.
 *   A changed plan (a different digest) or a credential that went missing withdraws the approval.
 * - `up`: the host exists. The end.
 */
export const bootstrapLifecycle = defineLifecycle({
  name: "bootstrap",
  initial: "planned",
  events: [
    "files_missing",
    "invalid",
    "grants_missing",
    "grants_held",
    "preview_made",
    "preview_same",
    "approval_matches",
    "approval_mismatch",
    "observed_up",
  ],
  states: {
    planned: {
      on: {
        files_missing: { to: "planned", effects: ["report-files"] },
        invalid: { to: "planned", effects: ["report-invalid"] },
        grants_missing: {
          to: "awaiting_grants",
          effects: ["report-grants"],
        },
        grants_held: { to: "ready" },
      },
    },
    awaiting_grants: {
      on: {
        files_missing: { to: "planned", effects: ["report-files"] },
        invalid: { to: "planned", effects: ["report-invalid"] },
        grants_missing: {
          to: "awaiting_grants",
          effects: ["report-grants"],
        },
        grants_held: { to: "ready" },
      },
    },
    ready: {
      on: {
        files_missing: { to: "planned", effects: ["report-files"] },
        invalid: { to: "planned", effects: ["report-invalid"] },
        grants_missing: {
          to: "awaiting_grants",
          effects: ["report-grants"],
        },
        grants_held: { to: "ready" },
        preview_made: { to: "previewed", effects: ["show-preview"] },
      },
    },
    previewed: {
      on: {
        files_missing: { to: "planned", effects: ["report-files"] },
        invalid: { to: "planned", effects: ["report-invalid"] },
        grants_missing: {
          to: "awaiting_grants",
          effects: ["report-grants"],
        },
        grants_held: { to: "previewed" },
        preview_made: { to: "previewed", effects: ["show-preview"] },
        preview_same: { to: "previewed", effects: ["show-preview"] },
        approval_matches: { to: "approved", effects: ["print-dispatch"] },
        approval_mismatch: {
          to: "previewed",
          effects: ["refuse-approval", "show-preview"],
        },
      },
    },
    approved: {
      on: {
        files_missing: { to: "planned", effects: ["report-files"] },
        invalid: { to: "planned", effects: ["report-invalid"] },
        grants_missing: {
          to: "awaiting_grants",
          effects: ["report-grants"],
        },
        grants_held: { to: "approved" },
        // The plan changed since the person read it: the approval no longer covers it.
        preview_made: {
          to: "previewed",
          effects: ["withdraw-approval", "show-preview"],
        },
        preview_same: { to: "approved", effects: ["print-dispatch"] },
        approval_matches: { to: "approved", effects: ["print-dispatch"] },
        approval_mismatch: {
          to: "approved",
          effects: ["refuse-approval", "print-dispatch"],
        },
        observed_up: { to: "up", effects: ["report-up"] },
      },
    },
    up: { terminal: true },
  },
});

export type BootstrapState = (typeof bootstrapLifecycle.stateNames)[number];
export type BootstrapEvent = (typeof bootstrapLifecycle.events)[number];
