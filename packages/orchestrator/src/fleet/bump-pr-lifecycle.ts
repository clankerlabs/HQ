import {
  defineLifecycle,
  transition,
} from "@clankerlabs/common/core/lifecycle";

/**
 * The bump's branch and pull request in ONE repository, as one lifecycle.
 *
 * It is OBSERVED, never remembered: every run asks GitHub (is there an open pull request from
 * the branch? does the branch exist?) and starts from what it finds. A run that died between
 * creating the branch and opening the pull request leaves a branch and nothing else, and
 * nothing on the runner says so; the next run still finds it, because it looks.
 *
 *   absent       no branch and no pull request: nothing was started
 *   branch_only  the branch is there and no open pull request is: a run died after it created
 *                the branch, or its pull request was closed unmerged. The branch is the recorded
 *                intent; the next run resets it to the base and finishes
 *   open         an open pull request from the branch: nothing to write
 *
 * `bump` is a run that wants the pull request. Its effects are the run's writes, in order; a
 * failure on any of them leaves `branch_only`, which the next run resumes. `pull_closed` and
 * `branch_deleted` are what people and GitHub do between runs (a pull request closed or merged,
 * a branch deleted): no run sends them, the next observation shows them.
 */
export const bumpPrLifecycle = defineLifecycle({
  name: "bump_pr",
  initial: "absent",
  events: ["bump", "pull_opened", "pull_closed", "branch_deleted"],
  states: {
    absent: {
      on: {
        bump: {
          to: "branch_only",
          effects: ["create-branch", "write-files", "open-pull"],
        },
      },
    },
    branch_only: {
      on: {
        // The branch may hold half the files, on a base that has moved since: start it again.
        bump: {
          to: "branch_only",
          effects: ["reset-branch", "write-files", "open-pull"],
        },
        pull_opened: { to: "open" },
        branch_deleted: { to: "absent" },
      },
    },
    open: {
      on: {
        // One pull request per branch: a second run adds nothing to it.
        bump: { to: "open" },
        pull_closed: { to: "branch_only" },
        // GitHub closes a pull request whose branch is deleted.
        branch_deleted: { to: "absent" },
      },
    },
  },
});

export type BumpPrState = "absent" | "branch_only" | "open";

export type BumpPrEffect =
  | "create-branch"
  | "reset-branch"
  | "write-files"
  | "open-pull";

/** The state GitHub shows: an open pull request wins over the branch it came from. */
export function bumpPrStateOf(seen: {
  openPull: boolean;
  branch: boolean;
}): BumpPrState {
  return seen.openPull ? "open" : seen.branch ? "branch_only" : "absent";
}

/** The writes a run owes in `state`, in order (none when the pull request is open). */
export function bumpPrEffects(state: BumpPrState): readonly BumpPrEffect[] {
  const r = transition(bumpPrLifecycle, state, "bump");
  return r.ok ? (r.effects as readonly BumpPrEffect[]) : [];
}
