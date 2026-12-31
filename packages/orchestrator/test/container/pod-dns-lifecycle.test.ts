import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { expectTable } from "@clankerlabs/common/core/lifecycle-test";
import {
  podDnsEffects,
  podDnsLifecycle,
  podDnsStateOf,
} from "../../src/container/pod-dns-lifecycle.ts";

describe("the pod DNS lifecycle: every (state, event) pair is decided", () => {
  it("decides all of them", () => {
    const no = { refused: true } as const;
    const pairs = expectTable(podDnsLifecycle, {
      published: {
        plan: [
          {
            to: "pruning",
            effects: ["write-pending-prune"],
            ctx: { departed: 2 },
          },
          { to: "published", ctx: { departed: 0 } },
        ],
        publish_ok: { to: "published" },
        publish_failed: { to: "published" },
        teardown: { to: "pruning", effects: ["write-pending-prune"] },
        removal_ok: no,
      },
      pruning: {
        plan: { to: "pruning", effects: ["write-pending-prune"] },
        publish_ok: { to: "published", effects: ["clear-pending-prune"] },
        publish_failed: { to: "pruning" },
        teardown: { to: "pruning", effects: ["write-pending-prune"] },
        removal_ok: { to: "removed", effects: ["delete-record"] },
      },
      removed: {
        plan: no,
        publish_ok: no,
        publish_failed: no,
        teardown: no,
        removal_ok: no,
      },
    });
    assert.equal(pairs, 15);
  });

  it("owes DNS exactly what the record's pending set says", () => {
    assert.equal(podDnsStateOf({ pendingPrune: 0 }), "published");
    assert.equal(podDnsStateOf({ pendingPrune: 1 }), "pruning");
    assert.deepEqual(podDnsEffects("published", "plan", { departed: 1 }), [
      "write-pending-prune",
    ]);
    assert.deepEqual(podDnsEffects("pruning", "publish_ok"), [
      "clear-pending-prune",
    ]);
  });
});
