import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { hostMoveLifecycle } from "../src/host/move-lifecycle.ts";

/** Every (state, event) pair of the host move lifecycle is decided here. */
describe("the host move lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const stay = (to: string, ...effects: string[]) =>
    ({ to, ...(effects.length ? { effects } : {}) }) as const;

  it("decides every pair", () => {
    const decided = expectTable(hostMoveLifecycle, {
      planned: {
        refused: stay("planned", "report-refusals"),
        target_ready: stay("target_up", "secrets-copied", "target-up"),
        froze: no,
        copied: no,
        cut_over: no,
        verified: no,
        mismatch: no,
        // Nothing was stopped yet: there is nothing to start.
        unfroze: no,
      },
      target_up: {
        refused: stay("target_up", "report-refusals"),
        target_ready: stay("target_up"),
        froze: stay("frozen", "source-stopped"),
        copied: no,
        cut_over: no,
        verified: no,
        mismatch: no,
        // A freeze that died partway left some containers stopped.
        unfroze: stay("target_up", "source-started"),
      },
      frozen: {
        refused: stay("frozen", "report-refusals"),
        target_ready: no,
        froze: stay("frozen", "source-stopped"),
        copied: stay("copied", "data-copied"),
        cut_over: no,
        verified: no,
        mismatch: stay("frozen", "report-mismatch"),
        unfroze: stay("target_up", "source-started"),
      },
      copied: {
        refused: stay("copied", "report-refusals"),
        target_ready: no,
        froze: no,
        copied: stay("copied"),
        cut_over: stay("cut_over", "pods-provisioned"),
        verified: no,
        mismatch: no,
        unfroze: stay("target_up", "source-started"),
      },
      cut_over: {
        refused: stay("cut_over", "report-refusals"),
        target_ready: no,
        froze: no,
        copied: no,
        cut_over: stay("cut_over", "pods-provisioned"),
        verified: stay("verified", "print-handover"),
        mismatch: stay("cut_over", "report-mismatch"),
        unfroze: stay("cut_over", "source-started", "warn-both-up"),
      },
      verified: {
        refused: no,
        target_ready: no,
        froze: no,
        copied: no,
        cut_over: no,
        verified: no,
        mismatch: no,
        unfroze: no,
      },
    });
    assert.equal(decided, 48);
  });

  it("liveness: every state but the end can reach the end", () => {
    const reach = new Set<string>(["verified"]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of hostMoveLifecycle.stateNames) {
        const on = hostMoveLifecycle.spec.states[s].on ?? {};
        for (const t of Object.values(on)) {
          const to = (Array.isArray(t) ? t[0] : t)?.to;
          if (to && reach.has(to) && !reach.has(s)) {
            reach.add(s);
            grew = true;
          }
        }
      }
    }
    assert.deepEqual(
      [...reach].sort(),
      [...hostMoveLifecycle.stateNames].sort(),
    );
  });
});
