import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkTailnetPolicy,
  renderPolicyCheck,
  renderTailnetPolicy,
  tagsOf,
  tailnetPolicyWarnings,
} from "../src/setup/tailnet-policy.ts";
import { freshSpec } from "./helpers/specs.ts";

const shared = freshSpec();
const split = (() => {
  const s = freshSpec();
  s.access.tailscale!.podTag = "tag:dev-pod";
  return s;
})();
const hostTag = shared.access.tailscale!.tag;

describe("setup tailnet-policy", () => {
  it("tags: pods share the host's tag unless the spec gives them their own", () => {
    assert.deepEqual(tagsOf(shared), { host: hostTag, pod: hostTag });
    assert.deepEqual(tagsOf(split), { host: hostTag, pod: "tag:dev-pod" });
    assert.throws(
      () =>
        tagsOf(
          freshSpec({
            access: { provider: "none" },
            machine: {
              ...shared.machine,
              firewall: { ssh: true, mosh: false },
            },
          } as never),
        ),
      { message: /does not use Tailscale access/ },
    );
  });

  it("prints the fragment: people reach pods on the ssh ports and mosh, and nothing has a pod as its source", () => {
    const text = renderTailnetPolicy(split, "2201-2210");
    assert.ok(text.includes(`"tag:dev-pod": ["autogroup:admin"]`), text);
    assert.ok(
      text.includes(`"dst": ["tag:dev-pod:22,2201-2210,60000-61000"]`),
      text,
    );
    assert.ok(text.includes(`"src": ["autogroup:member"]`), text);
    // No rule whose source is the pod tag.
    assert.doesNotMatch(text, /"src": \[[^\]]*"tag:dev-pod"/);
    // The default range, when none is given.
    assert.ok(renderTailnetPolicy(split).includes("2201-2299"));
  });

  it("--check passes a policy where only people start connections", () => {
    const policy = {
      acls: [
        {
          action: "accept",
          src: ["autogroup:member"],
          dst: ["tag:dev-pod:22,2201-2299"],
        },
        {
          action: "accept",
          src: ["autogroup:member", hostTag],
          dst: [`${hostTag}:22`],
        },
      ],
    };
    const f = checkTailnetPolicy(policy, split);
    assert.deepEqual(f, []);
    assert.ok(renderPolicyCheck(f, split).includes("nothing lets"));
  });

  it("--check names a rule that lets a pod, the host or a wildcard start a connection", () => {
    const pod = checkTailnetPolicy(
      {
        acls: [
          {
            action: "accept",
            src: ["tag:dev-pod"],
            dst: ["autogroup:member:*"],
          },
        ],
      },
      split,
    );
    assert.equal(pod.length, 1);
    assert.ok(pod[0]!.why.includes("tag:dev-pod (a pod) may open connections"));
    const host = checkTailnetPolicy(
      { acls: [{ action: "accept", src: [hostTag], dst: ["*:*"] }] },
      split,
    );
    assert.ok(host[0]!.why.includes("(the host)"));
    const wild = checkTailnetPolicy(
      { acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }] },
      split,
    );
    assert.ok(wild.length > 0);
    assert.ok(wild[0]!.why.includes("a wildcard source"));
    // grants are read too.
    assert.equal(
      checkTailnetPolicy(
        { grants: [{ src: ["tag:dev-pod"], dst: ["*"], ip: ["*"] }] },
        split,
      ).length,
      1,
    );
    assert.ok(
      renderPolicyCheck(pod, split).includes(
        "let the host or a pod start a connection",
      ),
    );
  });

  it("--check says a shared tag cannot be told apart: the host's ssh rule counts as the pods' too", () => {
    const f = checkTailnetPolicy(
      {
        acls: [{ action: "accept", src: [hostTag], dst: [`${hostTag}:22`] }],
      },
      shared,
    );
    assert.equal(f.length, 1);
    assert.ok(f[0]!.why.includes("the host and the pods, which share its tag"));
  });

  it("a deny rule and a rule that names neither tag are ignored", () => {
    assert.deepEqual(
      checkTailnetPolicy(
        {
          acls: [
            { action: "deny", src: [hostTag], dst: ["*:*"] },
            { action: "accept", src: ["group:eng"], dst: ["*:*"] },
          ],
        },
        split,
      ),
      [],
    );
  });
});

describe("validate: tailnetPolicyWarnings", () => {
  it("warns, in words with the fix, when pods share the host's tag", () => {
    const [w, ...rest] = tailnetPolicyWarnings(shared);
    assert.deepEqual(rest, []);
    assert.ok(w?.includes(`host ${shared.id}`), w);
    assert.ok(w?.includes("access.tailscale.podTag is not set"), w);
    assert.ok(w?.includes(hostTag), w);
    assert.ok(
      w?.includes(`setup tailnet-policy --host ${shared.id} --check`),
      w,
    );
    assert.ok(w?.includes("tag:dev-pod"), w);
    assert.ok(w?.includes("The tailnet policy"), w);
    assert.ok(!w?.includes("—"), w);
  });

  it("says nothing once pods have a tag of their own, or when the host is not on the tailnet", () => {
    assert.deepEqual(tailnetPolicyWarnings(split), []);
    assert.deepEqual(
      tailnetPolicyWarnings(
        freshSpec({
          access: { provider: "none" },
          machine: { ...shared.machine, firewall: { ssh: true, mosh: false } },
        } as never),
      ),
      [],
    );
  });
});
