// The lifecycle of one connected credential (a minted key, or an OAuth token pair): a connection
// is not a row, it is a row AND the key that row held. The row can go in one write; the key stays
// valid at the service until somebody revokes it, so "disconnected" has to mean "the row is gone
// AND the key is on its way out", and the second half must survive a restart.
//
//   absent          nothing held (or nothing left to revoke)
//   connected       a row; the key is live
//   refreshing      an OAuth token being renewed at the issuer (in flight in the Worker, not stored)
//   revoking        the row is gone; the key is in the outbox (`revocations`, tries = 0)
//   revoke_failed   the issuer did not take the revoke (`revocations`, tries > 0): still valid there,
//                   retried by the Auth object's alarm, shown to the person as `revokePending`
//
// What persists is conditional on a GENERATION (`connections.generation`, the person's connect
// version at the write that made the row what it is): a refresh that finishes after a disconnect or
// a replace finds another generation (or no row) and writes nothing. The outside effect of leaving
// `connected` is always the same: the old credential goes into the outbox IN THE SAME WRITE that
// removes or replaces it (`enqueue-revoke`).
//
// The table test is test/connection-lifecycle.test.mjs; the writes are in
// src/connect/store.ts, the single-flight refresh and the drain in src/connect/records.ts and revoke.ts.
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export const connectionLifecycle = defineLifecycle({
  name: "connection",
  initial: "absent",
  events: [
    "consent_done",
    "read_needs_refresh",
    "refresh_done",
    "refresh_failed",
    "disconnect",
    "access_refused",
    "replace",
    "revoke_done",
    "revoke_failed",
  ],
  states: {
    absent: {
      on: {
        // A new connection; a credential minted for it is stored in the same write.
        consent_done: { to: "connected" },
      },
    },
    connected: {
      on: {
        read_needs_refresh: { to: "refreshing" },
        // Consent again: ONE connection per (person, server), the earlier credential is revoked.
        replace: { to: "connected", effects: ["enqueue-revoke"] },
        disconnect: { to: "revoking", effects: ["enqueue-revoke"] },
        access_refused: { to: "revoking", effects: ["enqueue-revoke"] },
      },
    },
    refreshing: {
      on: {
        refresh_done: { to: "connected", effects: ["store-token"] },
        // The issuer refused or could not be reached: the stored token stands until it expires.
        refresh_failed: { to: "connected" },
        // Whatever moved the row meanwhile wins: the refresh then finds another generation and
        // stores nothing (and the token it was issued is revoked, it belongs to nobody).
        disconnect: { to: "revoking", effects: ["enqueue-revoke"] },
        access_refused: { to: "revoking", effects: ["enqueue-revoke"] },
        replace: { to: "connected", effects: ["enqueue-revoke"] },
      },
    },
    revoking: {
      on: {
        revoke_done: { to: "absent" },
        revoke_failed: { to: "revoke_failed", effects: ["retry-later"] },
      },
    },
    revoke_failed: {
      on: {
        revoke_done: { to: "absent" },
        revoke_failed: { to: "revoke_failed", effects: ["retry-later"] },
      },
    },
  },
});
