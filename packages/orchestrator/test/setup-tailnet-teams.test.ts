import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run, type Io } from "../src/cli.js";
import type { HostSpec } from "../src/schema/host.js";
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
} from "../src/setup/tailnet-policy.js";
import { acmeHost } from "./helpers/pod-read.js";
import { freshSpec } from "./helpers/specs.js";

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
    expect(Object.keys(policy.tagOwners).sort()).toEqual([
      "tag:acme-host",
      "tag:acme-pod",
      "tag:beta-host",
      "tag:beta-pod",
    ]);
    const rule = (src: string) =>
      policy.acls.find((r) => r.src.length === 1 && r.src[0] === src);
    expect(rule("group:acme-devs")!.dst).toEqual([
      "tag:acme-pod:22,2201-2299,60000-61000",
    ]);
    expect(rule("group:beta-devs")!.dst).toEqual([
      "tag:beta-pod:22,2201-2299,60000-61000",
    ]);
    // the host's ssh: the team's group and the runner, the team's host only
    expect(
      policy.acls.find((r) => r.dst[0] === "tag:acme-host:22")!.src,
    ).toEqual(["group:acme-devs", "tag:acme-host"]);
    expect(
      policy.acls.find((r) => r.dst[0] === "tag:beta-host:22")!.src,
    ).toEqual(["group:beta-devs", "tag:beta-host"]);
  });

  it("denies team A reaching team B's pod tag, and nothing starts from a pod", () => {
    const { acls } = policyOf(renderTeamsTailnetPolicy(both));
    const reachesTag = (group: string, tag: string) =>
      acls.some(
        (r) =>
          r.src.includes(group) && r.dst.some((d) => d.startsWith(`${tag}:`)),
      );
    expect(reachesTag("group:acme-devs", "tag:acme-pod")).toBe(true);
    expect(reachesTag("group:acme-devs", "tag:beta-pod")).toBe(false);
    expect(reachesTag("group:beta-devs", "tag:acme-pod")).toBe(false);
    expect(reachesTag("group:beta-devs", "tag:beta-pod")).toBe(true);
    for (const r of acls) {
      expect(r.src).not.toContain("tag:acme-pod");
      expect(r.src).not.toContain("tag:beta-pod");
      expect(r.src).not.toContain("autogroup:member");
      expect(r.src).not.toContain("*");
    }
    // a host tag is a source only for its own ssh
    for (const r of acls.filter((x) => x.src.some((s) => s.endsWith("-host"))))
      expect(r.dst).toHaveLength(1);
  });

  it("says in the fragment that group members are the tailnet admin's identity-provider mapping", () => {
    const text = renderTeamsTailnetPolicy(both);
    expect(text).toContain("identity-provider mapping");
    expect(text).toContain("not GitHub logins");
    expect(text).toContain("group:acme-devs, group:beta-devs");
    expect(text).not.toContain("—");
  });

  it("passes the ports through to every team's pod rule", () => {
    const { acls } = policyOf(renderTeamsTailnetPolicy(both, "2301-2310"));
    expect(acls[0]!.dst[0]).toContain("22,2301-2310,60000-61000");
    expect(JSON.stringify(acls)).not.toContain("2201-2299");
  });

  it("refuses two teams that share a pod tag, naming both fleets and the field", () => {
    expect(() =>
      renderTeamsTailnetPolicy([
        team("acme", { podTag: "tag:dev-pod" }),
        team("beta", { podTag: "tag:dev-pod" }),
      ]),
    ).toThrow(
      /teams acme\/factory\.yml and beta\/factory\.yml both use the tag tag:dev-pod \(access\.tailscale\.podTag in the one, access\.tailscale\.podTag in the other\)/,
    );
  });

  it("refuses a host tag that is another team's pod tag, and two hosts on one tag", () => {
    expect(() =>
      renderTeamsTailnetPolicy([
        team("acme", { tag: "tag:dev" }),
        team("beta", { tag: "tag:dev" }),
      ]),
    ).toThrow(/both use the tag tag:dev \(access\.tailscale\.tag/);
    expect(() =>
      renderTeamsTailnetPolicy([
        team("acme"),
        team("beta", { tag: "tag:acme-pod" }),
      ]),
    ).toThrow(/both use the tag tag:acme-pod/);
  });

  it("refuses a team that names no group, and says why and how to fix it", () => {
    expect(() =>
      renderTeamsTailnetPolicy([acme, team("beta", { group: null })]),
    ).toThrow(
      /team beta\/factory\.yml: access\.tailscale\.group is not set.*every team names its group.*identity-provider mapping/s,
    );
  });

  it("refuses a team whose pods share the host's tag, and two teams in one group", () => {
    expect(() =>
      renderTeamsTailnetPolicy([acme, team("beta", { podTag: null })]),
    ).toThrow(/team beta\/factory\.yml: access\.tailscale\.podTag is not set/);
    expect(() =>
      renderTeamsTailnetPolicy([
        team("acme", { group: "group:devs" }),
        team("beta", { group: "group:devs" }),
      ]),
    ).toThrow(/both name the group group:devs/);
  });

  it("refuses a group of the wrong shape, with the shape", () => {
    for (const bad of ["acme-devs", "group:Acme", "group:acme_devs", "group:"])
      expect(() => groupOf(teamSpec("acme", { group: bad }))).toThrow(
        /access\.tailscale\.group is .*group:/,
      );
    expect(groupOf(teamSpec("acme"))).toBe("group:acme-devs");
    expect(groupOf(freshSpec())).toBeUndefined();
  });

  it("a host that is not on the tailnet is refused with the team's name", () => {
    const off = {
      ...acme,
      specs: [
        freshSpec({
          access: { provider: "ssh-direct" },
          compute: {
            ...freshSpec().compute,
            firewall: { ssh: true, mosh: false },
          },
        } as never),
      ],
    };
    expect(() => renderTeamsTailnetPolicy([off, beta])).toThrow(
      /team acme\/factory\.yml: host .* does not use Tailscale access/,
    );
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
    expect(renderTailnetPolicy(split)).toBe(expected);
    // one fleet through the several-teams entry point is the same text
    expect(
      renderTeamsTailnetPolicy([{ name: "acme/factory.yml", specs: [split] }]),
    ).toBe(expected);
  });

  it("keeps the shared-tag form too", () => {
    const shared = freshSpec();
    const host = shared.access.tailscale!.tag;
    const text = renderTailnetPolicy(shared);
    expect(text).toContain(`  "${host}": ["autogroup:admin"]\n},`);
    expect(text).toContain(
      `// People reach the host's ssh. The runner and the host share ${host}, so the host can reach its own ssh too.`,
    );
  });

  it("a declared group replaces autogroup:member as the people", () => {
    const s = teamSpec("acme");
    const text = renderTailnetPolicy(s);
    expect(text).not.toContain("autogroup:member");
    expect(text).toContain(`"src": ["group:acme-devs"]`);
    expect(text).toContain("identity-provider mapping");
  });
});

describe("setup tailnet-policy: the gateway cluster rule", () => {
  it("is in the fragment only for a host that is a cluster node, on the cluster port, by tag", () => {
    const plain = renderTeamsTailnetPolicy(both);
    expect(plain).not.toContain("cluster");
    expect(plain).not.toContain("7000");

    const withCluster = renderTeamsTailnetPolicy([
      team("acme", { cluster: true }),
      beta,
    ]);
    const { acls } = policyOf(withCluster);
    const cluster = acls.filter((r) => r.dst.includes("tag:acme-host:7000"));
    expect(cluster).toEqual([
      {
        action: "accept",
        src: ["tag:acme-host"],
        dst: ["tag:acme-host:7000"],
      },
    ]);
    // the other team has none, and no other rule opens the port
    expect(JSON.stringify(acls)).not.toContain("tag:beta-host:7000");
    expect(JSON.stringify(acls.filter((r) => r !== cluster[0]))).not.toContain(
      "7000",
    );
    expect(withCluster).toContain("reach each other's cluster port 7000");
  });

  it("uses the port the spec names, and the single-host fragment gets the rule too", () => {
    const s = teamSpec("acme", { cluster: { port: 7100 } });
    expect(clusterPortOf(s)).toBe(7100);
    expect(clusterPortOf(teamSpec("acme", { cluster: true }))).toBe(7000);
    expect(clusterPortOf(teamSpec("acme"))).toBeUndefined();
    const text = renderTailnetPolicy(s);
    expect(text).toContain(
      `{ "action": "accept", "src": ["tag:acme-host"], "dst": ["tag:acme-host:7100"] }`,
    );
    expect(renderTailnetPolicy(teamSpec("acme"))).not.toContain("cluster");
  });

  it("refuses a node whose pods share its tag, and nodes with different tags", () => {
    expect(() =>
      renderTailnetPolicy(teamSpec("acme", { cluster: true, podTag: null })),
    ).toThrow(/gateway cluster node and its pods join with the host's own tag/);
    const a = teamSpec("acme", { cluster: true, hostId: "acme-1" });
    const b = teamSpec("acme", {
      cluster: true,
      hostId: "acme-2",
      tag: "tag:acme-other",
    });
    expect(() =>
      renderTeamsTailnetPolicy([
        { name: "acme/factory.yml", specs: [a, b] },
        beta,
      ]),
    ).toThrow(/nodes join the tailnet with different tags/);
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
    expect(report).toMatchObject({ missing: [], cross: [], findings: [] });
    expect(teamsReportOk(report)).toBe(true);
    expect(renderTeamsPolicyCheck(report)).toContain(
      "only a team's own people",
    );
  });

  it("reports one team's missing rule on its own, and the other team as fine", () => {
    const report = checkTeamsTailnetPolicy(
      without((d) => d[0]!.startsWith("tag:beta-pod:")),
      both,
    );
    expect(report.missing).toEqual([
      {
        team: "beta/factory.yml",
        why: "no rule lets group:beta-devs reach tag:beta-pod on port 22",
      },
    ]);
    expect(teamsReportOk(report)).toBe(false);
    const text = renderTeamsPolicyCheck(report);
    expect(text).toContain("team acme/factory.yml: its rules are there");
    expect(text).toContain("team beta/factory.yml: 1 rule(s) missing");
  });

  it("reports each team's missing rule separately when both are missing", () => {
    const report = checkTeamsTailnetPolicy({ acls: [] }, both);
    expect(report.missing.map((m) => m.team)).toEqual([
      "acme/factory.yml",
      "beta/factory.yml",
    ]);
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
    expect(report.missing).toEqual([]);
    expect(report.cross).toHaveLength(1);
    expect(report.cross[0]!.why).toBe(
      "group:acme-devs (team acme/factory.yml's people) may open connections to tag:beta-pod, team beta/factory.yml's pods",
    );
    expect(teamsReportOk(report)).toBe(false);
    expect(renderTeamsPolicyCheck(report)).toContain(
      "let one team's people reach another team's pods",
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
    expect(every.cross.map((c) => c.source)).toEqual(["autogroup:member"]);
    expect(every.missing.map((m) => m.team)).toEqual(["acme/factory.yml"]);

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
    expect(shared.cross.map((c) => c.source).sort()).toEqual([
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
    expect(star.cross.map((c) => c.why)).toEqual([
      expect.stringContaining("group:beta-devs"),
    ]);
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
    expect(grant.cross).toHaveLength(1);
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
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.why).toContain("tag:beta-pod (a pod)");
    expect(teamsReportOk(report)).toBe(false);
  });

  it("the cluster rule is expected with a cluster, allowed from the host tag, and reported missing without it", () => {
    const teams = [team("acme", { cluster: true }), beta];
    const printed = policyOf(renderTeamsTailnetPolicy(teams)) as unknown as {
      acls: { dst: string[] }[];
    };
    expect(
      teamsReportOk(
        checkTeamsTailnetPolicy(
          printed as unknown as Record<string, unknown>,
          teams,
        ),
      ),
    ).toBe(true);

    const report = checkTeamsTailnetPolicy(
      {
        acls: printed.acls.filter((r) => !r.dst.includes("tag:acme-host:7000")),
      },
      teams,
    );
    expect(report.missing).toEqual([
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
    expect(wide.findings).toHaveLength(1);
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
    expect(plain.findings).toHaveLength(1);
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
    const readPolicy = jest.fn();
    const r = await tailnetPolicyForTeams({
      files,
      check: false,
      readTeam,
      readPolicy,
    });
    expect(r.code).toBe(0);
    expect(r.out).toBe(renderTeamsTailnetPolicy(both));
    expect(readPolicy).not.toHaveBeenCalled();
  });

  it("--check reads the live policy with the first team's host and exits 1 while a rule is missing", async () => {
    const readPolicy = jest.fn(async () => ({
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
    expect(readPolicy).toHaveBeenCalledWith(acme.specs[0]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("team beta/factory.yml: 1 rule(s) missing");
    expect(r.out).toContain("team acme/factory.yml: its rules are there");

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
    expect(ok.code).toBe(0);
  });

  it("refuses before reading any policy when the teams share a tag", async () => {
    const readPolicy = jest.fn();
    await expect(
      tailnetPolicyForTeams({
        files,
        check: true,
        readTeam: async (f) =>
          f === "acme/factory.yml"
            ? [teamSpec("acme", { podTag: "tag:pods" })]
            : [teamSpec("beta", { podTag: "tag:pods" })],
        readPolicy,
      }),
    ).rejects.toThrow(/both use the tag tag:pods/);
    expect(readPolicy).not.toHaveBeenCalled();
  });
});

// ── the verb ────────────────────────────────────────────────────────────────

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  const i: Io = {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    env: {} as NodeJS.ProcessEnv,
  };
  return { io: i, out, err };
};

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
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), "orchestrator-tailnet-teams-"),
    );
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("prints one fragment for two fleets and exits 0", async () => {
    const a = writeTeam(root, "acme");
    const b = writeTeam(root, "beta");
    const { io: i, out, err } = io();
    const code = await run(["setup", "tailnet-policy", a, "--against", b], i);
    expect(err).toEqual([]);
    expect(code).toBe(0);
    const policy = policyOf(out.join("\n"));
    expect(policy.acls.map((r) => r.src[0])).toEqual(
      expect.arrayContaining(["group:acme-devs", "group:beta-devs"]),
    );
  });

  it("exits 1 naming both fleets when they share a pod tag", async () => {
    const a = writeTeam(root, "acme", { podTag: "tag:pods" });
    const b = writeTeam(root, "beta", { podTag: "tag:pods" });
    const { io: i, err } = io();
    const code = await run(["setup", "tailnet-policy", a, "--against", b], i);
    expect(code).toBe(1);
    expect(err.join("\n")).toContain(a);
    expect(err.join("\n")).toContain(b);
    expect(err.join("\n")).toContain("tag:pods");
  });

  it("exits 1 when a team names no group", async () => {
    const a = writeTeam(root, "acme", { group: null });
    const b = writeTeam(root, "beta", { group: null });
    const { io: i, err } = io();
    expect(await run(["setup", "tailnet-policy", a, "--against", b], i)).toBe(
      1,
    );
    expect(err.join("\n")).toContain("access.tailscale.group is not set");
  });

  it("exits 2 for a usage mistake: no file, --host with it, the same file twice", async () => {
    const a = writeTeam(root, "acme");
    const b = writeTeam(root, "beta");
    const bare = io();
    expect(
      await run(["setup", "tailnet-policy", a, "--against"], bare.io),
    ).toBe(2);
    expect(bare.err.join("\n")).toContain("--against");
    const host = io();
    expect(
      await run(
        ["setup", "tailnet-policy", a, "--against", b, "--host", "x"],
        host.io,
      ),
    ).toBe(2);
    const twice = io();
    expect(
      await run(["setup", "tailnet-policy", a, "--against", a], twice.io),
    ).toBe(2);
    expect(twice.err.join("\n")).toContain("one team is one fleet");
  });

  it("exits 1 naming the file when a fleet cannot be read", async () => {
    const a = writeTeam(root, "acme", { group: null });
    const missing = path.join(root, "nobody", "factory.yml");
    const { io: i, err } = io();
    expect(
      await run(["setup", "tailnet-policy", a, "--against", missing], i),
    ).toBe(1);
    expect(err.join("\n")).toContain(missing);
  });
});
