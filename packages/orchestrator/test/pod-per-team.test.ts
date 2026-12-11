import { planPod, podNetContainerName, podProjectName } from "../src/plan.js";
import { acmeHost, memberFile, podRead } from "./helpers/pod-read.js";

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

    expect(acme.project).toBe("dev-alice-acme");
    expect(beta.project).toBe("dev-alice-beta");
    // the project is the record's stage, so the two records never meet
    expect(acme.project).not.toBe(beta.project);
    expect(acme.net).toBe("dev-alice-acme-net-1");
    expect(beta.net).toBe("dev-alice-beta-net-1");
    expect(acme.tailscaleHostname).toBe("dev-alice-acme");
    expect(beta.tailscaleHostname).toBe("dev-alice-beta");
    expect(acme.apex).toBe("dev-alice-acme.acme.example");
    expect(beta.apex).toBe("dev-alice-beta.acme.example");

    const containers = (p: typeof acme) => p.members.map((m) => m.container);
    expect(containers(acme)).toEqual(["dev-alice-acme-app-1"]);
    expect(containers(beta)).toEqual(["dev-alice-beta-app-1"]);

    const names = new Set(acme.hostnames);
    for (const h of beta.hostnames) expect(names.has(h)).toBe(false);
  });

  it("the team's literal does not change who the pod is for: two people in one team stay apart too", () => {
    const read = team("acme");
    expect(plan(read, "alice").project).toBe("dev-alice-acme");
    expect(plan(read, "bob").project).toBe("dev-bob-acme");
    expect(plan(read, "alice").tailscaleHostname).not.toBe(
      plan(read, "bob").tailscaleHostname,
    );
  });

  it("two fleets that keep the default templates name the same pod for the same login", () => {
    const one = plan(podRead(entries));
    const two = plan(podRead(entries));
    expect(one.project).toBe("dev-alice");
    expect(two.project).toBe(one.project);
    expect(two.net).toBe(one.net);
    expect(two.tailscaleHostname).toBe(one.tailscaleHostname);
    expect(two.apex).toBe(one.apex);
  });

  it("the project is the first label of the apex template, as the pod's record is named", () => {
    expect(podProjectName("dev-{user}-acme.{zone}", "alice")).toBe(
      "dev-alice-acme",
    );
    expect(podNetContainerName("dev-alice-acme")).toBe("dev-alice-acme-net-1");
  });
});
