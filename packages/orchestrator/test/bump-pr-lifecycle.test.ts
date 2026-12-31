import { expectTable } from "../src/lifecycle/lifecycle-test.js";
import {
  bumpPrEffects,
  bumpPrLifecycle,
  bumpPrStateOf,
} from "../src/fleet/bump-pr-lifecycle.js";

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
    expect(pairs).toBe(12);
  });

  it("is derived from what GitHub shows, and an open pull request wins over its branch", () => {
    expect(bumpPrStateOf({ openPull: false, branch: false })).toBe("absent");
    expect(bumpPrStateOf({ openPull: false, branch: true })).toBe(
      "branch_only",
    );
    expect(bumpPrStateOf({ openPull: true, branch: true })).toBe("open");
    expect(bumpPrStateOf({ openPull: true, branch: false })).toBe("open");
  });

  it("names the writes a run owes: a branch is created once and reset ever after, an open pull request gets none", () => {
    expect(bumpPrEffects("absent")).toEqual([
      "create-branch",
      "write-files",
      "open-pull",
    ]);
    expect(bumpPrEffects("branch_only")).toEqual([
      "reset-branch",
      "write-files",
      "open-pull",
    ]);
    expect(bumpPrEffects("open")).toEqual([]);
  });
});
