import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import type { HostSpec } from "../src/schema/host.ts";
import {
  checkTeamsTailnetPolicy,
  clusterPortOf,
  groupOf,
  renderTailnetPolicy,
  renderTeamsPolicyCheck,
  renderTeamsTailnetPolicy,
  tailnetPolicyForTeams,
  teamsReportOk,
  type TailnetTeam,
} from "../src/setup/tailnet-policy.ts";
import { acmeHost } from "./helpers/pod-read.ts";
import { freshSpec } from "./helpers/specs.ts";
import { recordedIo } from "./helpers/io.ts";

/**
 * Several teams on one tailnet. A team is a fleet; each names the policy group
 * that holds its people and a pod tag of its own. One fragment lets each
 * team's group reach that team's pods and no other team's; nothing starts from
 * a host or a pod; gateway nodes reach each other's cluster port by tag.
 */

interface TeamOver {
  hostId?: string;
  tag?: string;
  podTag?: string | null;
  group?: string | null;
  cluster?: { port?: number } | true;
}

/** The fixture host as team `name` writes it. */
function teamSpec(name: string, over: TeamOver = {}): HostSpec {
  const base = freshSpec();
  const ts: Record<string, unknown> = {
    ...base.access.tailscale,
    tag: over.tag ?? `tag:${name}-host`,
  };
  if (over.podTag !== null) ts.podTag = over.podTag ?? `tag:${name}-pod`;
  if (over.group !== null) ts.group = over.group ?? `group:${name}-devs`;
  const spec = {
    ...base,
    id: over.hostId ?? `${name}-hel1`,
    access: { ...base.access, tailscale: ts },
  } as unknown as HostSpec;
  if (over.cluster)
    return {
      ...spec,
      gateway: {
        host: `api.${name}.example`,
        imageTag: "1",
        cluster: {
          bucket: "s3://hq/gw/",
          ...(over.cluster === true ? {} : over.cluster),
        },
      },
    } as unknown as HostSpec;
  return spec;
}

const team = (name: string, over: TeamOver = {}): TailnetTeam => ({
  name: `${name}/factory.yml`,
  specs: [teamSpec(name, over)],
});

/** The fragment as a tailnet policy: comments dropped, the two blocks wrapped in one object. */
function policyOf(fragment: string): {
  tagOwners: Record<string, string[]>;
  acls: { action: string; src: string[]; dst: string[] }[];
} {
  const body = fragment
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
  return JSON.parse(`{${body}}`) as ReturnType<typeof policyOf>;
}

const acme = team("acme");
const beta = team("beta");
const both = [acme, beta];

describe("setup tailnet-policy for several teams: the fragment", () => {
  it("two fleets give one fragment with both teams' rules", () => {
    const text = renderTeamsTailnetPolicy(both);
    const policy = policyOf(text);
    assert.deepEqual(Object.keys(policy.tagOwners).sort(), [
      "tag:acme-host",
      "tag:acme-pod",
      "tag:beta-host",
      "tag:beta-pod",
    ]);
    const rule = (src: string) =>
      policy.acls.find((r) => r.src.length === 1 && r.src[0] === src);
    assert.deepEqual(rule("group:acme-devs")!.dst, [
      "tag:acme-pod:22,2201-2299,60000-61000",
    ]);
    assert.deepEqual(rule("group:beta-devs")!.dst, [
      "tag:beta-pod:22,2201-2299,60000-61000",
    ]);
    // the host's ssh: the team's group and the runner, the team's host only
    assert.deepEqual(
      policy.acls.find((r) => r.dst[0] === "tag:acme-host:22")!.src,
      ["group:acme-devs", "tag:acme-host"],
    );
    assert.deepEqual(
      policy.acls.find((r) => r.dst[0] === "tag:beta-host:22")!.src,
      ["group:beta-devs", "tag:beta-host"],
    );
  });

  it("denies team A reaching team B's pod tag, and nothing starts from a pod", () => {
    const { acls } = policyOf(renderTeamsTailnetPolicy(both));
    const reachesTag = (group: string, tag: string) =>
      acls.some(
        (r) =>
          r.src.includes(group) && r.dst.some((d) => d.startsWith(`${tag}:`)),
      );
    assert.equal(reachesTag("group:acme-devs", "tag:acme-pod"), true);
    assert.equal(reachesTag("group:acme-devs", "tag:beta-pod"), false);
    assert.equal(reachesTag("group:beta-devs", "tag:acme-pod"), false);
    assert.equal(reachesTag("group:beta-devs", "tag:beta-pod"), true);
    for (const r of acls) {
      assert.ok(!r.src.includes("tag:acme-pod"));
      assert.ok(!r.src.includes("tag:beta-pod"));
      assert.ok(!r.src.includes("autogroup:member"));
      assert.ok(!r.src.includes("*"));
    }
    // a host tag is a source only for its own ssh
    for (const r of acls.filter((x) => x.src.some((s) => s.endsWith("-host"))))
      assert.equal(r.dst.length, 1);
  });

  it("says in the fragment that group members are the tailnet admin's identity-provider mapping", () => {
    const text = renderTeamsTailnetPolicy(both);
    assert.ok(text.includes("identity-provider mapping"), text);
    assert.ok(text.includes("not GitHub logins"), text);
    assert.ok(text.includes("group:acme-devs, group:beta-devs"), text);
    assert.ok(!text.includes("—"), text);
  });

  it("passes the ports through to every team's pod rule", () => {
    const { acls } = policyOf(renderTeamsTailnetPolicy(both, "2301-2310"));
    assert.ok(acls[0]!.dst[0]?.includes("22,2301-2310,60000-61000"));
    assert.ok(!JSON.stringify(acls).includes("2201-2299"));
  });

  it("refuses two teams that share a pod tag, naming both fleets and the field", () => {
    assert.throws(
      () =>
        renderTeamsTailnetPolicy([
          team("acme", { podTag: "tag:dev-pod" }),
          team("beta", { podTag: "tag:dev-pod" }),
        ]),
      {
        message:
          /teams acme\/factory\.yml and beta\/factory\.yml both use the tag tag:dev-pod \(access\.tailscale\.podTag in the one, access\.tailscale\.podTag in the other\)/,
      },
    );
  });

  it("refuses a host tag that is another team's pod tag, and two hosts on one tag", () => {
    assert.throws(
      () =>
        renderTeamsTailnetPolicy([
          team("acme", { tag: "tag:dev" }),
          team("beta", { tag: "tag:dev" }),
        ]),
      { message: /both use the tag tag:dev \(access\.tailscale\.tag/ },
    );
    assert.throws(
      () =>
        renderTeamsTailnetPolicy([
          team("acme"),
          team("beta", { tag: "tag:acme-pod" }),
        ]),
      { message: /both use the tag tag:acme-pod/ },
    );
  });

  it("refuses a team that names no group, and says why and how to fix it", () => {
    assert.throws(
      () => renderTeamsTailnetPolicy([acme, team("beta", { group: null })]),
      {
        message:
          /team beta\/factory\.yml: access\.tailscale\.group is not set.*every team names its group.*identity-provider mapping/s,
      },
    );
  });

  it("refuses a team whose pods share the host's tag, and two teams in one group", () => {
    assert.throws(
      () => renderTeamsTailnetPolicy([acme, team("beta", { podTag: null })]),
      {
        message:
          /team beta\/factory\.yml: access\.tailscale\.podTag is not set/,
      },
    );
    assert.throws(
      () =>
        renderTeamsTailnetPolicy([
          team("acme", { group: "group:devs" }),
          team("beta", { group: "group:devs" }),
        ]),
      { message: /both name the group group:devs/ },
    );
  });

  it("refuses a group of the wrong shape, with the shape", () => {
    for (const bad of ["acme-devs", "group:Acme", "group:acme_devs", "group:"])
      assert.throws(() => groupOf(teamSpec("acme", { group: bad })), {
        message: /access\.tailscale\.group is .*group:/,
      });
    assert.equal(groupOf(teamSpec("acme")), "group:acme-devs");
    assert.equal(groupOf(freshSpec()), undefined);
  });

  it("a host that is not on the tailnet is refused with the team's name", () => {
    const off = {
      ...acme,
      specs: [
        freshSpec({
          access: { provider: "none" },
          machine: {
            ...freshSpec().machine,
            firewall: { ssh: true, mosh: false },
          },
        } as never),
      ],
    };
    assert.throws(() => renderTeamsTailnetPolicy([off, beta]), {
      message: /team acme\/factory\.yml: host .* does not use Tailscale access/,
    });
  });
});

describe("setup tailnet-policy for one team", () => {
  const split = (() => {
    const s = freshSpec();
    s.access.tailscale!.podTag = "tag:dev-pod";
    return s;
  })();

  it("prints exactly what it printed before, byte for byte, for a host with no group and no cluster", () => {
    const host = split.access.tailscale!.tag;
    const expected = [
      `// Policy fragment for host ${split.id}. Merge it into your tailnet's policy file; the engine never writes it.`,
      `// Nothing here has the host or a pod as a SOURCE except the host's own ssh (the converge runs from a runner that joins with ${host}).`,
      `"tagOwners": {`,
      `  "${host}": ["autogroup:admin"],`,
      `  "tag:dev-pod": ["autogroup:admin"]`,
      `},`,
      `"acls": [`,
      `  // People reach their pods: ssh on the pod's own ports, and mosh.`,
      `  { "action": "accept", "src": ["autogroup:member"], "dst": ["tag:dev-pod:22,2201-2299,60000-61000"] },`,
      `  // People and the runner (which joins with ${host}) reach the host's ssh.`,
      `  { "action": "accept", "src": ["autogroup:member", "${host}"], "dst": ["${host}:22"] }`,
      `]`,
      ``,
    ].join("\n");
    assert.equal(renderTailnetPolicy(split), expected);
    // one fleet through the several-teams entry point is the same text
    assert.equal(
      renderTeamsTailnetPolicy([{ name: "acme/factory.yml", specs: [split] }]),
      expected,
    );
  });

  it("keeps the shared-tag form too", () => {
    const shared = freshSpec();
    const host = shared.access.tailscale!.tag;
    const text = renderTailnetPolicy(shared);
    assert.ok(text.includes(`  "${host}": ["autogroup:admin"]\n},`), text);
    assert.ok(
      text.includes(
        `// People reach the host's ssh. The runner and the host share ${host}, so the host can reach its own ssh too.`,
      ),
      text,
    );
  });

  it("a declared group replaces autogroup:member as the people", () => {
    const s = teamSpec("acme");
    const text = renderTailnetPolicy(s);
    assert.ok(!text.includes("autogroup:member"), text);
    assert.ok(text.includes(`"src": ["group:acme-devs"]`), text);
    assert.ok(text.includes("identity-provider mapping"), text);
  });
});

describe("setup tailnet-policy: the gateway cluster rule", () => {
  it("is in the fragment only for a host that is a cluster node, on the cluster port, by tag", () => {
    const plain = renderTeamsTailnetPolicy(both);
    assert.ok(!plain.includes("cluster"), plain);
    assert.ok(!plain.includes("7000"), plain);

    const withCluster = renderTeamsTailnetPolicy([
      team("acme", { cluster: true }),
      beta,
    ]);
    const { acls } = policyOf(withCluster);
    const cluster = acls.filter((r) => r.dst.includes("tag:acme-host:7000"));
    assert.deepEqual(cluster, [
      {
        action: "accept",
        src: ["tag:acme-host"],
        dst: ["tag:acme-host:7000"],
      },
    ]);
    // the other team has none, and no other rule opens the port
    assert.ok(!JSON.stringify(acls).includes("tag:beta-host:7000"));
    assert.ok(
      !JSON.stringify(acls.filter((r) => r !== cluster[0])).includes("7000"),
    );
    assert.ok(
      withCluster.includes("reach each other's cluster port 7000"),
      withCluster,
    );
  });

  it("uses the port the spec names, and the single-host fragment gets the rule too", () => {
    const s = teamSpec("acme", { cluster: { port: 7100 } });
    assert.equal(clusterPortOf(s), 7100);
    assert.equal(clusterPortOf(teamSpec("acme", { cluster: true })), 7000);
    assert.equal(clusterPortOf(teamSpec("acme")), undefined);
    const text = renderTailnetPolicy(s);
    assert.ok(
      text.includes(
        `{ "action": "accept", "src": ["tag:acme-host"], "dst": ["tag:acme-host:7100"] }`,
      ),
      text,
    );
    assert.ok(!renderTailnetPolicy(teamSpec("acme")).includes("cluster"));
  });

  it("refuses a node whose pods share its tag, and nodes with different tags", () => {
    assert.throws(
      () =>
        renderTailnetPolicy(teamSpec("acme", { cluster: true, podTag: null })),
      {
        message:
          /gateway cluster node and its pods join with the host's own tag/,
      },
    );
    const a = teamSpec("acme", { cluster: true, hostId: "acme-1" });
    const b = teamSpec("acme", {
      cluster: true,
      hostId: "acme-2",
      tag: "tag:acme-other",
    });
    assert.throws(
      () =>
        renderTeamsTailnetPolicy([
          { name: "acme/factory.yml", specs: [a, b] },
          beta,
        ]),
      { message: /nodes join the tailnet with different tags/ },
    );
  });
});

describe("setup tailnet-policy --check for several teams", () => {
  const fragment = renderTeamsTailnetPolicy(both);
  const live = policyOf(fragment) as unknown as Record<string, unknown>;
  const without = (pred: (dst: string[]) => boolean) => ({
    ...live,
    acls: (live.acls as { dst: string[] }[]).filter((r) => !pred(r.dst)),
  });

  it("passes the policy the fragment prints", () => {
    const report = checkTeamsTailnetPolicy(live, both);
    assertParts(report, {
      missing: [],
      cross: [],
      findings: [],
    });
    assert.equal(report.missing.length, 0);
    assert.equal(report.cross.length, 0);
    assert.equal(report.findings.length, 0);
    assert.equal(teamsReportOk(report), true);
    assert.ok(
      renderTeamsPolicyCheck(report).includes("only a team's own people"),
    );
  });

  it("reports one team's missing rule on its own, and the other team as fine", () => {
    const report = checkTeamsTailnetPolicy(
      without((d) => d[0]!.startsWith("tag:beta-pod:")),
      both,
    );
    assert.deepEqual(report.missing, [
      {
        team: "beta/factory.yml",
        why: "no rule lets group:beta-devs reach tag:beta-pod on port 22",
      },
    ]);
    assert.equal(teamsReportOk(report), false);
    const text = renderTeamsPolicyCheck(report);
    assert.ok(
      text.includes("team acme/factory.yml: its rules are there"),
      text,
    );
    assert.ok(text.includes("team beta/factory.yml: 1 rule(s) missing"), text);
  });

  it("reports each team's missing rule separately when both are missing", () => {
    const report = checkTeamsTailnetPolicy({ acls: [] }, both);
    assert.deepEqual(
      report.missing.map((m) => m.team),
      ["acme/factory.yml", "beta/factory.yml"],
    );
  });

  it("a rule that lets team A's group reach team B's pod tag fails the check", () => {
    const acls = [
      ...(live.acls as unknown[]),
      {
        action: "accept",
        src: ["group:acme-devs"],
        dst: ["tag:beta-pod:22"],
      },
    ];
    const report = checkTeamsTailnetPolicy({ ...live, acls }, both);
    assert.deepEqual(report.missing, []);
    assert.equal(report.cross.length, 1);
    assert.equal(
      report.cross[0]!.why,
      "group:acme-devs (team acme/factory.yml's people) may open connections to tag:beta-pod, team beta/factory.yml's pods",
    );
    assert.equal(teamsReportOk(report), false);
    assert.ok(
      renderTeamsPolicyCheck(report).includes(
        "let one team's people reach another team's pods",
      ),
    );
  });

  it("a rule for every member, or one that names both groups, reaches another team too", () => {
    const every = checkTeamsTailnetPolicy(
      {
        acls: [
          {
            action: "accept",
            src: ["autogroup:member"],
            dst: ["tag:acme-pod:22"],
          },
          {
            action: "accept",
            src: ["group:beta-devs"],
            dst: ["tag:beta-pod:22"],
          },
        ],
      },
      both,
    );
    assert.deepEqual(
      every.cross.map((c) => c.source),
      ["autogroup:member"],
    );
    assert.deepEqual(
      every.missing.map((m) => m.team),
      ["acme/factory.yml"],
    );

    const shared = checkTeamsTailnetPolicy(
      {
        acls: [
          {
            action: "accept",
            src: ["group:acme-devs", "group:beta-devs"],
            dst: ["tag:acme-pod:22", "tag:beta-pod:22"],
          },
        ],
      },
      both,
    );
    assert.deepEqual(shared.cross.map((c) => c.source).sort(), [
      "group:acme-devs",
      "group:beta-devs",
    ]);
    // a wildcard destination reaches every team's pods
    const star = checkTeamsTailnetPolicy(
      {
        acls: [{ action: "accept", src: ["group:beta-devs"], dst: ["*:*"] }],
      },
      both,
    );
    const got = star.cross.map((c) => c.why);
    assert.equal(got.length, 1);
    assert.ok(got[0]!.includes("group:beta-devs"), got[0]!);
    // a grant is read as well, and a deny rule is not
    const grant = checkTeamsTailnetPolicy(
      {
        grants: [
          { src: ["group:beta-devs"], dst: ["tag:acme-pod"], ip: ["*"] },
        ],
        acls: [
          {
            action: "deny",
            src: ["group:beta-devs"],
            dst: ["tag:acme-pod:22"],
          },
        ],
      },
      both,
    );
    assert.equal(grant.cross.length, 1);
  });

  it("still finds a rule that lets a host or a pod start a connection", () => {
    const report = checkTeamsTailnetPolicy(
      {
        ...live,
        acls: [
          ...(live.acls as unknown[]),
          { action: "accept", src: ["tag:beta-pod"], dst: ["tag:acme-pod:22"] },
        ],
      },
      both,
    );
    assert.equal(report.findings.length, 1);
    assert.ok(report.findings[0]!.why.includes("tag:beta-pod (a pod)"));
    assert.equal(teamsReportOk(report), false);
  });

  it("the cluster rule is expected with a cluster, allowed from the host tag, and reported missing without it", () => {
    const teams = [team("acme", { cluster: true }), beta];
    const printed = policyOf(renderTeamsTailnetPolicy(teams)) as unknown as {
      acls: { dst: string[] }[];
    };
    assert.equal(
      teamsReportOk(
        checkTeamsTailnetPolicy(
          printed as unknown as Record<string, unknown>,
          teams,
        ),
      ),
      true,
    );

    const report = checkTeamsTailnetPolicy(
      {
        acls: printed.acls.filter((r) => !r.dst.includes("tag:acme-host:7000")),
      },
      teams,
    );
    assert.deepEqual(report.missing, [
      {
        team: "acme/factory.yml",
        why: "no rule lets the gateway nodes (tag:acme-host) reach each other on the cluster port 7000",
      },
    ]);
    // the cluster port is the host tag's one allowed start besides ssh: another port is a finding
    const wide = checkTeamsTailnetPolicy(
      {
        acls: [
          ...printed.acls,
          {
            action: "accept",
            src: ["tag:acme-host"],
            dst: ["tag:acme-host:7000,9000"],
          },
        ],
      },
      teams,
    );
    assert.equal(wide.findings.length, 1);
    // without a cluster the same rule is a finding
    const plain = checkTeamsTailnetPolicy(
      {
        acls: [
          ...(live.acls as unknown[]),
          {
            action: "accept",
            src: ["tag:acme-host"],
            dst: ["tag:acme-host:7000"],
          },
        ],
      },
      both,
    );
    assert.equal(plain.findings.length, 1);
  });
});

describe("tailnetPolicyForTeams", () => {
  const specs: Record<string, HostSpec[]> = {
    "acme/factory.yml": acme.specs,
    "beta/factory.yml": beta.specs,
  };
  const readTeam = async (f: string) => specs[f]!;
  const files = ["acme/factory.yml", "beta/factory.yml"];

  it("prints the merged fragment and reads no policy", async () => {
    const readPolicy = mock.fn(async () => ({}));
    const r = await tailnetPolicyForTeams({
      files,
      check: false,
      readTeam,
      readPolicy,
    });
    assert.equal(r.code, 0);
    assert.equal(r.out, renderTeamsTailnetPolicy(both));
    assert.equal(readPolicy.mock.callCount(), 0);
  });

  it("--check reads the live policy with the first team's host and exits 1 while a rule is missing", async () => {
    const readPolicy = mock.fn(async (_spec: HostSpec) => ({
      acls: [
        {
          action: "accept",
          src: ["group:acme-devs"],
          dst: ["tag:acme-pod:22,2201-2299"],
        },
      ],
    }));
    const r = await tailnetPolicyForTeams({
      files,
      check: true,
      readTeam,
      readPolicy,
    });
    assert.deepEqual(
      readPolicy.mock.calls.map((c) => c.arguments),
      [[acme.specs[0]]],
    );
    assert.equal(r.code, 1);
    assert.ok(
      r.out.includes("team beta/factory.yml: 1 rule(s) missing"),
      r.out,
    );
    assert.ok(
      r.out.includes("team acme/factory.yml: its rules are there"),
      r.out,
    );

    const ok = await tailnetPolicyForTeams({
      files,
      check: true,
      readTeam,
      readPolicy: async () =>
        policyOf(renderTeamsTailnetPolicy(both)) as unknown as Record<
          string,
          unknown
        >,
    });
    assert.equal(ok.code, 0);
  });

  it("refuses before reading any policy when the teams share a tag", async () => {
    const readPolicy = mock.fn(async () => ({}));
    await assert.rejects(
      tailnetPolicyForTeams({
        files,
        check: true,
        readTeam: async (f) =>
          f === "acme/factory.yml"
            ? [teamSpec("acme", { podTag: "tag:pods" })]
            : [teamSpec("beta", { podTag: "tag:pods" })],
        readPolicy,
      }),
      { message: /both use the tag tag:pods/ },
    );
    assert.equal(readPolicy.mock.callCount(), 0);
  });
});

/** A team's folder: `factory.yml` and the host spec it names, with the team's tags and group. */
function writeTeam(root: string, name: string, over: TeamOver = {}): string {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, "hosts"), { recursive: true });
  const spec = teamSpec(name, over);
  fs.writeFileSync(
    path.join(dir, "hosts", `${name}.yml`),
    yaml.stringify({
      ...acmeHost(),
      id: `${name}-hel1`,
      namePrefix: `${name}-dev`,
      access: spec.access,
    }),
  );
  fs.writeFileSync(
    path.join(dir, "factory.yml"),
    yaml.stringify({
      version: 1,
      host: `./hosts/${name}.yml`,
      pod: {
        hostnames: {
          default: `dev-{user}-${name}.{zone}`,
          port: `{port}-dev-{user}-${name}.{zone}`,
        },
        tailscale: { hostname: `dev-{user}-${name}` },
      },
      repos: [
        {
          url: `https://github.com/${name}/app`,
          ref: "main",
          access: { github: { org: name } },
        },
      ],
    }),
  );
  return path.join(dir, "factory.yml");
}

describe("orchestrator setup tailnet-policy --against", () => {
  let root: string;
  beforeEach(() => {
    root = tempDir("orchestrator-tailnet-teams-");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("prints one fragment for two fleets and exits 0", async () => {
    const a = writeTeam(root, "acme");
    const b = writeTeam(root, "beta");
    const { io: i, out, err } = recordedIo();
    const code = await run(["setup", "tailnet-policy", a, "--against", b], i);
    assert.deepEqual(err, []);
    assert.equal(code, 0);
    const policy = policyOf(out.join("\n"));
    assert.deepEqual(
      ["group:acme-devs", "group:beta-devs"].filter(
        (x) => !policy.acls.map((r) => r.src[0]).includes(x),
      ),
      [],
    );
  });

  it("exits 1 naming both fleets when they share a pod tag", async () => {
    const a = writeTeam(root, "acme", { podTag: "tag:pods" });
    const b = writeTeam(root, "beta", { podTag: "tag:pods" });
    const { io: i, err } = recordedIo();
    const code = await run(["setup", "tailnet-policy", a, "--against", b], i);
    assert.equal(code, 1);
    assert.ok(err.join("\n").includes(a));
    assert.ok(err.join("\n").includes(b));
    assert.ok(err.join("\n").includes("tag:pods"));
  });

  it("exits 1 when a team names no group", async () => {
    const a = writeTeam(root, "acme", { group: null });
    const b = writeTeam(root, "beta", { group: null });
    const { io: i, err } = recordedIo();
    assert.equal(
      await run(["setup", "tailnet-policy", a, "--against", b], i),
      1,
    );
    assert.ok(err.join("\n").includes("access.tailscale.group is not set"));
  });

  it("exits 2 for a usage mistake: no file, --host with it, the same file twice", async () => {
    const a = writeTeam(root, "acme");
    const b = writeTeam(root, "beta");
    const bare = recordedIo();
    assert.equal(
      await run(["setup", "tailnet-policy", a, "--against"], bare.io),
      2,
    );
    assert.ok(bare.err.join("\n").includes("--against"));
    const host = recordedIo();
    assert.equal(
      await run(
        ["setup", "tailnet-policy", a, "--against", b, "--host", "x"],
        host.io,
      ),
      2,
    );
    const twice = recordedIo();
    assert.equal(
      await run(["setup", "tailnet-policy", a, "--against", a], twice.io),
      2,
    );
    assert.ok(twice.err.join("\n").includes("one team is one fleet"));
  });

  it("exits 1 naming the file when a fleet cannot be read", async () => {
    const a = writeTeam(root, "acme", { group: null });
    const missing = path.join(root, "nobody", "factory.yml");
    const { io: i, err } = recordedIo();
    assert.equal(
      await run(["setup", "tailnet-policy", a, "--against", missing], i),
      1,
    );
    assert.ok(err.join("\n").includes(missing));
  });
});
