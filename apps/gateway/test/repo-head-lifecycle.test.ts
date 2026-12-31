// The table of a repository's head (packages/coordinator/src/repositories/repo-head-lifecycle.ts): every (state, event) pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { repoHeadLifecycle } from "@clankerlabs/coordinator/repositories/repo-head-lifecycle";
import { expectTable } from "./kit.ts";

const observed = {
  ahead: { to: "current", effects: ["publish"] },
  same: { to: "current" },
  behind: { to: "behind" },
  diverged: { to: "diverged" },
};

test("repo_head: every pair is decided; only `ahead` publishes, and a fetch that failed publishes nothing", () => {
  const n = expectTable(repoHeadLifecycle, {
    unknown: {
      ...observed,
      fetch_failed: { to: "unknown" },
      moved: { to: "unknown" },
    },
    current: {
      ...observed,
      fetch_failed: { to: "current" },
      moved: { to: "unknown" },
    },
    behind: {
      ...observed,
      fetch_failed: { to: "behind" },
      moved: { to: "unknown" },
    },
    diverged: {
      ...observed,
      fetch_failed: { to: "diverged" },
      moved: { to: "unknown" },
    },
  });
  assert.equal(n, 4 * 6);
});
