import { isLoopbackName } from "../schema/origin.js";
import * as yaml from "yaml";
import type { ResolvedManifest } from "../schema/resolved.js";
import type { ContainerPlan, PodMemberPlan, PodPlan } from "../plan.js";
import { containerName } from "../runtime/compose/render.js";
import { portAuth, portRoutes, type PortRoute } from "../pod/routes.js";
import { traefikToken } from "../schema/safe.js";

/**
 * The Traefik FILE-PROVIDER document for one container — port of
 * `deploy/bin/generate-port-config.sh`'s file-provider half (the labels half
 * is gone: Traefik's Docker provider is off, `packages/orchestrator/host/traefik.yml`). Written to
 * `${hostDir}/dynamic/<project>.yml`, which the watched directory hot-loads;
 * removed on teardown, and the route goes with it.
 *
 * Router names keep the legacy spelling so a re-provisioned engineer's
 * routes REPLACE the old ones rather than sitting beside them:
 *   default port      `{project}`             Host(`hostnames.default`)
 *   public port       `{project}-{name}`      Host(`hostnames.port` rendered)
 *   path-routed port  `{project}-{name}-paths` Host(default) && (PathPrefix… || PathRegexp…), priority 100
 * with `{project}` = `dev-{user}` for a single-container repository. Every
 * service targets `http://{project}-app-1:{port}` — the compose container's
 * name on the project's own front network, which is unique per project
 * where the compose service alias `app` would not be.
 *
 * Private ports render NOTHING: no router, no service. A private port is
 * reachable from inside the container and over the tailnet only.
 *
 * THE SIGN-IN GATE. Every public router names the `pod-auth`
 * middleware `packages/orchestrator/host/traefik.gateway.yml` declares (`pod-auth@file`: Traefik's
 * forwardAuth onto gateway's `GET /auth/verify`, which admits a browser
 * holding THAT hostname's `__Host-cn_pod` cookie and sends any other to the app to
 * sign in), except a port whose spec says `auth: none` (`portAuth`). And
 * for EVERY hostname the file routes, one more router —
 * `{router}-cn-auth`, `Host(h) && PathPrefix(/.cn/auth/)`, priority
 * `AUTH_ROUTER_PRIORITY`, NO middleware — sends the sign-in callback
 * (`/.cn/auth/callback?ticket=`) to gateway's own service
 * (`gateway-svc@file`, declared in `dynamic/gateway.yml`: the file provider
 * merges every file of its directory into one configuration, so a service
 * is referenced across files and must be declared in exactly one of them).
 * That is how gateway sets a cookie on a host it does not serve.
 */
interface TraefikRouter {
  rule: string;
  priority?: number;
  entryPoints: string[];
  tls?: { certResolver: string };
  middlewares?: string[];
  service: string;
}

export interface TraefikDocument {
  http: {
    routers: Record<string, TraefikRouter>;
    services: Record<string, { loadBalancer: { servers: { url: string }[] } }>;
  };
}

/** The forwardAuth middleware `packages/orchestrator/host/traefik.gateway.yml` declares, as a pod file references it. */
export const POD_AUTH_MIDDLEWARE = "pod-auth@file";
/** gateway's Traefik service, as a pod file references it (declared in `dynamic/gateway.yml`). */
const GATEWAY_SERVICE_REF = "gateway-svc@file";
/** The pod-host path prefix gateway answers unauthenticated (its sign-in callback and logout). */
export const POD_AUTH_PATH_PREFIX = "/.cn/auth/";
/** Above every path-routed router (100), so the callback is never swallowed by a `PathRegexp`. */
export const AUTH_ROUTER_PRIORITY = 1000;
const AUTH_ROUTER_SUFFIX = "-cn-auth";

/**
 * The routed ports (default, path-routed, public) that would be OPEN TO
 * ANYONE on this host: their `auth` is `github`, but the host runs no
 * gateway, so nothing declares the sign-in gate they need. Empty on a host
 * with a `gateway:` block, and on one with `ingress.provider: none` (no
 * public hostname exists to open). A POD's `validate` and `provisionPod`
 * refuse a non-empty answer: an open route on a host without a gateway is
 * not rendered with a warning. A single container's routes are gated, so it fails closed (open only under
 * the loopback zone, which nobody but the machine reaches).
 */
/**
 * Whether a single container's routes carry the sign-in gate: always with a gateway, and without one
 * too (Traefik then drops them: fail closed), except under the loopback zone, which nobody but the
 * machine reaches, where a gate nothing declares would only hide the app from its own developer.
 */
export function containerRoutesGated(
  host: { gateway?: unknown },
  zone: string,
): boolean {
  return Boolean(host.gateway) || !isLoopbackName(zone);
}

export function ungatedPorts(
  manifest: Pick<ResolvedManifest, "services" | "ports">,
  host: { gateway?: unknown; ingress: { provider: string } },
): string[] {
  if (host.gateway || host.ingress.provider === "none") return [];
  return manifest.ports
    .filter(
      (p) =>
        (p.default || p.pathRouted || p.public) &&
        portAuth(manifest, p) === "github",
    )
    .map((p) => p.name);
}

/** The refusal `ungatedPorts` turns into, one sentence naming both fixes. */
export function ungatedPortsMessage(
  hostId: string,
  ports: readonly string[],
): string {
  return `host \`${hostId}\` has no \`gateway:\` block, so port${ports.length > 1 ? "s" : ""} [${ports.join(", ")}] would be public with no sign-in — anyone who resolves the hostname could open ${ports.length > 1 ? "them" : "it"}. Add a \`gateway:\` block to the host spec (docs/hosts.md, "gateway"), or set \`auth: none\` on the port to publish it deliberately`;
}

/** The ONE quoting function for a Traefik rule argument (`schema/safe.ts`): it refuses a value that holds a backtick or a control character. */
const bt = traefikToken;

/** The rule for a path-routed port, from the manifest's own lists (the plan's `paths` are display strings). */
export function pathRule(
  hostname: string,
  port: {
    pathPrefixes?: string[] | undefined;
    pathRegexps?: string[] | undefined;
  },
): string {
  const parts = [
    ...(port.pathPrefixes ?? []).map((p) => `PathPrefix(${bt(p)})`),
    ...(port.pathRegexps ?? []).map((r) => `PathRegexp(${bt(r)})`),
  ];
  return `Host(${bt(hostname)}) && (${parts.join(" || ")})`;
}

/**
 * Options for a POD member's routes:
 * `target` is the container every service URL points at — the pod's
 * `dev-{user}-net-1`, which owns the namespace every member listens in
 * (phase 2 points an isolated member's routers at its own container). The
 * default is the single container's `{project}-app-1`, or `plan.target`
 * when `planContainer` was given one. `member` names the pod member in the
 * rendered header, so the ONE loaded file says which repo the apex reaches.
 */
export interface RoutesOptions {
  /** How routers attach to the host's ingress (entry points, TLS); default: plain HTTP on `web`, as behind a tunnel. */
  ingress?:
    | { entryPoints: string[]; tls?: { certResolver: string } }
    | undefined;
  target?: string | undefined;
  member?: { slug: string; service: string } | undefined;
  /**
   * `false` on a host with NO `gateway:` block: nothing declares
   * `pod-auth@file` or `gateway-svc@file` there, and a router naming an
   * undeclared middleware is one Traefik disables — the pod would answer
   * nothing. The engine renders ungated routes and warns (lifecycle.ts); the
   * default is the gate.
   */
  gated?: boolean | undefined;
  /**
   * `pod.hostnames.portScope: member`: a public port's router is named for
   * its member too (`{project}-{repo}--{port}`), because two members may
   * declare the same port NAME. Default: the shared-scope name
   * (`{project}-{port}`), byte for byte.
   */
  memberPorts?: boolean | undefined;
}

/** The router (and, with `-svc`, service) name of a public port: `{project}-{port}`, or member-scoped `{project}-{repo}--{port}`. */
function publicPortRouter(
  plan: Pick<ContainerPlan, "project" | "repo">,
  port: string,
  memberPorts: boolean,
): string {
  return memberPorts
    ? `${plan.project}-${plan.repo}--${port}`
    : `${plan.project}-${port}`;
}

export function routesDocument(
  manifest: ResolvedManifest,
  plan: ContainerPlan,
  opts: RoutesOptions = {},
): TraefikDocument {
  const routers: TraefikDocument["http"]["routers"] = {};
  const services: TraefikDocument["http"]["services"] = {};
  const target = opts.target ?? plan.target ?? containerName(plan.project);
  const gated = opts.gated !== false;
  const add = (
    name: string,
    rule: string,
    route: PortRoute,
    priority?: number,
  ) => {
    routers[name] = {
      rule,
      ...(priority !== undefined ? { priority } : {}),
      entryPoints: opts.ingress?.entryPoints ?? ["web"],
      ...(opts.ingress?.tls ? { tls: opts.ingress.tls } : {}),
      ...(gated && route.auth === "github"
        ? { middlewares: [POD_AUTH_MIDDLEWARE] }
        : {}),
      service: `${name}-svc`,
    };
    services[`${name}-svc`] = {
      loadBalancer: { servers: [{ url: `http://${target}:${route.port}` }] },
    };
  };
  // The hostname's sign-in callback router (one per HOSTNAME, named for the
  // router that owns the hostname: the apex's after the default port, a port
  // hostname's after its port router).
  const addAuthRouter = (owner: string, hostname: string) => {
    if (!gated) return;
    routers[`${owner}${AUTH_ROUTER_SUFFIX}`] = {
      rule: `Host(${bt(hostname)}) && PathPrefix(${bt(POD_AUTH_PATH_PREFIX)})`,
      priority: AUTH_ROUTER_PRIORITY,
      entryPoints: opts.ingress?.entryPoints ?? ["web"],
      ...(opts.ingress?.tls ? { tls: opts.ingress.tls } : {}),
      service: GATEWAY_SERVICE_REF,
    };
  };
  // The model's routes (`pod/routes.ts`), in the order the ports are declared.
  for (const r of portRoutes(manifest, plan)) {
    if (r.match.kind === "apex") {
      add(plan.project, `Host(${bt(r.hostname)})`, r);
      addAuthRouter(plan.project, r.hostname);
    } else if (r.match.kind === "paths") {
      add(
        `${plan.project}-${r.name}-paths`,
        pathRule(r.hostname, {
          pathPrefixes: r.match.prefixes,
          pathRegexps: r.match.regexps,
        }),
        r,
        100,
      );
    } else {
      const router = publicPortRouter(plan, r.name, opts.memberPorts === true);
      add(router, `Host(${bt(r.hostname)})`, r);
      addAuthRouter(router, r.hostname);
    }
  }
  return {
    http: {
      routers,
      services,
    },
  };
}

export function renderRoutes(
  manifest: ResolvedManifest,
  plan: ContainerPlan,
  opts: RoutesOptions = {},
): string {
  const header = opts.member
    ? [
        `# ${plan.project}.yml — Traefik routes for ${plan.user}'s pod, GENERATED by the orchestrator container engine: member ${opts.member.slug} (${opts.member.service}) is SELECTED.`,
        "# Do not hand-edit; `factory select` installs another member's pre-rendered file in its place. Removed by teardown.",
        "",
      ].join("\n")
    : [
        `# ${plan.project}.yml — Traefik routes for ${plan.user}, GENERATED by the orchestrator container engine.`,
        "# Do not hand-edit; re-run `orchestrator container provision`. Removed by teardown.",
        "",
      ].join("\n");
  return (
    header +
    yaml.stringify(routesDocument(manifest, plan, opts), { lineWidth: 0 })
  );
}

/**
 * The ports whose page wakes a sleeping pod (host/pod-sleep.sh reads the header's `# wakes:` line): behind the
 * sign-in gate, so nobody without access wakes it, and served from the pod's own network, where the listener is.
 */
function wakingPorts(doc: TraefikDocument, net: string): number[] {
  const out = new Set<number>();
  for (const r of Object.values(doc.http.routers)) {
    if (!r.middlewares?.includes(POD_AUTH_MIDDLEWARE)) continue;
    for (const s of doc.http.services[r.service]?.loadBalancer.servers ?? []) {
      const url = new URL(s.url);
      if (url.hostname === net) out.add(Number(url.port || 80));
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** A pod member with the manifest its routes come from. */
export interface MemberRoutesInput {
  member: PodMemberPlan;
  manifest: ResolvedManifest;
}

/**
 * The container a member's service URLs point at: the pod's `net` (every
 * member listens in its namespace), or the member's OWN container when it
 * runs in a namespace of its own (`repos[].pod.isolated`; Traefik reaches it
 * by name on the pod's egress network).
 */
function memberTarget(pod: PodPlan, member: PodMemberPlan): string {
  return member.netns === "isolated" ? member.container : pod.net;
}

/**
 * One POD member's routes file — `routes/<svc>.yml` on the host, pre-
 * rendered at provision for EVERY member so the switch is a copy, never a
 * render: every service URL is `http://dev-{user}-net-1:<port>` and the
 * header names the member. Router names stay `{project}`,
 * `{project}-{port}`, `{project}-{port}-paths` (the plan's router names
 * carry no member), so no two files can claim the apex at once.
 *
 * The selection moves the APEX only. A member's PUBLIC PORT
 * hostnames (`{port}-dev-{user}.{zone}`) route in every member's file: a
 * port name belongs to ONE member fleet-wide (`podCrossCheck` refuses a
 * name two members declare), so nothing contends for it, and the things
 * behind those names are not previews — a member's own published object
 * store (`services.s3.public`, what its server's `R2_ENDPOINT` names and
 * what a remote sandbox's presigned URLs carry), its workers, its callback
 * endpoints — which its developer uses over ssh whichever member holds the
 * apex. Under the earlier rule those hostnames answered 404 until the
 * member was selected, and a freshly provisioned member could not reach
 * its own store from its own hooks. The apex and the path-routed ports on
 * it (the preview) are the selected member's alone.
 */
export function renderMemberRoutes(
  pod: PodPlan,
  member: PodMemberPlan,
  manifest: ResolvedManifest,
  members: readonly MemberRoutesInput[] = [],
  opts: Pick<RoutesOptions, "gated" | "ingress"> = {},
): string {
  const memberPorts = pod.portScope === "member";
  const doc = routesDocument(manifest, member.plan, {
    target: memberTarget(pod, member),
    member: { slug: member.slug, service: member.service },
    gated: opts.gated,
    ingress: opts.ingress,
    memberPorts,
  });
  for (const other of members) {
    if (other.member.service === member.service) continue;
    const ports = routesDocument(other.manifest, other.member.plan, {
      target: memberTarget(pod, other.member),
      gated: opts.gated,
      ingress: opts.ingress,
      memberPorts,
    });
    for (const p of other.manifest.ports) {
      if (p.default || p.pathRouted || !p.public) continue;
      const name = publicPortRouter(other.member.plan, p.name, memberPorts);
      if (doc.http.routers[name])
        throw new Error(
          `renderMemberRoutes: public port name \`${p.name}\` is declared by both ${member.slug} and ${other.member.slug} — validate refuses this`,
        );
      doc.http.routers[name] = ports.http.routers[name]!;
      doc.http.services[`${name}-svc`] = ports.http.services[`${name}-svc`]!;
      // The hostname's sign-in callback travels with its router (none ungated).
      const auth = `${name}${AUTH_ROUTER_SUFFIX}`;
      if (ports.http.routers[auth])
        doc.http.routers[auth] = ports.http.routers[auth]!;
    }
  }
  const wakes = wakingPorts(doc, pod.net);
  const header = [
    `# ${member.plan.project}.yml — Traefik routes for ${member.plan.user}'s pod, GENERATED by the orchestrator container engine: member ${member.slug} (${member.service}) is SELECTED.`,
    "# The apex is the selected member's; every member's public port hostnames route in every file.",
    "# Do not hand-edit; `factory select` installs another member's pre-rendered file in its place. Removed by teardown.",
    ...(wakes.length ? [`# wakes: ${wakes.join(" ")}`] : []),
    "",
  ].join("\n");
  return header + yaml.stringify(doc, { lineWidth: 0 });
}

/** Every public hostname this container answers on — the DNS record set (dns.ts). */
export function publicHostnames(plan: ContainerPlan): string[] {
  const out: string[] = [];
  for (const r of plan.routes) {
    if (!r.public || !r.hostname) continue;
    if (!out.includes(r.hostname)) out.push(r.hostname);
  }
  return out;
}

/**
 * The POD's DNS record set: the UNION of every member's public
 * hostnames, deduplicated in member order — published once at provision,
 * never changed by a switch (every member's port hostnames route always;
 * the apex answers with the selected member). Equals `pod.hostnames` when
 * every member's default port is public; this is the route-derived truth
 * the DNS publisher wants.
 */
export function podPublicHostnames(pod: PodPlan): string[] {
  const out: string[] = [];
  for (const m of pod.members)
    for (const h of publicHostnames(m.plan)) if (!out.includes(h)) out.push(h);
  return out;
}
