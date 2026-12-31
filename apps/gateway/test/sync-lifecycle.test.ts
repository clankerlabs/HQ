// The table of `hq pod sync` as it runs on (packages/coordinator/src/repositories/sync-lifecycle.ts): every pair decided.
import test from "node:test";
import assert from "node:assert/strict";
import { syncLifecycle } from "@clankerlabs/coordinator/repositories/sync-lifecycle";
import { expectTable } from "./kit.ts";

test("sync: one at a time, and one more after it however many asked meanwhile", () => {
  const n = expectTable(syncLifecycle, {
    idle: {
      wanted: { to: "syncing", effects: ["sync"] },
      ended: { refused: true },
    },
    syncing: { wanted: { to: "stale" }, ended: { to: "idle" } },
    stale: {
      wanted: { to: "stale" },
      ended: { to: "syncing", effects: ["sync-soon"] },
    },
  });
  assert.equal(n, 3 * 2);
});
