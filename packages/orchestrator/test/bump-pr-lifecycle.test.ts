import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  bumpPrEffects,
  bumpPrLifecycle,
  bumpPrStateOf,
} from "../src/fleet/bump-pr-lifecycle.ts";

describe("the bump pull request lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: "no-transition" } as const;
    const pairs = expectTable(bumpPrLifecycle, {
      absent: {
        bump: {
          to: "branch_only",
          effects: ["create-branch", "write-files", "open-pull"],
        },
        // No branch, so nothing a pull request could come from.
        pull_opened: no,
        pull_closed: no,
        branch_deleted: no,
      },
      branch_only: {
        bump: {
          to: "branch_only",
          effects: ["reset-branch", "write-files", "open-pull"],
        },
        pull_opened: { to: "open" },
        pull_closed: no,
        branch_deleted: { to: "absent" },
      },
      open: {
        bump: { to: "open" },
        // GitHub refuses a second pull request from the same branch.
        pull_opened: no,
        pull_closed: { to: "branch_only" },
        branch_deleted: { to: "absent" },
      },
    });
    assert.equal(pairs, 12);
  });

  it("is derived from what GitHub shows, and an open pull request wins over its branch", () => {
    assert.equal(bumpPrStateOf({ openPull: false, branch: false }), "absent");
    assert.equal(
      bumpPrStateOf({ openPull: false, branch: true }),
      "branch_only",
    );
    assert.equal(bumpPrStateOf({ openPull: true, branch: true }), "open");
    assert.equal(bumpPrStateOf({ openPull: true, branch: false }), "open");
  });

  it("names the writes a run owes: a branch is created once and reset ever after, an open pull request gets none", () => {
    assert.deepEqual(bumpPrEffects("absent"), [
      "create-branch",
      "write-files",
      "open-pull",
    ]);
    assert.deepEqual(bumpPrEffects("branch_only"), [
      "reset-branch",
      "write-files",
      "open-pull",
    ]);
    assert.deepEqual(bumpPrEffects("open"), []);
  });
});
