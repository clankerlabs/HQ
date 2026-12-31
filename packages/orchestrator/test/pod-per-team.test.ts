import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  planPod,
  podNetContainerName,
  podProjectName,
} from "../src/plan/plan.ts";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.ts";

/**
 * One pod per person per team. A team is a fleet, and the pod's record is named by its
 * project, the first label of `pod.hostnames.default`. Two fleets that put the team in
 * their templates give one login two pods that share no project, container, device name
 * or public name; two fleets that keep the default templates name the same pod.
 */
const entries = [
  { slug: "acme/app", text: memberFile(3000, "app"), ref: "main" },
];

const team = (name: string) =>
  podRead(entries, {
    pod: {
      hostnames: {
        default: `dev-{user}-${name}.{zone}`,
        port: `{port}-dev-{user}-${name}.{zone}`,
      },
      tailscale: { hostname: `dev-{user}-${name}` },
    },
  });

const plan = (read: ReturnType<typeof podRead>, login = "alice") =>
  planPod(read, login, acmeHost());

describe("one pod per person per team", () => {
  it("a person in two teams gets two pods that share nothing", () => {
    const acme = plan(team("acme"));
    const beta = plan(team("beta"));

    assert.equal(acme.project, "dev-alice-acme");
    assert.equal(beta.project, "dev-alice-beta");
    // the project is the record's stage, so the two records never meet
    assert.notEqual(acme.project, beta.project);
    assert.equal(acme.net, "dev-alice-acme-net-1");
    assert.equal(beta.net, "dev-alice-beta-net-1");
    assert.equal(acme.tailscaleHostname, "dev-alice-acme");
    assert.equal(beta.tailscaleHostname, "dev-alice-beta");
    assert.equal(acme.apex, "dev-alice-acme.acme.example");
    assert.equal(beta.apex, "dev-alice-beta.acme.example");

    const containers = (p: typeof acme) => p.members.map((m) => m.container);
    assert.deepEqual(containers(acme), ["dev-alice-acme-app-1"]);
    assert.deepEqual(containers(beta), ["dev-alice-beta-app-1"]);

    const names = new Set(acme.hostnames);
    for (const h of beta.hostnames) assert.equal(names.has(h), false);
  });

  it("the team's literal does not change who the pod is for: two people in one team stay apart too", () => {
    const read = team("acme");
    assert.equal(plan(read, "alice").project, "dev-alice-acme");
    assert.equal(plan(read, "bob").project, "dev-bob-acme");
    assert.notEqual(
      plan(read, "alice").tailscaleHostname,
      plan(read, "bob").tailscaleHostname,
    );
  });

  it("two fleets that keep the default templates name the same pod for the same login", () => {
    const one = plan(podRead(entries));
    const two = plan(podRead(entries));
    assert.equal(one.project, "dev-alice");
    assert.equal(two.project, one.project);
    assert.equal(two.net, one.net);
    assert.equal(two.tailscaleHostname, one.tailscaleHostname);
    assert.equal(two.apex, one.apex);
  });

  it("the project is the first label of the apex template, as the pod's record is named", () => {
    assert.equal(
      podProjectName("dev-{user}-acme.{zone}", "alice"),
      "dev-alice-acme",
    );
    assert.equal(podNetContainerName("dev-alice-acme"), "dev-alice-acme-net-1");
  });
});
