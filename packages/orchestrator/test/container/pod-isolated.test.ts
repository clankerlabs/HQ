import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertParts } from "@clankerlabs/common/testing";
import * as yaml from "yaml";
import { planPod } from "../../src/plan/plan.ts";
import {
  podComposeDocument,
  renderPodCompose,
  type PodComposeInput,
} from "../helpers/compose.ts";
import {
  egressIsolatedIp,
  EGRESS_OUT_NETWORK,
  ISOLATED_MEMBERS_MAX,
  podEgress,
} from "../../src/container/egress.ts";
import { renderNetEnvFile } from "../../src/container/env.ts";
import { podPaths } from "../../src/container/layout.ts";
import { renderMemberRoutes } from "../../src/container/routes.ts";
import {
  postureProbeScript,
  parsePostureProbe,
  memberPortProbeScript,
} from "../../src/container/pod-probes.ts";
import {
  traefikJoinScript,
  traefikLeaveScript,
} from "../../src/container/host-scripts.ts";
import { renderPodOnboarding } from "../../src/container/summary.ts";
import { fleetCrossCheck } from "../../src/validate/validate.ts";
import { FleetSchema } from "../../src/schema/fleet.ts";
import type { FleetRead } from "../../src/fleet/read.ts";
import { acmeHost, memberFile, podRead } from "../helpers/pod-read.ts";
import { provisionPod } from "../../src/container/pod-provision.ts";
import { teardownPod } from "../../src/container/pod-teardown.ts";
import {
  containerFake,
  defaultPodEntries,
  findScript,
  heredocFile,
  podInputFor,
} from "./helpers.ts";

/**
 * `repos[].pod.isolated` (docs/fleet.md): a member in
 * its OWN network namespace. Its only exit is the pod's egress proxy, so the
 * pod's egress network is `internal` while it sits there and the proxy takes
 * a second, outbound-only network. Every refusal below sits beside a
 * positive control.
 */
const GOLDEN_DIR = path.join(import.meta.dirname, "..", "fixtures", "golden");

/** The proxy on, with one allowed name: an isolated member has no other way out. */
const PROXY_ON = {
  egress: { proxy: { enabled: true, allow: ["registry.example.test"] } },
};

const web = (extra: Record<string, unknown> = {}) =>
  memberFile(
    3000,
    "web",
    {},
    {
      ...PROXY_ON,
      ports: { web: { public: true, default: true, auth: "none" } },
      ...extra,
    },
  );
const lab = (
  extra: Record<string, unknown> = {},
  file: Record<string, unknown> = {},
) =>
  memberFile(
    4321,
    "lab",
    {
      forwardPorts: [4321, 4400],
      portsAttributes: { "4321": { label: "lab" }, "4400": { label: "docs" } },
      ...file,
    },
    {
      ...PROXY_ON,
      ports: {
        lab: { public: true, default: true, auth: "none" },
        docs: { public: true, auth: "none" },
      },
      ...extra,
    },
  );

function isolatedPod(
  opts: { runtime?: string; lab?: string; web?: string } = {},
): {
  read: FleetRead;
  input: PodComposeInput;
} {
  const read = podRead(
    [
      { slug: "acme/web", text: opts.web ?? web() },
      { slug: "acme/lab", text: opts.lab ?? lab(), isolated: true },
      { slug: "acme/notes" },
    ],
    { pod: { default: "acme/web" } },
  );
  const spec = acmeHost();
  const pod = planPod(read, "alice", spec);
  const paths = podPaths(spec, pod.project);
  const members = pod.members.map((m) => {
    const r = read.repos.find((x) => x.slug === m.slug)!;
    if (r.kind !== "container" || r.devcontainer.status !== "resolved")
      throw new Error(`fixture member ${m.slug} did not resolve`);
    return {
      member: m,
      manifest: r.devcontainer.manifest,
      paths: paths.member(m.service),
      reservedNames: [
        "FACTORY_USER",
        "FACTORY_BROKER_SECRET",
        "FACTORY_POD_ROLE",
        "FACTORY_POD_FILE",
        "FACTORY_SSH_PORT",
      ],
      ...(opts.runtime && m.netns === "isolated"
        ? { runtime: opts.runtime }
        : {}),
    };
  });
  const input: PodComposeInput = {
    pod,
    paths,
    netEnvNames: ["FACTORY_USER"],
    members,
    egress: podEgress(
      pod.project,
      members.map((m) => m.manifest),
      { slot: 7 },
    ),
  };
  return { read, input };
}

type Doc = {
  services: Record<string, Record<string, unknown>>;
  networks: Record<string, Record<string, unknown>>;
};

describe("the fleet file: `repos[].pod.isolated`", () => {
  const base = (repo: string, extra = "") => `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/web
${extra}repos:
  - url: acme/web
    ref: main
    access: { github: { org: acme } }
${repo}`;
  const entry = (pod: string, more = "") => `  - url: acme/lab
    ref: main
${more}    access: { github: { org: acme } }
    pod: { ${pod} }
`;
  const issues = (text: string) => {
    const r = FleetSchema.safeParse(yaml.parse(text));
    return r.success
      ? []
      : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
  };

  it("accepts `isolated: true` on an always-on container entry beside a shared one, and a fleet without it reads exactly as before", () => {
    assert.deepEqual(issues(base(entry("isolated: true"))), []);
    assert.deepEqual(issues(base(entry("sibling: false"))), []);
    const parsed = FleetSchema.parse(yaml.parse(base(entry("sibling: false"))));
    assert.deepEqual(parsed.repos[1]!.pod, { sibling: false });
  });

  it("refuses it without a pod, on a workspace, on an on-demand entry, on pod.default and when no member stays shared", () => {
    assert.deepEqual(
      issues(`version: 1
host: ./hosts/acme-hel1.yml
repos:
  - url: acme/lab
    ref: main
    access: { github: { org: acme } }
    pod: { isolated: true }
`),
      [
        "repos.0.pod: `repos[].pod` needs a top-level `pod:` block — without one every developer holds a single container per repo, on `:22`",
      ],
    );
    assert.ok(
      issues(
        base(entry("isolated: true", "    devcontainer: false\n")),
      ).includes(
        "repos.1.pod.isolated: `pod.isolated` is for a container entry — a workspace entry (`devcontainer: false` or `pod.start: clone`) has no container to isolate",
      ),
    );
    assert.ok(
      issues(base(entry("isolated: true, start: clone"))).includes(
        "repos.1.pod.isolated: `pod.isolated` is for a container entry — a workspace entry (`devcontainer: false` or `pod.start: clone`) has no container to isolate",
      ),
    );
    assert.ok(
      issues(base(entry("isolated: true, start: on-demand"))).includes(
        "repos.1.pod.isolated: `pod.isolated` cannot be `pod.start: on-demand` — `select` moves the pod's shared front door, which an isolated member is not behind; make it an always-on (`auto`) entry",
      ),
    );
    assert.ok(
      issues(
        base(entry("isolated: true")).replace(
          "default: acme/web",
          "default: acme/lab",
        ),
      ).includes(
        "pod.default: `pod.default` names `acme/lab`, an isolated member (`pod.isolated: true`) — the apex and `:22` reach a member of the pod's shared namespace; name another entry",
      ),
    );
    const all = `version: 1
host: ./hosts/acme-hel1.yml
pod:
  default: acme/lab
repos:
  - url: acme/lab
    ref: main
    access: { github: { org: acme } }
    pod: { isolated: true }
`;
    assert.ok(
      issues(all).includes(
        "repos: every enabled container entry is `pod.isolated` — the pod's apex and `:22` front door need at least one member in the shared namespace (leave one entry without `isolated`)",
      ),
    );
  });

  it("refuses it in a discover rule (it would isolate every discovered repository); another per-member field is fine there", () => {
    const rule = (pod: string) => `version: 1
host: ./hosts/acme-hel1.yml
pod: {}
repos:
  - url: acme/web
    ref: main
    access: { github: { org: acme } }
discover:
  - org: acme
    topic: dev
    access: { github: { org: acme } }
    pod: { ${pod} }
`;
    assert.deepEqual(issues(rule("sibling: false")), []);
    assert.ok(
      issues(rule("isolated: true")).includes(
        "discover.0.pod.isolated: a discover rule cannot set `pod.isolated` (every discovered repository would leave the pod's shared namespace) — isolate one repository with an explicit `repos[]` entry",
      ),
    );
  });
});

describe("validate: the isolated member's own namespace", () => {
  const check = (read: FleetRead) => {
    const warnings: string[] = [];
    const errors = fleetCrossCheck(read, warnings);
    return { errors, warnings };
  };
  const pg = (port?: number) => ({
    services: {
      postgres: {
        databases: ["x"],
        exports: { DATABASE_URL: "x" },
        ...(port ? { port } : {}),
      },
    },
  });

  it("an isolated member may run Postgres on 5432 beside a shared member's, and own an app port a shared member could not; the shared pair is still refused", () => {
    const shared = check(
      podRead([
        { slug: "acme/web", text: web(pg()) },
        { slug: "acme/lab", text: lab(pg()) },
      ]),
    );
    assert.deepEqual(shared.errors, [
      "`services.postgres` is on in 2 members [acme/web, acme/lab] on port 5432 — the pod is one network namespace, so each member's Postgres needs its own port: set `services.postgres.port` in all but one (the default is 5432)",
    ]);
    assert.deepEqual(
      check(
        podRead([
          { slug: "acme/web", text: web(pg()) },
          { slug: "acme/lab", text: lab(pg()), isolated: true },
        ]),
      ).errors,
      [],
    );
    // Redis's own port (6379) as an app port: refused in the shared namespace, free in its own.
    const six = (e: boolean) =>
      podRead([
        { slug: "acme/web", text: web() },
        {
          slug: "acme/lab",
          text: memberFile(
            6379,
            "lab",
            {},
            { ...PROXY_ON, ports: { lab: { default: true, auth: "none" } } },
          ),
          isolated: e,
        },
      ]);
    const got = check(six(false)).errors;
    assert.equal(got.length, 1);
    assert.ok(got[0]!.includes("port 6379 (`lab`) is"), got[0]!);
    assert.deepEqual(check(six(true)).errors, []);
    // One port number in two members is still the shared namespace's rule only.
    const dup = (e: boolean) =>
      podRead([
        { slug: "acme/web", text: web() },
        {
          slug: "acme/lab",
          text: memberFile(
            3000,
            "lab",
            {},
            { ...PROXY_ON, ports: { lab: { default: true, auth: "none" } } },
          ),
          isolated: e,
        },
      ]);
    const got2 = check(dup(false)).errors;
    assert.equal(got2.length, 1);
    assert.ok(
      got2[0]!.includes("port 3000 (`lab`) is also declared by acme/web"),
      got2[0]!,
    );
    assert.deepEqual(check(dup(true)).errors, []);
  });

  it("a public port NAME stays unique across the pod (Traefik answers for all of it), isolated or not", () => {
    const named = check(
      podRead([
        {
          slug: "acme/web",
          text: web({
            ports: {
              web: { public: true, default: true, auth: "none" },
              docs: { public: true, auth: "none" },
            },
          }),
        },
        { slug: "acme/lab", text: lab(), isolated: true },
      ]),
    );
    // `web` declares no `docs` port, so label it the way the lab does.
    assert.ok(!named.errors.join("\n").includes("is also"));
    const clash = check(
      podRead([
        {
          slug: "acme/web",
          text: memberFile(
            3000,
            "web",
            {
              forwardPorts: [3000, 3100],
              portsAttributes: {
                "3000": { label: "web" },
                "3100": { label: "docs" },
              },
            },
            {
              ...PROXY_ON,
              ports: {
                web: { public: true, default: true, auth: "none" },
                docs: { public: true, auth: "none" },
              },
            },
          ),
        },
        { slug: "acme/lab", text: lab(), isolated: true },
      ]),
    );
    assert.equal(clash.errors.length, 1);
    assert.ok(
      clash.errors[0]!.includes("public port name `docs` is also acme/web's"),
      clash.errors[0]!,
    );
  });

  it("needs the proxy on and no mosh (no tailnet device); inner Docker is a warning only in the shared namespace", () => {
    const off = check(
      podRead([
        { slug: "acme/web", text: web() },
        {
          slug: "acme/lab",
          text: lab({ egress: { proxy: { enabled: false } } }),
          isolated: true,
        },
      ]),
    );
    assert.deepEqual(off.errors, [
      "acme/lab: `pod.isolated` needs the egress proxy — an isolated member's only way out is the pod's proxy, so `egress.proxy.enabled: false` cannot be combined with it",
    ]);
    const mosh = check(
      podRead([
        { slug: "acme/web", text: web() },
        {
          slug: "acme/lab",
          text: lab(
            {},
            {
              features: { "ghcr.io/devcontainers/features/sshd:1": {} },
            },
          ),
          isolated: true,
        },
      ]),
    );
    assert.deepEqual(mosh.errors, []);
    const dind = {
      features: { "ghcr.io/devcontainers/features/docker-in-docker:2": {} },
    };
    const sharedDind = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "acme/lab", text: lab({}, dind) },
      ]),
    );
    assert.deepEqual(
      sharedDind.warnings.filter((w) => w.includes("innerDocker")),
      [
        "acme/lab: `features.innerDocker` is unavailable in a pod (one shared network namespace, no nested runtime) — the member runs without inner Docker",
      ],
    );
    const isoDind = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "acme/lab", text: lab({}, dind), isolated: true },
      ]),
    );
    assert.deepEqual(isoDind.errors, []);
    assert.deepEqual(
      isoDind.warnings.filter((w) => w.includes("innerDocker")),
      [],
    );
  });

  it("its default port is not published at the apex (a warning); `pod.default` naming it is refused", () => {
    const r = check(
      podRead([
        { slug: "acme/web", text: web() },
        { slug: "acme/lab", text: lab(), isolated: true },
      ]),
    );
    assert.ok(
      r.warnings.includes(
        "acme/lab: an isolated member is never selected, so its default port (4321, `lab`) is not published at the apex; its other public ports keep their own hostnames",
      ),
    );
    assert.ok(
      check(
        podRead(
          [
            { slug: "acme/web", text: web() },
            { slug: "acme/lab", text: lab(), isolated: true },
          ],
          { pod: { default: "acme/lab" } },
        ),
      ).errors.includes(
        "`pod.default` names `acme/lab`, an isolated member (`pod.isolated: true`) — the apex is a shared-namespace member's; name another entry",
      ),
    );
    assert.deepEqual(
      check(
        podRead(
          [
            { slug: "acme/web", text: web() },
            { slug: "acme/lab", text: lab(), isolated: true },
          ],
          { pod: { default: "acme/web" } },
        ),
      ).errors,
      [],
    );
  });
});

describe("planPod: an isolated member is never the selection", () => {
  it("plans it `isolated`, its routes at its own container name, and picks a shared member whatever asks", () => {
    const entries = [
      { slug: "acme/lab", text: lab(), isolated: true },
      { slug: "acme/web", text: web() },
    ];
    const read = podRead(entries, { pod: { default: "acme/web" } });
    const spec = acmeHost();
    const pod = planPod(read, "alice", spec, { entry: "acme/lab" });
    assert.deepEqual(
      pod.members.map((m) => [m.slug, m.netns]),
      [
        ["acme/lab", "isolated"],
        ["acme/web", "shared"],
      ],
    );
    assert.equal(pod.selected, "acme/web");
    // The first member is the isolated one, and still the selection does not fall to it.
    assert.equal(planPod(podRead(entries), "alice", spec).selected, "acme/web");
    const labPlan = pod.members[0]!;
    assert.equal(labPlan.plan.target, "dev-alice-lab-1");
    assert.equal(pod.members[1]!.plan.target, pod.net);
  });

  it("refuses a pod whose every member is isolated, with a positive control", () => {
    const only = (isolated: boolean) =>
      podRead([{ slug: "acme/lab", text: lab(), isolated }]);
    assert.throws(() => planPod(only(true), "alice", acmeHost()), {
      message:
        /planPod: every container entry for alice is `pod\.isolated` — the pod's apex and `:22` need at least one member in the shared namespace/,
    });
    assert.equal(
      planPod(only(false), "alice", acmeHost()).selected,
      "acme/lab",
    );
  });
});

describe("the pod compose with an isolated member", () => {
  it("renders byte-identically to its golden: the member outside `network_mode: service:net`, on the internal egress network at its own address", () => {
    const { input } = isolatedPod();
    const file = path.join(GOLDEN_DIR, "pod-dev-alice-isolated.compose.yml");
    const text = renderPodCompose(input);
    if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, text);
    assert.equal(text, fs.readFileSync(file, "utf8"));
    assert.deepEqual(yaml.parse(text), podComposeDocument(input));
  });

  it("the member has its own namespace (no `network_mode`), the proxy as DNS and as its ONLY exit; every other member still joins net", () => {
    const { input } = isolatedPod();
    const doc = podComposeDocument(input) as unknown as Doc;
    const proxy = input.egress!;
    const lab = doc.services.lab!;
    assert.equal(lab.network_mode, undefined);
    assert.deepEqual(lab.networks, {
      egress: { ipv4_address: egressIsolatedIp(proxy, 0) },
    });
    assert.equal(egressIsolatedIp(proxy, 0), "172.16.7.10");
    assert.deepEqual(lab.dns, [proxy.proxyIp]);
    assert.deepEqual(lab.depends_on, {
      net: { condition: "service_healthy" },
      egress: { condition: "service_started" },
    });
    assert.equal(doc.services.web!.network_mode, "service:net");
    // Hardening holds: every capability dropped, the base set kept, no runtime.
    assert.deepEqual(lab.cap_drop, ["ALL"]);
    assert.ok(!(lab.cap_add as unknown[] | undefined)?.includes("NET_ADMIN"));
    assert.ok(!(lab.cap_add as unknown[] | undefined)?.includes("NET_RAW"));
    assert.deepEqual(lab.security_opt, ["no-new-privileges:true"]);
    assert.equal(lab.runtime, undefined);
    assert.deepEqual(lab.mem_limit, doc.services.web!.mem_limit);
  });

  it("the egress network has no gateway out (`internal`), carries the front label for Traefik, and the proxy alone holds the outbound network; net never forwards", () => {
    const { input } = isolatedPod();
    const doc = podComposeDocument(input) as unknown as Doc;
    assertParts(doc.networks.egress, {
      internal: true,
      labels: { "replicator.front": "1" },
    });
    assert.deepEqual(doc.networks[EGRESS_OUT_NETWORK], {});
    assert.deepEqual(doc.services.egress!.networks, {
      egress: { ipv4_address: input.egress!.proxyIp },
      [EGRESS_OUT_NETWORK]: {},
    });
    assert.deepEqual(doc.services.net!.sysctls, { "net.ipv4.ip_forward": "0" });
    // No other service reaches the outbound network.
    for (const [name, svc] of Object.entries(doc.services))
      if (name !== "egress")
        assert.ok(
          !JSON.stringify(svc.networks ?? []).includes(EGRESS_OUT_NETWORK),
        );
  });

  it("a pod with no isolated member renders the proxy exactly as before: not internal, no outbound network, no sysctl", () => {
    const read = podRead(
      [
        { slug: "acme/web", text: web() },
        { slug: "acme/lab", text: lab() },
      ],
      { pod: { default: "acme/web" } },
    );
    const spec = acmeHost();
    const pod = planPod(read, "alice", spec);
    const paths = podPaths(spec, pod.project);
    const doc = podComposeDocument({
      pod,
      paths,
      netEnvNames: ["FACTORY_USER"],
      members: pod.members.map((m) => {
        const r = read.repos.find((x) => x.slug === m.slug)!;
        if (r.kind !== "container" || r.devcontainer.status !== "resolved")
          throw new Error("unresolved");
        return {
          member: m,
          manifest: r.devcontainer.manifest,
          paths: paths.member(m.service),
          reservedNames: [],
        };
      }),
    }) as unknown as Doc;
    assert.equal(doc.networks.egress!.internal, undefined);
    assert.equal(doc.networks.egress!.labels, undefined);
    assert.equal(doc.networks[EGRESS_OUT_NETWORK], undefined);
    assert.equal(doc.services.net!.sysctls, undefined);
    assert.equal(doc.services.lab!.network_mode, "service:net");
  });

  it("inner Docker: the sysbox runtime on an isolated member only, with the capabilities its own user namespace holds", () => {
    const { input } = isolatedPod({ runtime: "sysbox-runc" });
    const doc = podComposeDocument(input) as unknown as Doc;
    assert.equal(doc.services.lab!.runtime, "sysbox-runc");
    assert.equal(doc.services.lab!.cap_drop, undefined);
    assert.equal(doc.services.lab!.cap_add, undefined);
    assert.equal(doc.services.lab!.security_opt, undefined);
    assert.deepEqual(doc.services.lab!.networks, {
      egress: { ipv4_address: "172.16.7.10" },
    });
    // The shared member keeps the whole hardening, runtime or not.
    assert.equal(doc.services.web!.runtime, undefined);
    assert.deepEqual(doc.services.web!.cap_drop, ["ALL"]);
  });

  it("its sidecars join ITS namespace (so it can own 5432/6379), the shared member's join net's", () => {
    const redis = {
      services: {
        redis: { exports: { url: "REDIS_URL" } },
      },
    };
    const { input } = isolatedPod({ lab: lab(redis), web: web(redis) });
    const doc = podComposeDocument(input) as unknown as Doc;
    assert.equal(doc.services["lab-redis"]!.network_mode, "service:lab");
    assert.equal(doc.services["web-redis"]!.network_mode, "service:net");
  });

  it("refuses to render an isolated member with no proxy (its only exit), and past the addresses a pod holds", () => {
    const { input } = isolatedPod();
    assert.throws(() => podComposeDocument({ ...input, egress: undefined }), {
      message:
        /pod model: acme\/lab is `pod\.isolated`, which needs the egress proxy \(its only exit\) — the pod runs none/,
    });
    assert.doesNotThrow(() => egressIsolatedIp({ subnet: "172.16.7.0/24" }, 0));
    assert.throws(
      () => egressIsolatedIp({ subnet: "172.16.7.0/24" }, ISOLATED_MEMBERS_MAX),
      (e: Error) =>
        e.message.includes(`at most ${ISOLATED_MEMBERS_MAX} isolated members`),
    );
  });
});

describe("routes, net.env, Traefik and the card for an isolated member", () => {
  it("every service URL of an isolated member points at its OWN container; the shared member's still at net", () => {
    const { input } = isolatedPod();
    const members = input.members.map((m) => ({
      member: m.member,
      manifest: m.manifest,
    }));
    const labIn = input.members.find((m) => m.member.service === "lab")!;
    const webIn = input.members.find((m) => m.member.service === "web")!;
    const labFile = renderMemberRoutes(
      input.pod,
      labIn.member,
      labIn.manifest,
      members,
    );
    assert.ok(labFile.includes("http://dev-alice-lab-1:4321"), labFile);
    assert.ok(!labFile.includes("dev-alice-net-1:4321"), labFile);
    // The selected (shared) member's file: its own at net, the lab's public port NAME at the lab.
    const webFile = renderMemberRoutes(
      input.pod,
      webIn.member,
      webIn.manifest,
      members,
    );
    assert.ok(webFile.includes("http://dev-alice-net-1:3000"), webFile);
    assert.ok(webFile.includes("http://dev-alice-lab-1:4400"), webFile);
    assert.ok(!webFile.includes("dev-alice-net-1:4400"), webFile);
    // The lab's default port is the apex's alone: the selected member's file does not carry it.
    assert.ok(!webFile.includes(":4321"), webFile);
  });

  it("net.env names the isolated members' sshd addresses (the lockdown chain's only other destinations); absent otherwise", () => {
    const base = renderNetEnvFile("alice", {
      proxyIp: "172.16.7.2",
      subnet: "172.16.7.0/24",
    });
    assert.ok(!base.includes("FACTORY_POD_JUMP_TARGETS"), base);
    const withJump = renderNetEnvFile(
      "alice",
      { proxyIp: "172.16.7.2", subnet: "172.16.7.0/24" },
      undefined,
      ["172.16.7.10:2202", "172.16.7.11:2203"],
    );
    assert.ok(
      withJump.includes(
        "FACTORY_POD_JUMP_TARGETS='172.16.7.10:2202,172.16.7.11:2203'",
      ),
      withJump,
    );
    assert.equal(withJump.replace(/FACTORY_POD_JUMP_TARGETS=.*\n/, ""), base);
  });

  it("Traefik joins (and leaves) the pod's egress network beside the front network only when asked; the default script is unchanged", () => {
    const plain = traefikJoinScript("dev-alice");
    assert.ok(!plain.includes("dev-alice_egress"), plain);
    const both = traefikJoinScript("dev-alice", ["dev-alice_egress"]);
    assert.ok(
      both.includes(
        "docker network connect --gw-priority -1 'dev-alice-front'",
      ),
      both,
    );
    assert.ok(
      both.includes(
        "docker network connect --gw-priority -1 'dev-alice_egress'",
      ),
      both,
    );
    assert.ok(
      traefikLeaveScript("dev-alice", ["dev-alice_egress"]).includes(
        "docker network disconnect -f 'dev-alice_egress'",
      ),
    );
    assert.ok(!traefikLeaveScript("dev-alice").includes("dev-alice_egress"));
  });

  it("the card reaches it with a jump through the selected shared member, and the ssh config carries ProxyJump", () => {
    const { input } = isolatedPod();
    const summary = renderPodOnboarding({
      pod: input.pod,
      members: input.members.map((m) => ({
        plan: m.member,
        manifest: m.manifest,
        ...(m.member.netns === "isolated" ? { address: "172.16.7.10" } : {}),
      })),
      verify: {
        traefikCode: "200",
        warnings: [],
        selected: "acme/web",
        apexTarget: "http://dev-alice-net-1:3000",
        frontDoor: 2201,
        members: [],
      },
    });
    assert.ok(
      summary.includes(
        "ssh -J developer@dev-alice:2201 -p 2202 developer@172.16.7.10",
      ),
      summary,
    );
    assert.ok(summary.includes("ProxyJump dev-alice-web"), summary);
    assert.ok(summary.includes("HostName 172.16.7.10"), summary);
  });
});

describe("verify: the posture of an isolated member", () => {
  it("tries a literal public address from the isolated member only; it must refuse (no route but the proxy)", () => {
    const script = postureProbeScript(
      "dev-alice-net-1",
      [
        { service: "web", container: "dev-alice-web-1", user: "developer" },
        {
          service: "lab",
          container: "dev-alice-lab-1",
          user: "developer",
          isolated: true,
        },
      ],
      {
        tailnet: true,
        sudo: true,
        reach: { tailnetHost: true, proxyHost: "registry.example.test" },
      },
    );
    assert.ok(script.includes("'lab:literal' 1.1.1.1 443"), script);
    assert.ok(!script.includes("'web:literal'"), script);
    // Tailnet, sudo and the proxy proof run for it like any member.
    assert.ok(script.includes("tailnet-probe=\"'lab'\":reachable"), script);
    assert.ok(script.includes("proxy-probe=\"'lab'\":open"), script);
    assert.deepEqual(
      parsePostureProbe("posture=ready\nreach-probe=lab:literal:refused\n")
        .reach,
      [{ service: "lab", target: "literal", result: "refused" }],
    );
  });

  it("an isolated member's sshd is looked for in its own container, never in net's", () => {
    const own = memberPortProbeScript("dev-alice-lab-1", [
      { service: "lab", sshPort: 2202 },
    ]);
    assert.ok(own.includes("docker exec 'dev-alice-lab-1' ss -tln"), own);
    assert.ok(!own.includes("net-1"), own);
  });
});

describe("provisionPod / teardownPod with an isolated member", () => {
  /** `acme/hello` (redis + REST) isolated, `acme/other` shared and the default; the proxy on in both. */
  const entries = () => {
    const e = defaultPodEntries();
    const proxied = (text: string) => {
      const file = JSON.parse(text);
      file.customizations.orchestrator.egress = {
        proxy: { enabled: true, allow: ["registry.example.test"] },
      };
      return JSON.stringify(file);
    };
    return e.map((x) =>
      x.text === undefined
        ? x
        : { ...x, text: proxied(x.text), isolated: x.slug === "acme/hello" },
    );
  };

  it("writes the jump target into net.env, keeps the member out of net's namespace, joins Traefik to the egress network and records `netns`", async () => {
    const f = await containerFake({ hostEgressSlot: 7 });
    const input = podInputFor(f, { entries: entries() });
    const r = await provisionPod(input, f.deps);
    assert.equal(r.pod.selected, "acme/other");
    const script = findScript(f, "pod-selected=");
    // hello is member 1 (ssh 2201 by position); its address is the lowest isolated one.
    assert.ok(
      script.includes("FACTORY_POD_JUMP_TARGETS='172.16.7.10:2201'"),
      script,
    );
    const compose = yaml.parse(
      heredocFile(
        script,
        "/opt/factory/containers/dev-alice/docker-compose.dev-alice.yml.tmp",
      ),
    ) as Doc;
    assert.equal(compose.services.hello!.network_mode, undefined);
    assert.equal(compose.services.other!.network_mode, "service:net");
    assertParts(compose.networks.egress, { internal: true });
    assert.ok(
      script.includes(
        "docker network connect --gw-priority -1 'dev-alice_egress'",
      ),
      script,
    );
    const record = JSON.parse(
      heredocFile(
        script,
        "/opt/factory/containers/dev-alice/container.json.tmp",
      ),
    );
    assert.deepEqual(
      record.repos
        .filter((m: { kind: string }) => m.kind === "container")
        .map((m: { slug: string; netns: string }) => [m.slug, m.netns]),
      [
        ["acme/hello", "isolated"],
        ["acme/other", "shared"],
      ],
    );
  });

  it("a pod with no isolated member writes no jump target and does not touch the egress network on join", async () => {
    const f = await containerFake({ hostEgressSlot: 7 });
    await provisionPod(
      podInputFor(f, {
        entries: entries().map((e) => ({ ...e, isolated: false })),
      }),
      f.deps,
    );
    const script = findScript(f, "pod-selected=");
    assert.ok(!script.includes("FACTORY_POD_JUMP_TARGETS"), script);
    assert.ok(
      !script.includes(
        "docker network connect --gw-priority -1 'dev-alice_egress'",
      ),
      script,
    );
  });

  it("teardown disconnects Traefik from the egress network too, whatever the record says", async () => {
    const f = await containerFake({ hostEgressSlot: 7 });
    const input = podInputFor(f, { entries: entries() });
    await teardownPod(input, f.deps);
    const all = f.sshScripts.map((s) => s.script).join("\n");
    assert.ok(
      all.includes("docker network disconnect -f 'dev-alice_egress'"),
      all,
    );
  });
});
