// The admission lifecycle (src/auth/admission-lifecycle.ts): every (state, event) pair decided, with the
// context each guarded alternative needs, and the state a stored row derives.
import test from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import { expectTable } from "./kit.ts";
import {
  admissionLifecycle,
  admissionState,
} from "../src/auth/admission-lifecycle.ts";

const no = { refused: "no-transition" } as const;
const calm = { due: false, pastCeiling: false, retryDue: false };

test("admission: every pair of (state, event) is decided", () => {
  const decided = expectTable(admissionLifecycle, {
    admitted: {
      mint: { to: "admitted" },
      request: { to: "admitted", effects: ["allow"] },
      expire: { to: "stale" },
      recheck_ok: no, // nothing was asked
      recheck_refused: no,
      recheck_unanswered: no,
    },
    stale: {
      mint: { to: "admitted" },
      request: { to: "stale", effects: ["recheck"] },
      expire: no,
      recheck_ok: { to: "admitted", effects: ["record"] },
      recheck_refused: { to: "refused", effects: ["record", "deny"] },
      recheck_unanswered: { to: "unknown", effects: ["record", "backoff"] },
    },
    unknown: {
      mint: { to: "admitted" },
      request: [
        {
          to: "refused",
          effects: ["deny", "record"],
          ctx: { ...calm, pastCeiling: true, retryDue: true },
        }, // past the ceiling: closed, whatever the backoff
        {
          to: "unknown",
          effects: ["recheck"],
          ctx: { ...calm, retryDue: true },
        }, // the backoff is over: ask again
        { to: "unknown", effects: ["allow"], ctx: calm }, // the last answer stands, nothing asked
      ],
      expire: [
        {
          to: "refused",
          effects: ["record"],
          ctx: { ...calm, pastCeiling: true },
        },
        { refused: "guard-refused", ctx: calm },
      ],
      recheck_ok: { to: "admitted", effects: ["record"] },
      recheck_refused: { to: "refused", effects: ["record", "deny"] },
      recheck_unanswered: { to: "unknown", effects: ["record", "backoff"] },
    },
    refused: {
      mint: { to: "admitted" },
      request: [
        {
          to: "refused",
          effects: ["recheck"],
          ctx: { ...calm, due: true, retryDue: true },
        }, // asked again after the period: a person can come back
        { to: "refused", effects: ["deny"], ctx: { ...calm, due: true } }, // ...not while the backoff runs
        { to: "refused", effects: ["deny"], ctx: calm },
      ],
      expire: no,
      recheck_ok: { to: "admitted", effects: ["record"] },
      recheck_refused: { to: "refused", effects: ["record"] },
      recheck_unanswered: { to: "refused", effects: ["backoff"] }, // an outage never lets anyone in
    },
  });
  assert.equal(decided, 24);
});

test("admissionState: a stored row is in exactly one state at a given time", () => {
  const cfg = { recheckMs: 600_000, ceilingMs: 86_400_000 };
  const now = 10_000_000_000;
  const row = (o: Record<string, unknown>) => ({
    access_ok: 1,
    access_checked_at: now - 1000,
    access_unknown_since: null,
    access_retry_after: null,
    ...o,
  });
  assert.equal(admissionState(standIn(row({})), now, cfg).state, "admitted");
  assert.equal(
    admissionState(standIn(row({ access_checked_at: now - 600_001 })), now, cfg)
      .state,
    "stale",
  );
  assert.equal(
    admissionState(standIn(row({ access_checked_at: null })), now, cfg).state,
    "stale",
    "never asked",
  );
  assert.equal(
    admissionState(
      standIn(
        row({
          access_checked_at: now - 700_000,
          access_unknown_since: now - 1000,
        }),
      ),
      now,
      cfg,
    ).state,
    "unknown",
  );
  assert.equal(
    admissionState(standIn(row({ access_ok: 0 })), now, cfg).state,
    "refused",
  );
  assert.equal(
    admissionState(
      standIn(row({ access_ok: 0, access_unknown_since: now - 1000 })),
      now,
      cfg,
    ).state,
    "refused",
    "a refusal wins over an outage",
  );
  const long = admissionState(
    standIn(row({ access_unknown_since: now - 86_400_001 })),
    now,
    cfg,
  );
  assert.equal(long.state, "unknown");
  assert.equal(long.guards.pastCeiling, true);
  assert.equal(
    admissionState(
      standIn(
        row({
          access_unknown_since: now - 1000,
          access_retry_after: now + 5000,
        }),
      ),
      now,
      cfg,
    ).guards.retryDue,
    false,
  );
  assert.equal(
    admissionState(
      standIn(
        row({ access_unknown_since: now - 1000, access_retry_after: now - 1 }),
      ),
      now,
      cfg,
    ).guards.retryDue,
    true,
  );
});
