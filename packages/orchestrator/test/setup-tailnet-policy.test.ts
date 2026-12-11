import {
  checkTailnetPolicy,
  renderPolicyCheck,
  renderTailnetPolicy,
  tagsOf,
  tailnetPolicyWarnings,
} from "../src/setup/tailnet-policy.js";
import { freshSpec } from "./helpers/specs.js";

const shared = freshSpec();
const split = (() => {
  const s = freshSpec();
  s.access.tailscale!.podTag = "tag:dev-pod";
  return s;
})();
const hostTag = shared.access.tailscale!.tag;

describe("setup tailnet-policy", () => {
  it("tags: pods share the host's tag unless the spec gives them their own", () => {
    expect(tagsOf(shared)).toEqual({ host: hostTag, pod: hostTag });
    expect(tagsOf(split)).toEqual({ host: hostTag, pod: "tag:dev-pod" });
    expect(() =>
      tagsOf(
        freshSpec({
          access: { provider: "ssh-direct" },
          compute: { ...shared.compute, firewall: { ssh: true, mosh: false } },
        } as never),
      ),
    ).toThrow(/does not use Tailscale access/);
  });

  it("prints the fragment: people reach pods on the ssh ports and mosh, and nothing has a pod as its source", () => {
    const text = renderTailnetPolicy(split, "2201-2210");
    expect(text).toContain(`"tag:dev-pod": ["autogroup:admin"]`);
    expect(text).toContain(`"dst": ["tag:dev-pod:22,2201-2210,60000-61000"]`);
    expect(text).toContain(`"src": ["autogroup:member"]`);
    // No rule whose source is the pod tag.
    expect(text).not.toMatch(/"src": \[[^\]]*"tag:dev-pod"/);
    // The default range, when none is given.
    expect(renderTailnetPolicy(split)).toContain("2201-2299");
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
    expect(f).toEqual([]);
    expect(renderPolicyCheck(f, split)).toContain("nothing lets");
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
    expect(pod).toHaveLength(1);
    expect(pod[0]!.why).toContain("tag:dev-pod (a pod) may open connections");
    const host = checkTailnetPolicy(
      { acls: [{ action: "accept", src: [hostTag], dst: ["*:*"] }] },
      split,
    );
    expect(host[0]!.why).toContain("(the host)");
    const wild = checkTailnetPolicy(
      { acls: [{ action: "accept", src: ["*"], dst: ["*:*"] }] },
      split,
    );
    expect(wild.length).toBeGreaterThan(0);
    expect(wild[0]!.why).toContain("a wildcard source");
    // grants are read too.
    expect(
      checkTailnetPolicy(
        { grants: [{ src: ["tag:dev-pod"], dst: ["*"], ip: ["*"] }] },
        split,
      ),
    ).toHaveLength(1);
    expect(renderPolicyCheck(pod, split)).toContain(
      "let the host or a pod start a connection",
    );
  });

  it("--check says a shared tag cannot be told apart: the host's ssh rule counts as the pods' too", () => {
    const f = checkTailnetPolicy(
      {
        acls: [{ action: "accept", src: [hostTag], dst: [`${hostTag}:22`] }],
      },
      shared,
    );
    expect(f).toHaveLength(1);
    expect(f[0]!.why).toContain("the host and the pods, which share its tag");
  });

  it("a deny rule and a rule that names neither tag are ignored", () => {
    expect(
      checkTailnetPolicy(
        {
          acls: [
            { action: "deny", src: [hostTag], dst: ["*:*"] },
            { action: "accept", src: ["group:eng"], dst: ["*:*"] },
          ],
        },
        split,
      ),
    ).toEqual([]);
  });
});

describe("validate: tailnetPolicyWarnings", () => {
  it("warns, in words with the fix, when pods share the host's tag", () => {
    const [w, ...rest] = tailnetPolicyWarnings(shared);
    expect(rest).toEqual([]);
    expect(w).toContain(`host ${shared.id}`);
    expect(w).toContain("access.tailscale.podTag is not set");
    expect(w).toContain(hostTag);
    expect(w).toContain(`setup tailnet-policy --host ${shared.id} --check`);
    expect(w).toContain("tag:dev-pod");
    expect(w).toContain("The tailnet policy");
    expect(w).not.toContain("—");
  });

  it("says nothing once pods have a tag of their own, or when the host is not on the tailnet", () => {
    expect(tailnetPolicyWarnings(split)).toEqual([]);
    expect(
      tailnetPolicyWarnings(
        freshSpec({
          access: { provider: "ssh-direct" },
          compute: { ...shared.compute, firewall: { ssh: true, mosh: false } },
        } as never),
      ),
    ).toEqual([]);
  });
});
