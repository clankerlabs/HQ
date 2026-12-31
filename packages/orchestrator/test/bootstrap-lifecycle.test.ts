import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import { bootstrapLifecycle } from "../src/setup/bootstrap-lifecycle.ts";

/** Every (state, event) pair of the bootstrap lifecycle is decided here. */
describe("the bootstrap lifecycle", () => {
  const no = { refused: "no-transition" } as const;
  const planned = (e: string) => ({ to: "planned", effects: [e] }) as const;
  const files = planned("report-files");
  const invalid = planned("report-invalid");
  const grants = { to: "awaiting_grants", effects: ["report-grants"] } as const;
  const showPreview = { to: "previewed", effects: ["show-preview"] } as const;
  const dispatch = { to: "approved", effects: ["print-dispatch"] } as const;

  it("decides every pair", () => {
    const decided = expectTable(bootstrapLifecycle, {
      planned: {
        files_missing: files,
        invalid,
        grants_missing: grants,
        grants_held: { to: "ready" },
        // Nothing has been previewed, approved or created from here.
        preview_made: no,
        preview_same: no,
        approval_matches: no,
        approval_mismatch: no,
        observed_up: no,
      },
      awaiting_grants: {
        files_missing: files,
        invalid,
        grants_missing: grants,
        grants_held: { to: "ready" },
        preview_made: no,
        preview_same: no,
        approval_matches: no,
        approval_mismatch: no,
        observed_up: no,
      },
      ready: {
        files_missing: files,
        invalid,
        grants_missing: grants,
        grants_held: { to: "ready" },
        preview_made: showPreview,
        // `ready` records no digest, so no preview can be "the same".
        preview_same: no,
        approval_matches: no,
        approval_mismatch: no,
        observed_up: no,
      },
      previewed: {
        files_missing: files,
        invalid,
        grants_missing: grants,
        grants_held: { to: "previewed" },
        preview_made: showPreview,
        preview_same: showPreview,
        approval_matches: dispatch,
        approval_mismatch: {
          to: "previewed",
          effects: ["refuse-approval", "show-preview"],
        },
        // Nobody approved yet: a host that exists now was made outside this flow.
        observed_up: no,
      },
      approved: {
        files_missing: files,
        invalid,
        grants_missing: grants,
        grants_held: { to: "approved" },
        preview_made: {
          to: "previewed",
          effects: ["withdraw-approval", "show-preview"],
        },
        preview_same: dispatch,
        approval_matches: dispatch,
        approval_mismatch: {
          to: "approved",
          effects: ["refuse-approval", "print-dispatch"],
        },
        observed_up: { to: "up", effects: ["report-up"] },
      },
      up: {
        files_missing: no,
        invalid: no,
        grants_missing: no,
        grants_held: no,
        preview_made: no,
        preview_same: no,
        approval_matches: no,
        approval_mismatch: no,
        observed_up: no,
      },
    });
    assert.equal(decided, 54);
  });

  it("liveness: every state but the end can reach the end", () => {
    const reach = new Set<string>(["up"]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of bootstrapLifecycle.stateNames) {
        const on = bootstrapLifecycle.spec.states[s].on ?? {};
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
      [...bootstrapLifecycle.stateNames].sort(),
    );
  });
});
