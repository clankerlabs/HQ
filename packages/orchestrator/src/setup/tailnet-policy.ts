import type { HostSpec } from "../schema/host.js";
import { podTag } from "../container/tailscale.js";
import { usesPrivateNetwork } from "../providers/access/index.js";
import { TailnetGroup } from "../schema/access.js";
import { GATEWAY_CLUSTER_DEFAULT_PORT } from "../schema/gateway-config.js";

/**
 * `orchestrator setup tailnet-policy --host <id> [--ports <a-b>] [--check]`, and for several teams
 * `orchestrator setup tailnet-policy <fleet file> --against <fleet file>... [--ports <a-b>] [--check]`.
 *
 * The tailnet's access policy is the layer that decides who may open a
 * connection to a pod. It lives in the owner's tailnet, so the engine never
 * writes it: this prints the fragment the host spec implies, and `--check`
 * reads the live policy and says whether anything lets the host or a pod open
 * a connection on its own. A host that can start connections to people's
 * devices is a way back into them from a compromised container, which is the
 * one direction a pod must never have.
 *
 * SEVERAL TEAMS on one tailnet: a team is a fleet. Each team names the policy
 * group that holds its people (`access.tailscale.group`) and a pod tag of its
 * own. The merged fragment carries, per team, one rule from that team's group
 * to that team's pod tag. A rule that named "every member" would admit the
 * other team's people, so with several teams a missing group, a missing pod
 * tag, or a group or tag two teams share is refused. A host that is a node of
 * a gateway cluster also gets one rule: its tag reaches its own tag on the
 * cluster port, and nothing else starts from it.
 */
interface PolicyRule {
  action?: string;
  src?: string[];
  dst?: string[];
  ip?: string[];
}

export interface PolicyFinding {
  /** The rule as written, for the message. */
  rule: string;
  /** Which tag it lets start connections. */
  source: string;
  why: string;
}

const DEFAULT_PORTS = "2201-2299";

/** What a pod's rule opens besides the pod ports: ssh. */
const SSH_PORT = 22;

export function tagsOf(spec: HostSpec): { host: string; pod: string } {
  const ts = spec.access.tailscale;
  if (!usesPrivateNetwork(spec) || !ts)
    throw new Error(`host ${spec.id} does not use Tailscale access`);
  return { host: ts.tag, pod: podTag(ts) };
}

/**
 * The policy group the host spec names for its team's people
 * (`access.tailscale.group`), or `undefined`. A value of the wrong shape is
 * refused with the shape, because a rule written from it would name nobody.
 */
export function groupOf(spec: HostSpec): string | undefined {
  const value = (spec.access.tailscale as { group?: unknown } | undefined)
    ?.group;
  if (value === undefined) return undefined;
  const parsed = TailnetGroup.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `host ${spec.id}: access.tailscale.group is ${JSON.stringify(value)}, ${parsed.error.issues[0]?.message ?? "not a policy group"}`,
    );
  return parsed.data;
}

/** The port the host's gateway cluster talks on, or `undefined` when the host is not a cluster node. */
export function clusterPortOf(spec: HostSpec): number | undefined {
  const cluster = spec.gateway?.cluster;
  return cluster ? (cluster.port ?? GATEWAY_CLUSTER_DEFAULT_PORT) : undefined;
}

/**
 * What `validate` says about a host whose pods join with the host's own tag
 * (`access.tailscale.podTag` unset). The host and its pods are then one tag
 * in the tailnet's policy, so the policy cannot allow people in and also keep
 * the host from opening connections to their devices: `--check` cannot pass.
 * Empty for a host that is not on the tailnet or that names a `podTag`.
 */
export function tailnetPolicyWarnings(spec: HostSpec): string[] {
  const ts = spec.access.tailscale;
  if (!usesPrivateNetwork(spec) || !ts || ts.podTag) return [];
  return [
    `host ${spec.id}: access.tailscale.podTag is not set, so pods join the tailnet with the host's own tag (${ts.tag}) and no tailnet policy can keep the host from opening connections to people's devices; \`orchestrator setup tailnet-policy --host ${spec.id} --check\` cannot pass. Set podTag to a tag of its own (for example \`tag:dev-pod\`) and follow "The tailnet policy" in docs/hosts.md`,
  ];
}

// ── the gateway cluster's rule ────────────────────────────────────────────────

interface ClusterNodes {
  /** The one host tag every node of the team's cluster joins with. */
  tag: string;
  /** The cluster ports of those nodes, ascending. */
  ports: number[];
}

/**
 * The cluster rule's tag and ports for the hosts of one team: `undefined` when
 * none of them is a cluster node. The nodes reach each other BY TAG, so they
 * share one host tag, and the pods must not share it (a pod would then reach
 * the cluster port). Both are refused with the field to change.
 */
function clusterNodesOf(
  specs: readonly HostSpec[],
  label: string,
): ClusterNodes | undefined {
  const nodes = specs.filter((s) => clusterPortOf(s) !== undefined);
  if (!nodes.length) return undefined;
  const tags = [...new Set(nodes.map((s) => tagsOf(s).host))];
  if (tags.length > 1)
    throw new Error(
      `${label}: the gateway cluster's nodes join the tailnet with different tags (${tags.join(", ")}). The nodes reach each other by tag, so give every node of one cluster the same access.tailscale.tag`,
    );
  const bad = nodes.find((s) => tagsOf(s).pod === tags[0]);
  if (bad)
    throw new Error(
      `${label}: host ${bad.id} is a gateway cluster node and its pods join with the host's own tag (${tags[0]}), so a pod could open a connection to the cluster port. Set access.tailscale.podTag to a tag of its own (for example \`tag:dev-pod\`)`,
    );
  const ports = [...new Set(nodes.map((s) => clusterPortOf(s)!))].sort(
    (a, b) => a - b,
  );
  return { tag: tags[0]!, ports };
}

// ── printing the fragment ─────────────────────────────────────────────────────

interface AclLine {
  comment: string;
  rule: string;
}

/** The `"acls": [ ... ]` block, a comment above each rule and a comma after all but the last. */
function aclBlock(rules: readonly AclLine[]): string[] {
  return [
    `"acls": [`,
    ...rules.flatMap((r, i) => [
      `  // ${r.comment}`,
      `  ${r.rule}${i < rules.length - 1 ? "," : ""}`,
    ]),
    `]`,
  ];
}

const tagOwnersBlock = (tags: readonly string[]): string[] => [
  `"tagOwners": {`,
  ...tags.map(
    (t, i) => `  "${t}": ["autogroup:admin"]${i < tags.length - 1 ? "," : ""}`,
  ),
  `},`,
];

const clusterComment = (c: ClusterNodes): string =>
  `Gateway nodes (${c.tag}) reach each other's cluster port${c.ports.length > 1 ? "s" : ""} ${c.ports.join(", ")}, by tag, and nothing else.`;

const clusterRule = (c: ClusterNodes): string =>
  `{ "action": "accept", "src": ["${c.tag}"], "dst": ["${c.tag}:${c.ports.join(",")}"] }`;

const GROUP_NOTE = (what: string): string =>
  `// ${what} Who is IN a group is your tailnet admin's identity-provider mapping: a policy names tailnet users and groups, not GitHub logins.`;

/** The policy fragment: tag owners and the few rules that let people (and the runner) in. */
export function renderTailnetPolicy(
  spec: HostSpec,
  ports: string = DEFAULT_PORTS,
): string {
  const { host, pod } = tagsOf(spec);
  const group = groupOf(spec);
  const who = group ?? "autogroup:member";
  const cluster = clusterNodesOf([spec], `host ${spec.id}`);
  const tags = [...new Set([host, pod])];
  const rules: AclLine[] = [
    {
      comment: `People reach their pods: ssh on the pod's own ports, and mosh.`,
      rule: `{ "action": "accept", "src": ["${who}"], "dst": ["${pod}:22,${ports},60000-61000"] }`,
    },
    pod === host
      ? {
          comment: `People reach the host's ssh. The runner and the host share ${host}, so the host can reach its own ssh too.`,
          rule: `{ "action": "accept", "src": ["${who}", "${host}"], "dst": ["${host}:22"] }`,
        }
      : {
          comment: `People and the runner (which joins with ${host}) reach the host's ssh.`,
          rule: `{ "action": "accept", "src": ["${who}", "${host}"], "dst": ["${host}:22"] }`,
        },
    ...(cluster
      ? [{ comment: clusterComment(cluster), rule: clusterRule(cluster) }]
      : []),
  ];
  const lines = [
    `// Policy fragment for host ${spec.id}. Merge it into your tailnet's policy file; the engine never writes it.`,
    `// Nothing here has the host or a pod as a SOURCE except the host's own ssh (the converge runs from a runner that joins with ${host})${cluster ? " and the gateway nodes' cluster port" : ""}.`,
    ...(group ? [GROUP_NOTE(`${group} holds this team's people.`)] : []),
    ...tagOwnersBlock(tags),
    ...aclBlock(rules),
  ];
  return `${lines.join("\n")}\n`;
}

// ── several teams ─────────────────────────────────────────────────────────────

/** One team: its label in messages (its fleet file) and the hosts of its fleet that are on the tailnet. */
export interface TailnetTeam {
  name: string;
  specs: HostSpec[];
}

interface TeamPlan {
  name: string;
  group: string | undefined;
  hostTags: string[];
  podTags: string[];
  cluster: ClusterNodes | undefined;
}

/**
 * What the teams need before a merged fragment can mean anything, and the
 * refusals that keep one team's rule from admitting another team's people:
 * every team names its group and a pod tag of its own, and no group and no tag
 * (host or pod) belongs to two teams. A refusal names both teams and the field.
 */
function planTeams(teams: readonly TailnetTeam[]): TeamPlan[] {
  const several = teams.length > 1;
  const plans: TeamPlan[] = teams.map((t) => {
    if (!t.specs.length)
      throw new Error(`team ${t.name}: its fleet names no host on the tailnet`);
    const tags = t.specs.map((s) => {
      try {
        return tagsOf(s);
      } catch (e) {
        throw new Error(`team ${t.name}: ${(e as Error).message}`);
      }
    });
    const groups = [
      ...new Set(
        t.specs
          .map((s) => groupOf(s))
          .filter((g): g is string => g !== undefined),
      ),
    ];
    if (groups.length > 1)
      throw new Error(
        `team ${t.name}: its hosts name different groups (${groups.join(", ")}); a team has one group, so give every host of the fleet the same access.tailscale.group`,
      );
    if (several) {
      if (!groups.length)
        throw new Error(
          `team ${t.name}: access.tailscale.group is not set (host ${t.specs[0]!.id}). With several teams on one tailnet every team names its group, for example \`group:acme-devs\`: a rule for "every member" would admit the other teams' people. Put that team's people in the group in your tailnet's identity-provider mapping`,
        );
      const shared = t.specs.find((s) => !s.access.tailscale?.podTag);
      if (shared)
        throw new Error(
          `team ${t.name}: access.tailscale.podTag is not set (host ${shared.id}). With several teams on one tailnet every team's pods join with a tag of their own (for example \`tag:acme-pod\`), because the rule for a team's people names that tag`,
        );
    }
    return {
      name: t.name,
      group: groups[0],
      hostTags: [...new Set(tags.map((x) => x.host))],
      podTags: [...new Set(tags.map((x) => x.pod))],
      cluster: clusterNodesOf(t.specs, `team ${t.name}`),
    };
  });

  for (let i = 0; i < plans.length; i++)
    for (let j = i + 1; j < plans.length; j++) {
      const a = plans[i]!;
      const b = plans[j]!;
      if (a.group !== undefined && a.group === b.group)
        throw new Error(
          `teams ${a.name} and ${b.name} both name the group ${a.group} (access.tailscale.group): one group is one set of people, so each team's rule would admit the other's. Give each team its own group`,
        );
      for (const tag of [...a.hostTags, ...a.podTags]) {
        if (![...b.hostTags, ...b.podTags].includes(tag)) continue;
        const kindOf = (p: TeamPlan) =>
          p.podTags.includes(tag) ? "podTag" : "tag";
        throw new Error(
          `teams ${a.name} and ${b.name} both use the tag ${tag} (access.tailscale.${kindOf(a)} in the one, access.tailscale.${kindOf(b)} in the other): a rule for one team's group would admit the other team's people to it. Give each team tags of its own, for example \`tag:acme-pod\` and \`tag:beta-pod\``,
        );
      }
    }
  return plans;
}

const labelOf = (plans: readonly TeamPlan[]): string =>
  plans.map((p) => p.name).join(", ");

/**
 * The fragment for the teams of one tailnet. One team with one host prints
 * exactly what `renderTailnetPolicy` prints for that host; several teams
 * print one merged fragment: per team a `tagOwners` entry for its tags, one
 * rule from the team's group to the team's pod tag (ssh, the pod ports, mosh),
 * the host's ssh for that group and the runner, and, for a team whose hosts
 * are gateway cluster nodes, the one rule that lets the nodes reach each
 * other's cluster port by tag.
 */
export function renderTeamsTailnetPolicy(
  teams: readonly TailnetTeam[],
  ports: string = DEFAULT_PORTS,
): string {
  const plans = planTeams(teams);
  if (teams.length === 1 && teams[0]!.specs.length === 1)
    return renderTailnetPolicy(teams[0]!.specs[0]!, ports);
  const tags = [
    ...new Set(plans.flatMap((p) => [...p.hostTags, ...p.podTags])),
  ];
  const rules: AclLine[] = plans.flatMap((p) => {
    const who = p.group ?? "autogroup:member";
    const hosts = p.hostTags.filter((h) => !p.podTags.includes(h));
    return [
      ...p.podTags.map((pod) => ({
        comment: `Team ${p.name}: ${who} reaches the team's pods (${pod}): ssh on the pod's own ports, and mosh.`,
        rule: `{ "action": "accept", "src": ["${who}"], "dst": ["${pod}:22,${ports},60000-61000"] }`,
      })),
      ...hosts.map((host) => ({
        comment: `Team ${p.name}: ${who} and the runner (which joins with ${host}) reach the team's host ssh.`,
        rule: `{ "action": "accept", "src": ["${who}", "${host}"], "dst": ["${host}:22"] }`,
      })),
      ...(p.cluster
        ? [
            {
              comment: `Team ${p.name}: ${clusterComment(p.cluster)}`,
              rule: clusterRule(p.cluster),
            },
          ]
        : []),
    ];
  });
  const anyCluster = plans.some((p) => p.cluster);
  const lines = [
    `// Policy fragment for ${plans.length === 1 ? "one team" : `${plans.length} teams on one tailnet`}: ${labelOf(plans)}. Merge it into your tailnet's policy file; the engine never writes it.`,
    `// Each team's rule lets that team's group reach that team's pods and no other team's.`,
    GROUP_NOTE(
      `The groups are ${plans.map((p) => p.group ?? "autogroup:member").join(", ")}.`,
    ),
    `// Nothing here has a host or a pod as a SOURCE except each host's own ssh (the converge runs from a runner that joins with the host's tag)${anyCluster ? " and the gateway nodes' cluster port, to each other by tag" : ""}.`,
    ...tagOwnersBlock(tags),
    ...aclBlock(rules),
  ];
  return `${lines.join("\n")}\n`;
}

// ── reading a live policy ─────────────────────────────────────────────────────

const asList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

interface AcceptRule {
  src: string[];
  dst: string[];
  ip: string[] | undefined;
  /** The rule as written, for messages. */
  text: string;
}

/** The accept rules of `acls` and `grants`: a `*` source counts, a deny rule does not. */
function acceptRules(policy: Record<string, unknown>): AcceptRule[] {
  const out: AcceptRule[] = [];
  for (const r of (policy.acls as PolicyRule[] | undefined) ?? []) {
    if (r.action !== undefined && r.action !== "accept") continue;
    out.push({
      src: asList(r.src),
      dst: asList(r.dst),
      ip: undefined,
      text: JSON.stringify(r),
    });
  }
  for (const g of (policy.grants as PolicyRule[] | undefined) ?? [])
    out.push({
      src: asList(g.src),
      dst: asList(g.dst),
      ip: g.ip === undefined ? undefined : asList(g.ip),
      text: JSON.stringify(g),
    });
  return out;
}

/** Does a port list (`22`, `2201-2299,60000-61000`, `*`) include `port`? */
function portsInclude(list: string, port: number): boolean {
  return list.split(",").some((item) => {
    if (item === "*") return true;
    const [lo, hi] = item.split("-").map((n) => Number.parseInt(n, 10));
    if (lo === undefined || Number.isNaN(lo)) return false;
    return (
      port >= lo && port <= (hi === undefined || Number.isNaN(hi) ? lo : hi)
    );
  });
}

/** What a grant's `ip` list allows: `*`, `tcp`, or a tcp port list that includes `port`. */
function ipAllows(ip: readonly string[], port: number): boolean {
  return ip.some((e) => {
    if (e === "*" || e === "tcp") return true;
    if (e.startsWith("tcp:")) return portsInclude(e.slice(4), port);
    return /^[0-9*]/.test(e) && portsInclude(e, port);
  });
}

/** The ports part a `dst` entry gives `tag` (`*` for all), or `null` when the entry names something else. */
function portsFor(dst: string, tag: string): string | null {
  if (dst === "*" || dst === tag) return "*";
  if (dst.startsWith("*:")) return dst.slice(2);
  if (dst.startsWith(`${tag}:`)) return dst.slice(tag.length + 1);
  return null;
}

/** Does the rule let its sources open a connection to `tag`, on `port` (any port when omitted)? */
function reaches(rule: AcceptRule, tag: string, port?: number): boolean {
  return rule.dst.some((d) => {
    const ports = portsFor(d, tag);
    if (ports === null || ports === "") return false;
    if (port === undefined) return true;
    return (
      portsInclude(ports, port) &&
      (rule.ip === undefined || ipAllows(rule.ip, port))
    );
  });
}

/** Is `dst` entry one of the host's own: its tag and only ports in `allowed`? */
function onlyPorts(
  d: string,
  tag: string,
  allowed: readonly number[],
): boolean {
  if (!d.startsWith(`${tag}:`)) return false;
  const wanted = new Set(allowed.map(String));
  return d
    .slice(tag.length + 1)
    .split(",")
    .every((p) => wanted.has(p));
}

/**
 * What in a policy lets the host or a pod START a connection to something it
 * should not. `acls` and `grants` are both read. A wildcard source counts: `*`
 * includes tagged devices. The host's own tag may start one thing: its ssh,
 * and, on a gateway cluster node, a connection to the cluster port (the nodes
 * reach each other by tag). `clusterPorts` names more cluster ports when the
 * team's other nodes use another one.
 */
export function checkTailnetPolicy(
  policy: Record<string, unknown>,
  spec: HostSpec,
  clusterPorts: readonly number[] = [],
): PolicyFinding[] {
  const { host, pod } = tagsOf(spec);
  const own = clusterPortOf(spec);
  const hostPorts = [
    SSH_PORT,
    ...(own === undefined ? [] : [own]),
    ...clusterPorts,
  ];
  const findings: PolicyFinding[] = [];
  for (const { src, dst, text } of acceptRules(policy)) {
    const wild = src.includes("*");
    for (const tag of [...new Set([host, pod])]) {
      if (!wild && !src.includes(tag)) continue;
      const isHostTag = tag === host;
      // The one allowed use of the host's tag as a source: the runner's ssh to the host itself
      // (and the cluster port of a cluster node), and only when no pod shares the tag.
      const allowed =
        !wild &&
        isHostTag &&
        pod !== host &&
        dst.length > 0 &&
        dst.every((d) => onlyPorts(d, host, hostPorts));
      if (allowed) continue;
      findings.push({
        rule: text,
        source: wild ? "*" : tag,
        why: wild
          ? `a wildcard source includes ${host} and ${pod}, so the host and every pod may open connections`
          : isHostTag
            ? `${host} (the host${pod === host ? " and the pods, which share its tag" : ""}) may open connections to ${dst.join(", ") || "nothing named"}`
            : `${pod} (a pod) may open connections to ${dst.join(", ") || "nothing named"}`,
      });
    }
  }
  return findings;
}

export function renderPolicyCheck(
  findings: readonly PolicyFinding[],
  spec: HostSpec,
): string {
  const { host, pod } = tagsOf(spec);
  if (!findings.length)
    return `tailnet policy: nothing lets ${host}${pod === host ? "" : ` or ${pod}`} open a connection of its own (${pod === host ? "the host and the pods share one tag; give pods their own with access.tailscale.podTag to also keep the host from reaching them" : "pods and the host are separate tags"}).`;
  return [
    `tailnet policy: ${findings.length} rule(s) let the host or a pod start a connection:`,
    ...findings.flatMap((f) => [`  - ${f.why}`, `    ${f.rule}`]),
  ].join("\n");
}

// ── checking several teams ────────────────────────────────────────────────────

/** A rule a team needs and the live policy does not have. */
interface MissingRule {
  team: string;
  why: string;
}

export interface TeamsPolicyReport {
  teams: string[];
  /** Per team, the rules the fragment prints that the live policy lacks. */
  missing: MissingRule[];
  /** Rules that let one team's people (or everyone) reach another team's pods. */
  cross: PolicyFinding[];
  /** Rules that let a host or a pod start a connection of its own. */
  findings: PolicyFinding[];
}

export const teamsReportOk = (r: TeamsPolicyReport): boolean =>
  !r.missing.length && !r.cross.length && !r.findings.length;

/**
 * The live policy against the teams: each team's missing rules, reported one
 * team at a time; any rule that lets a group reach a pod tag that is not its
 * team's (another team's group, `autogroup:member` or `*`); and everything the
 * single-host check finds for each host. Pure over the policy and the specs.
 */
export function checkTeamsTailnetPolicy(
  policy: Record<string, unknown>,
  teams: readonly TailnetTeam[],
): TeamsPolicyReport {
  const plans = planTeams(teams);
  const rules = acceptRules(policy);
  const missing: MissingRule[] = [];
  const cross: PolicyFinding[] = [];
  const findings: PolicyFinding[] = [];
  const seen = new Set<string>();

  for (const [i, plan] of plans.entries()) {
    const who = plan.group ?? "autogroup:member";
    for (const pod of plan.podTags)
      if (!rules.some((r) => r.src.includes(who) && reaches(r, pod, SSH_PORT)))
        missing.push({
          team: plan.name,
          why: `no rule lets ${who} reach ${pod} on port ${SSH_PORT}`,
        });
    if (plan.cluster) {
      const { tag, ports } = plan.cluster;
      for (const port of ports)
        if (!rules.some((r) => r.src.includes(tag) && reaches(r, tag, port)))
          missing.push({
            team: plan.name,
            why: `no rule lets the gateway nodes (${tag}) reach each other on the cluster port ${port}`,
          });
    }

    // Who else may reach this team's pods: another team's group, every member, anyone.
    const foreign = new Map<string, string>([
      ["*", "everyone, tagged devices included"],
      [
        "autogroup:member",
        "every member of the tailnet, the other teams' people among them",
      ],
    ]);
    for (const [j, other] of plans.entries())
      if (j !== i && other.group)
        foreign.set(other.group, `team ${other.name}'s people`);
    for (const pod of plan.podTags)
      for (const r of rules) {
        if (!reaches(r, pod)) continue;
        for (const [src, who2] of foreign) {
          if (!r.src.includes(src) || src === who) continue;
          cross.push({
            rule: r.text,
            source: src,
            why: `${src} (${who2}) may open connections to ${pod}, team ${plan.name}'s pods`,
          });
        }
      }
  }

  const clusterPorts = new Map<string, number[]>();
  for (const plan of plans)
    if (plan.cluster) clusterPorts.set(plan.name, plan.cluster.ports);
  for (const t of teams)
    for (const spec of t.specs)
      for (const f of checkTailnetPolicy(
        policy,
        spec,
        clusterPorts.get(t.name) ?? [],
      )) {
        const key = `${f.source}\n${f.rule}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(f);
      }
  return { teams: plans.map((p) => p.name), missing, cross, findings };
}

export function renderTeamsPolicyCheck(report: TeamsPolicyReport): string {
  if (teamsReportOk(report))
    return `tailnet policy: each of the ${report.teams.length} team(s) (${report.teams.join(", ")}) has its rules, only a team's own people reach its pods, and nothing lets a host or a pod open a connection of its own.`;
  const lines: string[] = [];
  for (const team of report.teams) {
    const mine = report.missing.filter((m) => m.team === team);
    lines.push(
      mine.length
        ? `team ${team}: ${mine.length} rule(s) missing`
        : `team ${team}: its rules are there`,
      ...mine.map((m) => `  - ${m.why}`),
    );
  }
  if (report.cross.length)
    lines.push(
      `${report.cross.length} rule(s) let one team's people reach another team's pods:`,
      ...report.cross.flatMap((f) => [`  - ${f.why}`, `    ${f.rule}`]),
    );
  if (report.findings.length)
    lines.push(
      `${report.findings.length} rule(s) let a host or a pod start a connection:`,
      ...report.findings.flatMap((f) => [`  - ${f.why}`, `    ${f.rule}`]),
    );
  return ["tailnet policy: not as the fragment says", ...lines].join("\n");
}

/**
 * `setup tailnet-policy <fleet file> --against <fleet file>...`: reads each
 * fleet's hosts (`readTeam`), prints the merged fragment or, with `check`,
 * reads the live policy with the first team's first host (`readPolicy`) and
 * reports each team. `code` is the exit code: 1 while a rule is missing or lets
 * a team's people into another team's pods or lets a host or a pod start a
 * connection.
 */
export async function tailnetPolicyForTeams(opts: {
  files: readonly string[];
  ports?: string | undefined;
  check: boolean;
  readTeam: (file: string) => Promise<HostSpec[]>;
  readPolicy: (spec: HostSpec) => Promise<Record<string, unknown>>;
}): Promise<{ out: string; code: number }> {
  const teams: TailnetTeam[] = [];
  for (const file of opts.files)
    teams.push({ name: file, specs: await opts.readTeam(file) });
  if (!opts.check)
    return {
      out: renderTeamsTailnetPolicy(teams, opts.ports ?? DEFAULT_PORTS),
      code: 0,
    };
  // A refusal needs no network: plan the teams before the policy is read.
  planTeams(teams);
  const first = teams[0]?.specs[0];
  if (!first)
    throw new Error(`team ${teams[0]?.name}: no host to read the policy with`);
  const report = checkTeamsTailnetPolicy(await opts.readPolicy(first), teams);
  return {
    out: renderTeamsPolicyCheck(report),
    code: teamsReportOk(report) ? 0 : 1,
  };
}
