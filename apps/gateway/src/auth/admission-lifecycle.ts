// Whether a person is STILL admitted, as one lifecycle per person (the `people` row holds its state).
//
// Signing in checks every gate once (the user list, the organisation, push access to the gate
// repositories). A token then lives for days, so the answer is asked again: every gate, every
// recheck period, for every credential that stands for the person (their tokens, a pod cookie, a
// board frontend's session, the hooks they made). Without this a gate that is not the repository
// gate was never asked twice, and GitHub being unreachable was asked again on every request.
//
//   admitted   asked within the recheck period, and let in
//   stale      let in, but the answer is older than the recheck period: ask again before the next request
//   unknown    GitHub could not be asked; the last answer (let in) stands, asked again only after a
//              backoff, and not past the hard ceiling (24 h by default): then it fails closed
//   refused    a gate said no (or the ceiling passed); asked again after the period, so a person who
//              regains access is let back in without signing in again
//
// The state is DERIVED from the row (`admissionState`), so there is nothing to keep in step with the
// clock; the one write that moves it (`PeopleStore`, src/auth/people.ts) names the event and the checked
// time it was made from. The table test is test/admission-lifecycle.test.mjs.
import { defineLifecycle } from "@clankerlabs/common/core/lifecycle";

export type AdmissionState = "admitted" | "stale" | "unknown" | "refused";
export type AdmissionEvent =
  | "mint"
  | "request"
  | "expire"
  | "recheck_ok"
  | "recheck_refused"
  | "recheck_unanswered";
/** What a row says of admission. Null throughout for a token whose person has no row. */
export type AdmissionColumns = {
  access_ok: number | null;
  access_checked_at: number | null;
  access_unknown_since: number | null;
  access_retry_after: number | null;
  access_unknown_n: number | null;
};
/** What the clock says of it, for the guards below. */
interface Guards {
  readonly due: boolean;
  readonly pastCeiling: boolean;
  readonly retryDue: boolean;
}

export const admissionLifecycle = defineLifecycle<
  AdmissionState,
  AdmissionEvent,
  Guards
>({
  name: "admission",
  initial: "admitted",
  events: [
    "mint",
    "request",
    "expire",
    "recheck_ok",
    "recheck_refused",
    "recheck_unanswered",
  ],
  states: {
    admitted: {
      on: {
        // A sign-in just checked every gate.
        mint: { to: "admitted" },
        request: { to: "admitted", effects: ["allow"] },
        expire: { to: "stale" },
      },
    },
    stale: {
      on: {
        mint: { to: "admitted" },
        // One recheck, shared by every request that arrives meanwhile.
        request: { to: "stale", effects: ["recheck"] },
        recheck_ok: { to: "admitted", effects: ["record"] },
        recheck_refused: { to: "refused", effects: ["record", "deny"] },
        recheck_unanswered: { to: "unknown", effects: ["record", "backoff"] },
      },
    },
    unknown: {
      on: {
        mint: { to: "admitted" },
        request: [
          // Unreachable for too long: closed, and said so in the row.
          {
            to: "refused",
            guard: (c) => c.pastCeiling,
            effects: ["deny", "record"],
          },
          // Asked again only when the backoff is over.
          { to: "unknown", guard: (c) => c.retryDue, effects: ["recheck"] },
          { to: "unknown", effects: ["allow"] },
        ],
        expire: {
          to: "refused",
          guard: (c) => c.pastCeiling,
          effects: ["record"],
        },
        recheck_ok: { to: "admitted", effects: ["record"] },
        recheck_refused: { to: "refused", effects: ["record", "deny"] },
        recheck_unanswered: { to: "unknown", effects: ["record", "backoff"] },
      },
    },
    refused: {
      on: {
        mint: { to: "admitted" },
        request: [
          {
            to: "refused",
            guard: (c) => c.due && c.retryDue,
            effects: ["recheck"],
          },
          { to: "refused", effects: ["deny"] },
        ],
        recheck_ok: { to: "admitted", effects: ["record"] },
        recheck_refused: { to: "refused", effects: ["record"] },
        // An outage never lets a refused person in.
        recheck_unanswered: { to: "refused", effects: ["backoff"] },
      },
    },
  },
});

/**
 * The state a `people` row is in at `now`. `recheckMs` is the recheck period, `ceilingMs` how
 * long an unanswered GitHub may stand in for an answer.
 * Also returns what the guards need.
 */
export function admissionState(
  row: AdmissionColumns,
  now: number,
  { recheckMs, ceilingMs }: { recheckMs: number; ceilingMs: number },
): { state: AdmissionState; guards: Guards } {
  const checkedAt = row.access_checked_at ?? 0;
  const due = !checkedAt || now - checkedAt > recheckMs;
  const unknownSince = row.access_unknown_since ?? null;
  const guards = {
    due,
    pastCeiling: unknownSince !== null && now - unknownSince > ceilingMs,
    retryDue: row.access_retry_after == null || now >= row.access_retry_after,
  };
  if (row.access_ok === 0) return { state: "refused", guards };
  if (unknownSince !== null) return { state: "unknown", guards };
  return { state: due ? "stale" : "admitted", guards };
}
