// A repository's head, as one agent sees it against the workspace's (src/client/client.ts). DATA only.
// Table: test/repo-head-lifecycle.test.ts.
//
// The workspace's head is what every agent fast-forwards to, so it only ever moves forward: an agent
// publishes the head it read from origin only when that head DESCENDS from the workspace's (or the
// workspace has none yet), and only after a fetch that worked. The relation is read afresh at every
// sync; the state remembers the last one, so a repository that is behind or diverged is reported as
// that until a sync proves otherwise, and an agent never "catches up" the workspace by publishing
// what it merely still holds.
import { defineLifecycle } from "../../../common/src/core/lifecycle.ts";

type RepoHead = "unknown" | "current" | "behind" | "diverged";
const to = (state: RepoHead, effects?: readonly "publish"[]) => ({
  to: state,
  ...(effects ? { effects } : {}),
});
/** Every state answers every observation the same way: the new reading decides. */
const observed = {
  // origin's head descends from the workspace's (or the workspace has none): publish it
  ahead: to("current", ["publish"]),
  // origin's head is the workspace's
  same: to("current"),
  // origin's head is an ancestor of the workspace's: what this agent holds is older
  behind: to("behind"),
  // neither descends from the other, or the workspace's head is not on origin at all (a force-push)
  diverged: to("diverged"),
};

export const repoHeadLifecycle = defineLifecycle({
  name: "repo_head",
  initial: "unknown",
  events: ["ahead", "same", "behind", "diverged", "fetch_failed", "moved"],
  states: {
    // Nothing read yet in this process.
    unknown: {
      on: { ...observed, fetch_failed: to("unknown"), moved: to("unknown") },
    },
    current: {
      on: { ...observed, fetch_failed: to("current"), moved: to("unknown") },
    },
    behind: {
      on: { ...observed, fetch_failed: to("behind"), moved: to("unknown") },
    },
    diverged: {
      on: { ...observed, fetch_failed: to("diverged"), moved: to("unknown") },
    },
  },
});
