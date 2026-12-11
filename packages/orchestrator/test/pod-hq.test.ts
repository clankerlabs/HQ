import { planPod } from "../src/plan.js";
import { podRecord } from "../src/container/lifecycle.js";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.js";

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
    expect(pod.hq).toEqual({
      slug: "acme/home",
      path: "/workspace/home",
    });
    expect(r.hq).toEqual({ slug: "acme/home", path: "/workspace/home" });
  });

  it("is absent when the HQ is not one of the entries, and a record then carries no HQ", () => {
    const { pod, record: r } = record(
      podRead(entries, { pod: { default: "acme/api" } }),
    );
    expect(pod.hq).toBeUndefined();
    expect("hq" in r).toBe(false);
  });

  it("is absent when the named entry is not in the pod (a stale answer is never a path)", () => {
    const { pod } = record({
      ...podRead(entries, { pod: { default: "acme/api" } }),
      hq: "acme/not-there",
    });
    expect(pod.hq).toBeUndefined();
  });
});
