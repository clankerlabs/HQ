import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { planPod } from "../src/plan/plan.ts";
import { podRecord } from "../src/container/pod-record.ts";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.ts";

/**
 * The pod knows which of its entries is the HQ (the one whose checkout holds the
 * fleet file, found by `fleet/hq.ts` and carried on the fleet read), so a session opens there
 * first. A fleet whose HQ is not one of its entries has no HQ in the pod, and says nothing.
 */
const entries = [
  {
    slug: "acme/api",
    text: memberFile(3000, "api"),
    ref: "main",
    sha: "a".repeat(40),
  },
  { slug: "acme/home", ref: "main", sha: "b".repeat(40) },
];
const record = (read: ReturnType<typeof podRead>) => {
  const host = acmeHost();
  const pod = planPod(read, "alice", host);
  return {
    pod,
    record: podRecord({
      pod,
      members: [],
      selectedAt: "2026-11-28T00:00:00Z",
    }),
  };
};

describe("the pod's HQ", () => {
  it("is the entry the fleet read names, at its checkout in the pod, and is kept in the record", () => {
    const { pod, record: r } = record({
      ...podRead(entries, { pod: { default: "acme/api" } }),
      hq: "acme/home",
    });
    assert.deepEqual(pod.hq, {
      slug: "acme/home",
      path: "/workspace/home",
    });
    assert.deepEqual(r.hq, { slug: "acme/home", path: "/workspace/home" });
  });

  it("is absent when the HQ is not one of the entries, and a record then carries no HQ", () => {
    const { pod, record: r } = record(
      podRead(entries, { pod: { default: "acme/api" } }),
    );
    assert.equal(pod.hq, undefined);
    assert.equal("hq" in r, false);
  });

  it("is absent when the named entry is not in the pod (a stale answer is never a path)", () => {
    const { pod } = record({
      ...podRead(entries, { pod: { default: "acme/api" } }),
      hq: "acme/not-there",
    });
    assert.equal(pod.hq, undefined);
  });
});
