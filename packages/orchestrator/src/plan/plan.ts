import { composeVolumes } from "../pod/build.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import type { HostSpec } from "../schema/host.ts";
import { requiredSecrets, type RequiredSecret } from "../schema/preflight.ts";
import {
  sumPod,
  type HostRequirements,
  type PodHostRequirements,
} from "../schema/host-requirements.ts";
import {
  allocateSshPorts,
  coordinationRepo,
  memberName,
  normaliseRepoUrl,
  POD_DEFAULT_PIDS,
  POD_WORKSPACE_DIR,
  type FleetPod,
  type SshLedger,
} from "../schema/fleet.ts";
import type { FleetRead } from "../fleet/read.ts";
import { POD_NET_SERVICE, VOLUME_KEYS } from "../pod/names.ts";
import { appHostname, hostServesApp } from "../schema/gateway-config.ts";
import { renderTemplate } from "../schema/template.ts";

/**
 * `orchestrator plan` — what a provision WOULD produce for one developer, computed
 * offline from the two specs. No cloud call, no Pulumi: this is the part of
 * the plan that can be reviewed in a PR, and it is what the container
 * engine renders for real (same hostnames, same routes, same env keyset).
 *
 * The compose project name is the ADOPTION CONTRACT: `dev-{user}` when `hostnames.default` is the legacy
 * `dev-{user}.{zone}` shape, else `{user}-{repo}` — so `docker compose up -d`
 * over a legacy `dev-<user>` project reconciles instead of recreating.
 */
interface RenderedRoute {
  port: number;
  name: string;
  hostname: string;
  kind: "default" | "subdomain" | "path";
  paths?: string[];
  public: boolean;
}

export interface ContainerPlan {
  user: string;
  repo: string;
  zone: string;
  hostname: string;
  project: string;
  tailscaleHostname?: string;
  routes: RenderedRoute[];
  portHostnames: Record<string, string>;
  env: {
    static: string[];
    templated: Record<string, string>;
    secrets: string[];
    computed: string[];
    resources: string[];
    postgres: string[];
  };
  requiredSecrets: RequiredSecret[];
  hooks: { postClone: number; provision: number; sync: number };
  volumes: string[];
  coordination?: {
    space: string;
    actorLabel: string;
  };
  /** Where this container's routes point when it is a POD member (`dev-{user}-net-1`); absent for a single container. */
  target?: string;
}

/**
 * The POD's own volumes: `tailscale-state` is the EXISTING legacy
 * volume, reused by `net` so the pod keeps the developer's tailnet node key
 * (same device, same IP — no `-1`); `pod-state` holds the shared ssh host
 * keys and the select RESULT (net writes it, every member reads it `:ro`);
 * `pod-requests` is where a member drops a select REQUEST (rw for members,
 * net only reads and unlinks there — net never creates a file by name in a
 * directory a member's root can write); `workspace-data` is `/workspace`,
 * the shared root every member mounts — the workspace clones, the sibling
 * mount points and the root's tool-server file live there (always rendered, with or
 * without a workspace entry). Every member's four
 * keys are the legacy names prefixed by its service (`<svc>-repo-data`, …,
 * `podMemberVolumes`).
 */
export const POD_VOLUME_KEYS = [
  "tailscale-state",
  "pod-state",
  "pod-requests",
  "workspace-data",
] as const;

/**
 * Service names a member may not take: `net` is the pod's, `redis` /
 * `redis-rest` / `s3` / `s3-init` are the sidecar suffixes, `egress` is the
 * egress proxy sidecar, and `routes` is
 * the pod's pre-rendered routes directory (`<dir>/routes/`, beside
 * `<dir>/<svc>/`).
 */
export const POD_RESERVED_SERVICE_NAMES = [
  "net",
  "redis",
  "redis-rest",
  "s3",
  "s3-init",
  "routes",
  "egress",
] as const;

/**
 * File names of the pod's shared root (`/workspace`): the agent
 * files every member sees and the lock. A member or workspace by one of
 * these names would be mounted over — or under — them. Compared lower-cased.
 */
export const POD_ROOT_FILE_NAMES = [
  "claude.md",
  "agents.md",
  ".claude",
  ".codex",
  ".mcp.json",
  ".factory",
  ".factory.lock",
] as const;

export function projectName(manifest: ResolvedManifest, user: string): string {
  return manifest.hostnames.default === "dev-{user}.{zone}"
    ? `dev-${user}`
    : `${user}-${manifest.repo.name}`;
}

/**
 * The pod's compose project — the first label of the rendered apex
 * (`dev-{user}.{zone}` → `dev-alice`), so the `dev-<user>` project,
 * lock file and on-host directory are the pod's own. The schema guarantees the template carries `{user}`
 * and no `{repo}`, so one developer renders one project.
 */
export function podProjectName(
  podHostnamesDefault: string,
  user: string,
): string {
  return renderTemplate(podHostnamesDefault, { user, repo: "", zone: "" })
    .split(".")[0]!
    .replace(/-+$/, "");
}

/** `dev-alice` → `dev-alice-net-1`: the compose-named container that owns the pod's network namespace. */
export function podNetContainerName(project: string): string {
  return `${project}-${POD_NET_SERVICE}-1`;
}

/** `dev-alice` + `web` → `dev-alice-web-1`. */
function podMemberContainerName(project: string, service: string): string {
  return `${project}-${service}-1`;
}

/** A member's volume keys: the four legacy names (no `tailscale-state` — that is the pod's) prefixed by its service, plus `redis-data` with `services.redis` and `s3-data` with `services.s3`. */
export function podMemberVolumes(
  service: string,
  manifest: ResolvedManifest,
): string[] {
  return [
    `${service}-repo-data`,
    `${service}-postgres-data`,
    `${service}-ssh-keys`,
    `${service}-docker-data`,
    ...(manifest.services.redis ? [`${service}-redis-data`] : []),
    ...(manifest.services.s3 ? [`${service}-s3-data`] : []),
    ...composeVolumes(manifest, `${service}-`),
  ];
}

type ReservedBy =
  | "its gateway"
  | "the app it serves"
  | "its tools server"
  | "its check cache";

/**
 * Hostnames the HOST serves itself and no container may render: today the
 * gateway's (`gateway.host`, a protected CNAME + a Traefik router the host
 * program owns). A container that planned one of these would win Traefik's
 * routing (its router outranks the gateway's catch-all) and, because the
 * gateway record carries the same ownership tag as container records, its
 * `teardown` would delete the gateway's own record. Checked by `planContainer` — the one path every
 * container verb goes through — and again by the DNS publisher.
 *
 * The reserved names with what holds each: the gateway's, and on a host that
 * serves the web app itself (`gateway.app.serve: host`) the app's too — the
 * host has a router for it, and a container that claimed the name would be
 * handed everyone's sign-in. So is the tools server's (`gateway.tools.host`).
 */
function reservedNames(
  host: HostSpec,
): { hostname: string; what: ReservedBy }[] {
  if (!host.gateway) return [];
  return [
    { hostname: host.gateway.host.toLowerCase(), what: "its gateway" },
    ...(hostServesApp(host) && appHostname(host) !== host.gateway.host
      ? [
          {
            hostname: appHostname(host).toLowerCase(),
            what: "the app it serves" as const,
          },
        ]
      : []),
    ...(host.gateway.tools
      ? [
          {
            hostname: host.gateway.tools.host.toLowerCase(),
            what: "its tools server" as const,
          },
        ]
      : []),
    ...(host.gateway.checkCache
      ? [
          {
            hostname: host.gateway.checkCache.host.toLowerCase(),
            what: "its check cache" as const,
          },
        ]
      : []),
  ];
}

export class ReservedHostnameError extends Error {
  readonly hostname: string;
  readonly host: string;

  constructor(
    hostname: string,
    host: string,
    what: ReservedBy = "its gateway",
  ) {
    super(
      `hostname \`${hostname}\` is reserved by host \`${host}\` (${what}) — no container may claim it; pick a different user/template or move gateway`,
    );
    this.hostname = hostname;
    this.host = host;

    this.name = "ReservedHostnameError";
  }
}

export function assertNotReserved(hostnames: string[], host: HostSpec): void {
  const reserved = reservedNames(host);
  for (const h of hostnames) {
    const hit = reserved.find((r) => r.hostname === h.toLowerCase());
    if (hit) throw new ReservedHostnameError(h, host.id, hit.what);
  }
}

/**
 * What a POD member's plan takes from the pod instead of its own file
 * the pod's hostname templates (one apex for every member),
 * the pod's compose project, the pod's one tailnet device, and the `net`
 * container its routes point at. Absent every field, `planContainer` is
 * the single-container plan, byte for byte.
 */
export interface PlanContainerOptions {
  hostnames?: { default: string; port: string } | undefined;
  project?: string | undefined;
  tailscaleHostname?: string | undefined;
  target?: string | undefined;
}

export function planContainer(
  manifest: ResolvedManifest,
  host: HostSpec,
  user: string,
  zoneOverride?: string,
  opts: PlanContainerOptions = {},
): ContainerPlan {
  const zone = zoneOverride ?? manifest.hostnames.zone ?? host.dns.zones[0]!;
  const repo = manifest.repo.name;
  const base = { user, repo, zone };
  const templates = opts.hostnames ?? manifest.hostnames;
  const hostname = renderTemplate(templates.default, base);

  const portHostnames: Record<string, string> = {};
  const routes: RenderedRoute[] = [];
  for (const p of manifest.ports) {
    if (p.default) {
      portHostnames[p.name] = hostname;
      routes.push({
        port: p.port,
        name: p.name,
        hostname,
        kind: "default",
        public: p.public,
      });
    } else if (p.pathRouted) {
      portHostnames[p.name] = hostname;
      const paths = [
        ...(p.pathPrefixes ?? []).map((x) => `PathPrefix(${x})`),
        ...(p.pathRegexps ?? []).map((x) => `PathRegexp(${x})`),
      ];
      routes.push({
        port: p.port,
        name: p.name,
        hostname,
        kind: "path",
        paths,
        public: p.public,
      });
    } else if (p.public) {
      const h = renderTemplate(templates.port, {
        ...base,
        port: p.name,
      });
      portHostnames[p.name] = h;
      routes.push({
        port: p.port,
        name: p.name,
        hostname: h,
        kind: "subdomain",
        public: true,
      });
    } else {
      // A private port has NO hostname: no DNS record, no Traefik route. It
      // is reachable from inside the container (and over Tailscale) only.
      routes.push({
        port: p.port,
        name: p.name,
        hostname: "",
        kind: "subdomain",
        public: false,
      });
    }
  }

  assertNotReserved(
    routes.map((r) => r.hostname).filter((h) => h.length > 0),
    host,
  );

  const templated: Record<string, string> = {};
  for (const [k, v] of Object.entries(manifest.env.templated)) {
    const values = {
      ...base,
      hostname,
      portHostnames,
      ...(host.ingress.accountId
        ? { hostAccountId: host.ingress.accountId }
        : {}),
    };
    templated[k] = renderTemplate(v, values);
  }

  const resources = [
    ...manifest.resources.r2.flatMap((r) =>
      Object.values(r.exports).filter((x): x is string => !!x),
    ),
    ...manifest.resources.upstash.flatMap((r) =>
      Object.values(r.exports).filter((x): x is string => !!x),
    ),
  ];

  const plan: ContainerPlan = {
    ...base,
    hostname,
    project: opts.project ?? projectName(manifest, user),
    routes,
    portHostnames,
    env: {
      static: Object.keys(manifest.env.static),
      templated,
      secrets: [...manifest.env.secrets],
      computed: manifest.env.computed.flatMap((c) => c.exports),
      resources,
      postgres: manifest.services.postgres
        ? Object.keys(manifest.services.postgres.exports)
        : [],
    },
    requiredSecrets: requiredSecrets(host, manifest),
    hooks: {
      postClone: manifest.hooks.postClone.length,
      provision: manifest.hooks.provision.length,
      sync: manifest.hooks.sync.length,
    },
    // The five base volume keys (`VOLUME_KEYS`) plus `redis-data` / `s3-data` when
    // services.redis / services.s3 are on (pod/build.ts puts the same list in the model).
    volumes: [
      ...VOLUME_KEYS,
      ...(manifest.services.redis ? ["redis-data"] : []),
      ...(manifest.services.s3 ? ["s3-data"] : []),
      ...composeVolumes(manifest),
    ],
  };
  if (usesPrivateNetwork(host)) {
    // A pod member has no device of its own: the pod's `net` holds the one
    // device, and no other name may appear in the plan.
    plan.tailscaleHostname =
      opts.tailscaleHostname ??
      (manifest.access.tailscale
        ? renderTemplate(manifest.access.tailscale.hostname, base)
        : hostname.split(".")[0]!);
  }
  if (manifest.coordination) {
    plan.coordination = {
      space: manifest.coordination.space,
      actorLabel: renderTemplate(manifest.coordination.actorLabel, base),
    };
  }
  if (opts.target !== undefined) plan.target = opts.target;
  return plan;
}

// ── the pod ────────────────────────────────────────────────────

export interface PodMemberPlan {
  kind: "container";
  slug: string;
  url: string;
  /** `repo.name` — the compose service. */
  name: string;
  service: string;
  /** `dev-{user}-<service>-1`. */
  container: string;
  /** This member's sshd port on the pod's one tailnet address. */
  sshPort: number;
  /** Every declared port number (public, path-routed and private) — pairwise disjoint across members. */
  ports: number[];
  /** The default port's `health`, `/` otherwise — what a switch to this member probes. */
  health: string;
  /** This member's public hostnames (the apex + its port names), in route order. */
  hostnames: string[];
  /**
   * `shared`: the member joins `net`'s network namespace (the default).
   * `isolated` (`repos[].pod.isolated`): its OWN namespace on the pod's
   * egress network, whose only exit is the pod's egress proxy; it is never
   * the selection and is reached with `ssh -J` through the pod.
   */
  netns: "shared" | "isolated";
  preserveVolumes: boolean;
  /** `<service>-repo-data`, `<service>-postgres-data`, `<service>-ssh-keys`, `<service>-docker-data` (+ `-redis-data`, `-s3-data`). */
  volumes: string[];
  /**
   * `/workspace/<name>` — where every member (this one included) sees this
   * checkout when it is a sibling. The member's own working tree
   * is at its manifest's `repo.path`; this is the same volume mounted a
   * second time. Present on every member; whether it is MOUNTED elsewhere is
   * `sibling` and the pod's `siblings`.
   */
  path: string;
  /** `repos[].pod.sibling` (default true): this checkout is mounted in every member while `pod.siblings` is on. */
  sibling: boolean;
  fleet: { ref: string; sha: string; devcontainerPath: string };
  /** The team that owns the entry (`owner:` in the fleet file), when it names one. */
  owner?: string | undefined;
  /** The member's own container plan, rendered with the POD's templates, project, device and target. */
  plan: ContainerPlan;
  hostRequirements?: HostRequirements | undefined;
  /** `on-demand` when the entry says `pod.start: on-demand` and a developer has started it (absent = always on). */
  start?: "on-demand" | undefined;
}

export interface PodWorkspacePlan {
  kind: "workspace";
  slug: string;
  url: string;
  /** The last segment of the url, lower-cased — the clone directory. */
  name: string;
  /** `/workspace/<name>` on the shared `workspace-data` volume. */
  path: string;
  sha: string;
  fleet: { ref: string; sha: string };
  /** The team that owns the entry, when the fleet file names one. */
  owner?: string | undefined;
}

/** The pod's HQ: the fleet entry whose checkout holds the fleet file, where a session opens first. */
interface PodHqPlan {
  /** `owner/name` of that entry. */
  slug: string;
  /** `/workspace/<name>`: its checkout in the pod. */
  path: string;
}

interface PodCoordinationPlan {
  /** `owner/name` of the repository the workspace is named for (`pod.default`, else the first enabled). */
  slug: string;
  /** The space: that repository's member name. */
  space: string;
  /** `/workspace/<name>` — the checkout lanes are written in and pushed from. */
  path: string;
}

export interface PodPlan {
  kind: "pod";
  user: string;
  zone: string;
  /** `podProjectName(pod.hostnames.default, user)`. */
  project: string;
  /** The rendered `pod.hostnames.default` — the ONE public name, answered by the selected member. */
  apex: string;
  /** The rendered `pod.tailscale.hostname` — the ONE device, owned by `net`. */
  tailscaleHostname: string;
  /** `dev-{user}-net-1`. */
  net: string;
  /** Container entries, in fleet file order. */
  members: PodMemberPlan[];
  /** Workspace entries, in fleet file order. */
  workspaces: PodWorkspacePlan[];
  /**
   * Where the pod coordinates: ONE gateway workspace named for the fleet's
   * coordination repository (`coordinationRepo`: `pod.default`, else the first
   * enabled entry) — every member's `GATEWAY_WORKSPACE` — in which EVERY
   * repository of the pod is tracked; `path` is that repository's checkout
   * (`/workspace/<name>`). Absent only for a fleet with nothing enabled.
   */
  coordination?: PodCoordinationPlan | undefined;
  /**
   * The HQ, when it is one of the fleet's entries (`FleetRead.hq`): a session in the
   * pod opens there first. Absent otherwise (add the home to the fleet as a workspace entry).
   */
  hq?: PodHqPlan | undefined;
  /**
   * `pod.start: on-demand` members nobody has started: fully planned (ports,
   * hostnames, files) but NOT running — each is also a clone in `workspaces`
   * until `container select --entry` starts it. Absent when the fleet has none.
   */
  onDemand?: PodMemberPlan[] | undefined;
  /** The on-demand members that are running (`members` with `start: on-demand`), by slug — what the record keeps so a later provision does not stop them. Absent when none. */
  started?: string[] | undefined;
  /** `pod.hostnames.portScope: member` — port names are per member and router names carry the member. Absent = `shared`. */
  portScope?: "member" | undefined;
  /** The ssh-port ledger this plan used (every container entry's port, plus the released ones) — recorded in the pod record so ports stay stable. */
  sshLedger: SshLedger;
  /** The slug of the member the apex (and `:22`) reaches. */
  selected: string;
  /** `pod.siblings`: every member's checkout mounted in every member at its `path` (one developer, one uid, one trust domain). */
  siblings: boolean;
  /** `pod.sudo` resolved (default `setup`): what may run as root in a member. */
  sudo: "full" | "narrow" | "setup" | "none";
  /** `pod.tailnet` resolved (default `deny`): may a member's process open a NEW connection to the tailnet. */
  tailnet: "deny" | "allow";
  /** `pod.limits` resolved: the ceiling on each member (`pids` always, the others only when named). */
  limits: { pids: number; memory?: string; cpus?: number };
  /** The UNION of every member's public hostnames — published once, never changed by a switch. */
  hostnames: string[];
  /** The pod's keys (`workspace-data` always: `/workspace` is the shared root) then every member's keys. */
  volumes: string[];
  /** Every member's `hostRequirements` summed against the host — a warning, never a refusal. */
  hostRequirements: PodHostRequirements;
  /** The union, by name, of what every member needs from the host's secrets provider. */
  requiredSecrets: RequiredSecret[];
}

export interface PlanPodOptions {
  /** `--entry`: the member to select (a slug or url); ignored when it is not a container member. */
  entry?: string | undefined;
  /** The previous record's `selected`, when the pod already exists on the host. */
  previousSelected?: string | undefined;
  /** The zone the apex renders under (default: the host's first zone). */
  zone?: string | undefined;
  /** The `pod.start: on-demand` members already started on the host (the record's `pod.started`); `entry` starts one more. */
  started?: readonly string[] | undefined;
  /** The ssh-port ledger the host's record holds. Absent: the fleet's positional default (a pod with no record), which becomes its first ledger. */
  sshLedger?: SshLedger | undefined;
}

/** The pod's workspace path for a repo name — under the ONE shared root (`POD_WORKSPACE_DIR`). */
export function podWorkspacePath(name: string): string {
  return `${POD_WORKSPACE_DIR}/${name}`;
}

/**
 * What a provision WOULD produce for one developer's POD: one
 * container per resolved container entry, one workspace clone per
 * `devcontainer: false` entry, one apex, one device, one selection.
 *
 * Every member's routes are rendered by `planContainer` with the POD's
 * templates and project (so a member's own `hostnames` never leak in; the
 * validate refusal catches a file that DECLARES different ones), and the
 * reserved-hostname check (R1) runs once more over the UNION, since the
 * union is what the DNS publisher writes.
 *
 * Selection: `--entry` when it is a container
 * member, else the previous record's `selected` when still a member, else
 * `pod.default`, else the first member. The provision script re-applies
 * this rule INSIDE the pod flock against the record on the host; here it
 * is the plan's answer for the inputs given.
 */
export function planPod(
  read: FleetRead,
  user: string,
  host: HostSpec,
  opts: PlanPodOptions = {},
): PodPlan {
  const pod = read.pod;
  if (!pod)
    throw new Error(
      "planPod: the fleet has no `pod:` block — it is a single-container fleet (planContainer per entry)",
    );
  const zone = opts.zone ?? host.dns.zones[0]!;
  const project = podProjectName(pod.hostnames.default, user);
  const net = podNetContainerName(project);
  const base = { user, repo: "", zone };
  const apex = renderTemplate(pod.hostnames.default, base);
  const tailscaleHostname = renderTemplate(pod.tailscale.hostname, base);

  const slugOf = (s: string | undefined) =>
    s === undefined ? undefined : (normaliseRepoUrl(s)?.slug ?? s);
  const startedSet = new Set(
    [opts.entry, ...(opts.started ?? [])]
      .map(slugOf)
      .filter((s): s is string => s !== undefined),
  );
  const allocation = allocateSshPorts(read.fleet, opts.sshLedger);
  const members: PodMemberPlan[] = [];
  const onDemand: PodMemberPlan[] = [];
  const workspaces: PodWorkspacePlan[] = [];
  for (const r of read.repos) {
    if (r.kind === "workspace") {
      if (r.devcontainer.status === "invalid")
        throw new Error(
          `planPod: fleet workspace \`${r.slug}\` did not resolve — ${r.devcontainer.errors.join("; ")}`,
        );
      const name = memberName(r.url);
      workspaces.push({
        kind: "workspace",
        slug: r.slug,
        url: r.url,
        name,
        path: podWorkspacePath(name),
        sha: r.sha,
        fleet: { ref: r.ref, sha: r.sha },
        ...(r.owner ? { owner: r.owner } : {}),
      });
      continue;
    }
    if (r.devcontainer.status !== "resolved")
      throw new Error(
        `planPod: fleet repo \`${r.slug}\` did not resolve — ${r.devcontainer.errors.join("; ")}`,
      );
    if (r.sshPort === undefined)
      throw new Error(
        `planPod: fleet repo \`${r.slug}\` has no ssh port — the read was not a pod read`,
      );
    const manifest = r.devcontainer.manifest;
    const service = manifest.repo.name;
    const isolated = r.isolated === true;
    const plan = planContainer(manifest, host, user, zone, {
      hostnames: pod.hostnames,
      project,
      tailscaleHostname,
      // An isolated member answers on its own container name (its own
      // namespace); every other member answers on `net`'s.
      target: isolated ? podMemberContainerName(project, service) : net,
    });
    const defaultPort = manifest.ports.find((p) => p.default);
    const member: PodMemberPlan = {
      kind: "container",
      slug: r.slug,
      url: r.url,
      name: service,
      service,
      container: podMemberContainerName(project, service),
      sshPort: opts.sshLedger
        ? (allocation.ports.get(r.slug) ?? r.sshPort)
        : r.sshPort,
      ports: manifest.ports.map((p) => p.port),
      health: defaultPort?.health ?? "/",
      hostnames: uniq(
        plan.routes.map((x) => x.hostname).filter((h) => h.length > 0),
      ),
      netns: isolated ? "isolated" : "shared",
      preserveVolumes: manifest.teardown.preserveVolumes,
      volumes: podMemberVolumes(service, manifest),
      path: podWorkspacePath(service),
      sibling: r.sibling ?? true,
      fleet: { ref: r.ref, sha: r.sha, devcontainerPath: r.devcontainerPath },
      ...(r.owner ? { owner: r.owner } : {}),
      plan,
      ...(r.devcontainer.hostRequirements
        ? { hostRequirements: r.devcontainer.hostRequirements }
        : {}),
      ...(r.start === "on-demand" ? { start: "on-demand" as const } : {}),
    };
    if (r.start === "on-demand" && !startedSet.has(r.slug)) {
      // Planned, not running: a clone until a developer selects it.
      onDemand.push(member);
      workspaces.push({
        kind: "workspace",
        slug: r.slug,
        url: r.url,
        name: service,
        path: member.path,
        sha: r.sha,
        fleet: { ref: r.ref, sha: r.sha },
      });
    } else members.push(member);
  }
  if (members.length === 0)
    throw new Error(
      `planPod: no container entry resolved for ${user} — a pod needs at least one enabled repo with a dev-container file`,
    );

  const hostnames = uniq([apex, ...members.flatMap((m) => m.hostnames)]);
  assertNotReserved(hostnames, host);

  // The pod's size limits (`pod.maxMembers`, `pod.enforceBudget`): what RUNS.
  if (pod.maxMembers !== undefined && members.length > pod.maxMembers)
    throw new Error(
      `planPod: \`pod.maxMembers: ${pod.maxMembers}\` but ${members.length} containers would run [${members.map((m) => m.slug).join(", ")}] — start fewer, mark entries \`pod.start: on-demand\` or \`clone\`, or raise the limit`,
    );
  const hostRequirements = sumPod(
    members.map((m) => ({ slug: m.slug, req: m.hostRequirements })),
    host,
  );
  if (pod.enforceBudget && hostRequirements.warnings.length)
    throw new Error(
      `planPod: \`pod.enforceBudget\` is on — ${hostRequirements.warnings.join("; ")}`,
    );

  // The selection is a member of the pod's SHARED namespace: the apex and the
  // `:22` front door are `net`'s, and an isolated member is not behind them.
  const selectable = members.filter((m) => m.netns === "shared");
  if (selectable.length === 0)
    throw new Error(
      `planPod: every container entry for ${user} is \`pod.isolated\` — the pod's apex and \`:22\` need at least one member in the shared namespace`,
    );
  const isMember = (s: string | undefined): s is string =>
    s !== undefined && selectable.some((m) => m.slug === s);
  const candidates = [
    slugOf(opts.entry),
    slugOf(opts.previousSelected),
    slugOf(pod.default),
  ];
  const selected = candidates.find(isMember) ?? selectable[0]!.slug;

  const byName = new Map<string, RequiredSecret>();
  for (const m of members)
    for (const s of m.plan.requiredSecrets)
      if (!byName.has(s.name)) byName.set(s.name, s);

  const coord = coordinationRepo(read.fleet);
  const coordination: PodCoordinationPlan | undefined = coord && {
    slug: coord.slug,
    space: coord.name,
    path:
      members.find((m) => m.slug === coord.slug)?.path ??
      workspaces.find((w) => w.slug === coord.slug)?.path ??
      podWorkspacePath(coord.name),
  };

  const hqPath = read.hq
    ? (members.find((m) => m.slug === read.hq)?.path ??
      workspaces.find((w) => w.slug === read.hq)?.path)
    : undefined;
  const hq: PodHqPlan | undefined =
    read.hq && hqPath ? { slug: read.hq, path: hqPath } : undefined;

  return {
    kind: "pod",
    user,
    zone,
    project,
    apex,
    tailscaleHostname,
    net,
    members,
    workspaces,
    ...(coordination ? { coordination } : {}),
    ...(hq ? { hq } : {}),
    selected,
    siblings: pod.siblings,
    sudo: pod.sudo ?? "setup",
    tailnet: pod.tailnet ?? "deny",
    limits: {
      pids: pod.limits?.pids ?? POD_DEFAULT_PIDS,
      ...(pod.limits?.memory !== undefined
        ? { memory: pod.limits.memory }
        : {}),
      ...(pod.limits?.cpus !== undefined ? { cpus: pod.limits.cpus } : {}),
    },
    hostnames,
    // `workspace-data` is always the pod's: `/workspace` is the shared root
    // (the sibling mounts, the root's tool-server file), workspace entries or not.
    volumes: [...POD_VOLUME_KEYS, ...members.flatMap((m) => m.volumes)],
    hostRequirements,
    requiredSecrets: [...byName.values()],
    ...(onDemand.length ? { onDemand } : {}),
    ...(members.some((m) => m.start === "on-demand")
      ? {
          started: members
            .filter((m) => m.start === "on-demand")
            .map((m) => m.slug),
        }
      : {}),
    ...(pod.hostnames.portScope === "member"
      ? { portScope: "member" as const }
      : {}),
    sshLedger: allocation.ledger,
  };
}

function uniq(xs: string[]): string[] {
  return [...new Set(xs)];
}

// ── the pod, offline (`plan --offline`) ───────────────────────────────────

/** One report row of a fleet validated `--offline` (`validate.ts FleetRepoRow`, structurally): what the fleet FILE says, before any read. */
export interface PodOutlineRow {
  url: string;
  slug: string;
  ref: string;
  kind: "container" | "workspace";
  sshPort: number | null;
  devcontainerPath: string | null;
  owner?: string | undefined;
  /** `pod.isolated`: never the selection. */
  isolated?: true | undefined;
}

/**
 * What `plan --offline` can say about a developer's pod WITHOUT reading a
 * dev-container file: the names the fleet file alone decides — project,
 * apex, device, `net`, every member's ssh port and file path, every
 * workspace's clone path, and the selection rule's answer over the file
 * (`--entry`, then `pod.default`, then the first member). Everything a
 * member's FILE decides (its ports, routes, port hostnames, volumes,
 * `hostRequirements`) is absent, and `note` says so — the offline plan is
 * an outline, never a stand-in for the online one.
 */
export interface PodOutline {
  kind: "pod";
  offline: true;
  note: string;
  user: string;
  zone: string;
  project: string;
  apex: string;
  tailscaleHostname: string;
  net: string;
  selected: string;
  members: {
    slug: string;
    url: string;
    ref: string;
    /** The file-less default (the repo's name, lower-cased); the file's `repo.name` may rename it online. */
    service: string;
    container: string;
    sshPort: number;
    devcontainerPath: string;
    owner?: string | undefined;
    /** `pod.isolated`: its own network namespace; never selected. */
    isolated?: true | undefined;
  }[];
  workspaces: {
    slug: string;
    url: string;
    ref: string;
    path: string;
    owner?: string | undefined;
  }[];
  skipped: string[];
}

export const POD_OFFLINE_NOTE =
  "--offline: the members' dev-container files were not read — their ports, routes, port hostnames, volumes and hostRequirements are known only online; run `plan` without --offline (FACTORY_GITHUB_TOKEN for a private repo) for the full pod";

export function podOutline(
  pod: FleetPod,
  rows: readonly PodOutlineRow[],
  user: string,
  host: HostSpec,
  opts: {
    entry?: string | undefined;
    zone?: string | undefined;
    skipped?: readonly string[] | undefined;
  } = {},
): PodOutline {
  const zone = opts.zone ?? host.dns.zones[0]!;
  const project = podProjectName(pod.hostnames.default, user);
  const base = { user, repo: "", zone };
  const apex = renderTemplate(pod.hostnames.default, base);
  const tailscaleHostname = renderTemplate(pod.tailscale.hostname, base);
  assertNotReserved([apex], host);
  const members: PodOutline["members"] = [];
  const workspaces: PodOutline["workspaces"] = [];
  for (const r of rows) {
    const name = memberName(r.url);
    if (r.kind === "workspace") {
      workspaces.push({
        slug: r.slug,
        url: r.url,
        ref: r.ref,
        path: podWorkspacePath(name),
        ...(r.owner ? { owner: r.owner } : {}),
      });
      continue;
    }
    members.push({
      slug: r.slug,
      url: r.url,
      ref: r.ref,
      service: name,
      container: podMemberContainerName(project, name),
      sshPort: r.sshPort ?? 0,
      devcontainerPath: r.devcontainerPath ?? "",
      ...(r.owner ? { owner: r.owner } : {}),
      ...(r.isolated ? { isolated: true as const } : {}),
    });
  }
  if (members.length === 0)
    throw new Error(
      `plan: no enabled container entry for ${user} — a pod needs at least one enabled repo with a dev-container file`,
    );
  const slugOf = (s: string | undefined) =>
    s === undefined ? undefined : (normaliseRepoUrl(s)?.slug ?? s);
  // The selection is a member of the shared namespace (an isolated one is not behind the apex).
  const selectable = members.filter((m) => !m.isolated);
  const isMember = (s: string | undefined): s is string =>
    s !== undefined && selectable.some((m) => m.slug === s);
  const selected =
    [slugOf(opts.entry), slugOf(pod.default)].find(isMember) ??
    (selectable[0] ?? members[0]!).slug;
  return {
    kind: "pod",
    offline: true,
    note: POD_OFFLINE_NOTE,
    user,
    zone,
    project,
    apex,
    tailscaleHostname,
    net: podNetContainerName(project),
    selected,
    members,
    workspaces,
    skipped: [...(opts.skipped ?? [])],
  };
}

export function renderPodOutlineText(p: PodOutline, hostId: string): string {
  const lines: string[] = [];
  lines.push(`pod plan for ${p.user} on host ${hostId} (offline outline)`);
  lines.push(`  project:   ${p.project}`);
  lines.push(`  apex:      https://${p.apex}`);
  lines.push(`  tailscale: ${p.tailscaleHostname} (net ${p.net})`);
  lines.push(`  selected:  ${p.selected}`);
  lines.push("  members:");
  for (const m of p.members)
    lines.push(
      `    ${m.service.padEnd(20)} ssh :${m.sshPort}  ${m.slug}@${m.ref} (${m.devcontainerPath}, not read)${m.owner ? `  owner ${m.owner}` : ""}${m.isolated ? "  (isolated)" : ""}${m.slug === p.selected ? "  (selected)" : ""}`,
    );
  if (p.workspaces.length) {
    lines.push("  workspaces:");
    for (const w of p.workspaces)
      lines.push(
        `    ${w.path.padEnd(20)} ${w.slug}@${w.ref}${w.owner ? `  owner ${w.owner}` : ""}`,
      );
  }
  for (const s of p.skipped) lines.push(`  skipped:   ${s} (enabled: false)`);
  lines.push(`  hostnames: ${p.apex} (+ each member's port names, online)`);
  lines.push(`  note: ${p.note}`);
  return lines.join("\n");
}

function renderPodPlanText(p: PodPlan, hostId: string): string {
  const lines: string[] = [];
  lines.push(`pod plan for ${p.user} on host ${hostId}`);
  lines.push(`  project:   ${p.project}`);
  lines.push(`  apex:      https://${p.apex}`);
  lines.push(`  tailscale: ${p.tailscaleHostname} (net ${p.net})`);
  lines.push(`  selected:  ${p.selected}`);
  lines.push("  members:");
  for (const m of p.members) {
    lines.push(
      `    ${m.service.padEnd(20)} ssh :${m.sshPort}  ports ${m.ports.map((x) => `:${x}`).join(" ")}  health ${m.health}${m.owner ? `  owner ${m.owner}` : ""}${m.netns === "isolated" ? "  (isolated: own network namespace, reached with a jump host)" : ""}${m.slug === p.selected ? "  (selected)" : ""}`,
    );
    for (const r of m.plan.routes) {
      const vis = r.public ? "public " : "private";
      const where =
        r.kind === "path"
          ? `${r.hostname} ${r.paths!.join(" || ")}`
          : r.public
            ? r.hostname
            : "(no route)";
      lines.push(
        `      ${vis}  :${String(r.port).padEnd(5)} ${r.name.padEnd(12)} ${where}`,
      );
    }
  }
  if (p.workspaces.length) {
    lines.push("  workspaces:");
    for (const w of p.workspaces)
      lines.push(
        `    ${w.name.padEnd(20)} ${w.path}  ${w.slug}@${w.fleet.ref}${w.sha && w.sha !== w.fleet.ref ? ` → ${w.sha.slice(0, 12)}` : ""}${w.owner ? `  owner ${w.owner}` : ""}`,
      );
  }
  lines.push(`  hostnames: ${p.hostnames.join(", ")}`);
  lines.push(
    p.siblings
      ? `  siblings:  ${p.members
          .filter((m) => m.sibling)
          .map((m) => m.path)
          .join(", ")} in every member${
          p.members.some((m) => !m.sibling)
            ? ` (not ${p.members
                .filter((m) => !m.sibling)
                .map((m) => m.service)
                .join(", ")})`
            : ""
        }`
      : "  siblings:  off (each checkout inside its own member)",
  );
  lines.push(
    `  security:  sudo ${p.sudo}, tailnet ${p.tailnet}, per member ${[
      `${p.limits.pids} processes`,
      p.limits.memory ? `${p.limits.memory} memory` : "no memory cap",
      p.limits.cpus ? `${p.limits.cpus} cpus` : "no cpu cap",
    ].join(", ")}`,
  );
  lines.push(`  volumes: ${p.volumes.join(", ")}`);
  if (p.hostRequirements.sum)
    lines.push(
      `  hostRequirements (summed): ${describeRequirements(p.hostRequirements.sum)}`,
    );
  for (const w of p.hostRequirements.warnings) lines.push(`  warning: ${w}`);
  lines.push("  secrets the host's provider must hold:");
  for (const s of p.requiredSecrets)
    lines.push(
      `    ${s.name.padEnd(30)} ${s.optional ? "(optional) " : ""}${s.why}`,
    );
  return lines.join("\n");
}

function describeRequirements(r: HostRequirements): string {
  return [
    r.cpus !== undefined ? `${r.cpus} vCPU` : undefined,
    r.memory !== undefined ? `${r.memory} memory` : undefined,
    r.storage !== undefined ? `${r.storage} storage` : undefined,
  ]
    .filter((x): x is string => x !== undefined)
    .join(", ");
}

export function renderPlanText(
  p: ContainerPlan | PodPlan,
  hostId: string,
): string {
  return isPodPlan(p)
    ? renderPodPlanText(p, hostId)
    : renderContainerPlanText(p, hostId);
}

export function isPodPlan(p: ContainerPlan | PodPlan): p is PodPlan {
  return "kind" in p && p.kind === "pod";
}

function renderContainerPlanText(p: ContainerPlan, hostId: string): string {
  const lines: string[] = [];
  lines.push(`container plan for ${p.user} on host ${hostId}`);
  lines.push(`  project:   ${p.project}`);
  lines.push(`  hostname:  https://${p.hostname}`);
  if (p.tailscaleHostname) lines.push(`  tailscale: ${p.tailscaleHostname}`);
  lines.push("  routes:");
  for (const r of p.routes) {
    const vis = r.public ? "public " : "private";
    const where =
      r.kind === "path"
        ? `${r.hostname} ${r.paths!.join(" || ")}`
        : r.public
          ? r.hostname
          : "(no route)";
    lines.push(
      `    ${vis}  :${String(r.port).padEnd(5)} ${r.name.padEnd(12)} ${where}`,
    );
  }
  lines.push(
    `  env: ${p.env.static.length} static, ${Object.keys(p.env.templated).length} templated, ${p.env.secrets.length} secrets, ${p.env.computed.length} computed, ${p.env.resources.length} from resources, ${p.env.postgres.length} from postgres`,
  );
  for (const [k, v] of Object.entries(p.env.templated))
    lines.push(`    ${k}=${v}`);
  lines.push(
    `  hooks: postClone ${p.hooks.postClone}, provision ${p.hooks.provision}, sync ${p.hooks.sync}`,
  );
  lines.push(`  volumes: ${p.volumes.join(", ")}`);
  if (p.coordination)
    lines.push(
      `  coordination: space=${p.coordination.space} actor=${p.coordination.actorLabel}`,
    );
  lines.push("  secrets the host's provider must hold:");
  for (const s of p.requiredSecrets)
    lines.push(
      `    ${s.name.padEnd(30)} ${s.optional ? "(optional) " : ""}${s.why}`,
    );
  return lines.join("\n");
}
