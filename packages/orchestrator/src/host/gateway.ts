import { ingressProvider } from "../providers/ingress/index.ts";
import type { HostSpec } from "../schema/host.ts";
import {
  coordinationRepo,
  memberName,
  normaliseRepoUrl,
  type Integration,
} from "../schema/fleet.ts";
import { secretName } from "../schema/refs.ts";
import { isMachineImage } from "../schema/safe.ts";
import { webOrigin } from "../schema/origin.ts";
import {
  TRAEFIK_CONTAINER,
  gatewayThroughTraefik,
  podGatewayOrigin,
} from "../container/front-network.ts";
import { GATEWAY_IMAGE_REPOSITORY } from "../replica/replica.ts";
import type { PodMachineEgress } from "../pod/build.ts";
import { MACHINE_HOST_NAME } from "../pod/egress.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { tailscaleHostname } from "./layout.ts";
import { withCheckCacheRoute } from "./check-cache.ts";
import { withToolsRoute } from "./tools.ts";
import {
  GATEWAY_APP_DIR,
  GATEWAY_APP_PORT,
  TOOLS_CONTAINER,
  TOOLS_INTEGRATION,
  TOOLS_PORT,
  GATEWAY_CONFIG,
  GATEWAY_SECRETS_PATH,
  gatewaySecretFile,
  GATEWAY_CLUSTER_BIND_FALLBACK,
  GATEWAY_CLUSTER_DEFAULT_PORT,
  clusterBucketUrl,
  clusterIdentity,
  GATEWAY_ENV_NAMES as TABLE_ENV_NAMES,
  GATEWAY_SECRET_ENV_NAMES as TABLE_SECRET_ENV_NAMES,
  appHostname,
  gatewayFieldValue,
  gatewayRowsFor,
  gatewayRowsOf,
  gatewayValueText,
  hostServesApp,
  podGateDefaults,
  type GatewayConfigEntry,
} from "../schema/gateway-config.ts";

/**
 * gateway as a host-stack service: `packages/orchestrator/host/docker-compose.gateway.yml` plus
 * the route file `packages/orchestrator/host/traefik.gateway.yml`, deployed by `orchestrator host
 * converge` on a host whose spec carries a `gateway:` block and nothing on a
 * host whose spec does not.
 *
 * gateway (`apps/gateway/` in this repository) is the coordination server the
 * pods talk to: GitHub sign-in, per-workspace repository heads, agent presence,
 * the boards, an MCP server for the agents (`coordinator mcp`), and the
 * pod broker that hands a pod a GitHub App installation token per git
 * operation. It is ONE image (`<imageNamespace>/factory-gateway`) running workerd
 * with its state in a named volume; this engine only configures and rolls it.
 *
 * SECRETS reach it resolved on the runner, delivered inside the converge
 * script over SSH stdin, as 0400 files mounted with compose `secrets:`; the
 * container's environment names the file (`NAME_FILE=/run/secrets/<name>`) and
 * never holds a value. Never in the compose file, never in cloud-init, never a
 * stack output.
 *
 * ONE TABLE. Every name, its source field and whether it is a secret is a row
 * of `schema/gateway-config.ts`; this module derives every list from it.
 *
 * REUSES THE SEEDED NAMES the gateway had: the GitHub App (`gatewayAppId`,
 * `gatewayAppPrivateKey`), the OAuth app's client id
 * (`gatewayGithubClientId`) and the broker key (`gatewayBridgeSecret`). A host
 * that ran the gateway needs no re-seeding, and every pod capability minted
 * before the switch still verifies.
 */

/** The names whose values are CREDENTIALS (derived from the declaration table). */
export const GATEWAY_SECRET_ENV_NAMES = TABLE_SECRET_ENV_NAMES;
/** Every name gateway is configured with, in table order. */
export const GATEWAY_ENV_NAMES = TABLE_ENV_NAMES;

export type GatewayEnv = Partial<Record<string, string>>;

/** The refusal for a fleet with nothing enabled. */
const NO_GATEWAY_REPO =
  "the fleet has no enabled repository, so nobody could sign in to gateway — enable at least one `repos[]` entry";

/**
 * The repositories that gate sign-in: EVERY enabled entry of the fleet, as
 * `owner/name` (lowercased), the pod's coordination repository first
 * (`coordinationRepo`, whose member name is the gateway workspace), then
 * file order. Push access to any one of them admits a person: the people who
 * can push what the pod tracks.
 */
export function gatewayRepos(
  fleet: {
    pod?: { default?: string | undefined } | undefined;
    repos: readonly { url: string; enabled?: boolean; owner?: string }[];
  },
  admit?: GatewayAdmit,
): string[] {
  const enabled = fleet.repos
    .filter((r) => r.enabled !== false)
    .map((r) => {
      const id = normaliseRepoUrl(r.url);
      if (!id)
        throw new Error(`fleet repo \`${r.url}\` is not a GitHub repository`);
      return { slug: id.slug.toLowerCase(), owner: r.owner };
    });
  if (enabled.length === 0) throw new Error(NO_GATEWAY_REPO);
  let chosen = enabled;
  if (admit && typeof admit === "object") {
    const entries = new Set(admit.entries.map((e) => e.toLowerCase()));
    const owners = new Set(admit.owners);
    chosen = enabled.filter(
      (r) =>
        entries.has(r.slug) || (r.owner !== undefined && owners.has(r.owner)),
    );
    if (chosen.length === 0)
      throw new Error(
        `gateway.admit names no enabled repository of the fleet (entries: ${admit.entries.join(", ") || "none"}; owners: ${admit.owners.join(", ") || "none"}) — nobody could sign in`,
      );
  }
  const slugs = [...new Set(chosen.map((r) => r.slug))];
  const first = coordinationRepo(fleet)?.slug.toLowerCase();
  return first && slugs.includes(first)
    ? [first, ...slugs.filter((r) => r !== first)]
    : slugs;
}

/** The host spec's `gateway.admit`. */
export type GatewayAdmit =
  | "any"
  | "all"
  | { entries: readonly string[]; owners: readonly string[] };

/** The mode the service gets (`GATEWAY_ADMIT`): `all` only for the string form. */
function gatewayAdmitMode(admit?: GatewayAdmit): "any" | "all" {
  return admit === "all" ? "all" : "any";
}

/**
 * `orchestrator validate`'s note for a host that HAS a `gateway:` block while the
 * fleet enables no repository: `host up|converge` would refuse, so say so
 * early. A warning, not an error: the same file also drives pod provision and
 * sync.
 */
export function gatewayFleetWarnings(
  fleet: { repos: readonly { enabled?: boolean }[] },
  host: { id: string; gateway?: unknown } | undefined,
): string[] {
  if (!host?.gateway) return [];
  if (fleet.repos.some((r) => r.enabled !== false)) return [];
  return [`host ${host.id}: ${NO_GATEWAY_REPO}`];
}

/**
 * One entry of `GATEWAY_CONNECT_SERVERS`: a connect-capable HTTP MCP server
 * (`agents.http[].connect`) or an integration of the fleet file
 * (`integrations[]`), as the gateway needs it. Nothing here is a secret and nothing is resolved at converge: the
 * gateway discovers the issuer from `url` and is its own client id.
 */
export interface GatewayConnectServer {
  name: string;
  /** The entry name, shown by the app. */
  label: string;
  /** The server's MCP endpoint, which the gateway discovers the issuer from. */
  url: string;
  scopes: string[];
  mintUrl: string | null;
  revokeUrl: string | null;
  /**
   * An INTEGRATION's API address (`integrations[].api`): the gateway calls it
   * for the signed-in person, the pod broker never lists the connection and no
   * pod holds it. Absent for a server the pods' agents use.
   */
  api?: string;
  /** Its apps are managed from the web app (`integrations[].manage`). The tools server of this host is without saying so. */
  manage?: true;
}

/** A server as the fleet DECLARES it: the entry plus who declared it, for messages. */
export interface GatewayConnectDecl extends GatewayConnectServer {
  /** The fleet entry that declared it (`owner/name`), or `integrations` for one of the fleet file's own. */
  declaredBy: string;
}

/**
 * The connect-capable servers of a fleet, ONE per name across its enabled
 * container entries' resolved files (fleet order). A name declared twice is
 * one server: the first declaration stands, and a later one that DIFFERS
 * is a warning naming both entries — the app shows one row per name, and
 * two issuers behind one name would be one of them silently. The fleet
 * file's integrations come first: the host owner wrote them, so a
 * repository's server of the same name does not take their place.
 */
export function gatewayConnectDecls(
  members: readonly {
    slug: string;
    manifest: Pick<ResolvedManifest, "agents">;
  }[],
  integrations: readonly Integration[] = [],
): { decls: GatewayConnectDecl[]; warnings: string[] } {
  const decls: GatewayConnectDecl[] = integrations.map((x) => ({
    name: x.name,
    label: x.label,
    // The sign-in is discovered from the API's own address: that is what a token is issued for.
    url: x.api,
    scopes: [...x.scopes],
    mintUrl: null,
    revokeUrl: null,
    api: x.api,
    ...(x.manage ? { manage: x.manage } : {}),
    declaredBy: "integrations",
  }));
  const warnings: string[] = [];
  for (const m of members) {
    for (const h of m.manifest.agents.http) {
      if (!h.connect) continue;
      const decl: GatewayConnectDecl = {
        name: h.name,
        label: h.name,
        url: h.url,
        scopes: [...h.connect.scopes],
        mintUrl: h.connect.mintUrl ?? null,
        revokeUrl: h.connect.revokeUrl ?? null,
        declaredBy: m.slug,
      };
      const first = decls.find((x) => x.name === decl.name);
      if (!first) {
        decls.push(decl);
        continue;
      }
      const same =
        first.url === decl.url &&
        first.scopes.join(" ") === decl.scopes.join(" ") &&
        first.mintUrl === decl.mintUrl &&
        first.revokeUrl === decl.revokeUrl &&
        first.api === decl.api;
      if (!same)
        warnings.push(
          `connect server \`${decl.name}\`: ${m.slug} declares it differently from ${first.declaredBy}; ${first.declaredBy}'s declaration stands`,
        );
    }
  }
  return { decls, warnings };
}

/** What `GATEWAY_CONNECT_SERVERS` carries: the declarations, without who declared them. */
export function gatewayConnectServers(
  decls: readonly GatewayConnectDecl[],
): GatewayConnectServer[] {
  return decls.map((d) => ({
    name: d.name,
    label: d.label,
    url: d.url,
    scopes: d.scopes,
    mintUrl: d.mintUrl,
    revokeUrl: d.revokeUrl,
    ...(d.api ? { api: d.api } : {}),
    ...(d.manage ? { manage: d.manage } : {}),
  }));
}

/**
 * Every gateway value for a host, from the spec (plain values), the fleet's
 * repositories, the fleet's connect-capable servers
 * and the runner-resolved secret VALUES, driven by the declaration table.
 * Throws on a spec without a `gateway:` block and on a fleet with nothing
 * enabled. `GATEWAY_CONNECT_SERVERS` is written only when there is one (the
 * compose default `[]` stands otherwise), so a fleet without `connect`
 * renders the env file it always did.
 */
export function gatewayEnv(
  spec: HostSpec,
  secrets: Readonly<Record<string, string>>,
  repos: readonly string[],
  connect: readonly GatewayConnectServer[] = [],
  admit?: GatewayAdmit,
  /** The coordination repository (`owner/name`) when it is not the first gate repository (a restricted `admit`). */
  workspaceRepo?: string,
): GatewayEnv {
  const block = spec.gateway;
  if (!block) throw new Error(`host ${spec.id} has no \`gateway:\` block`);
  if (repos.length === 0)
    throw new Error(`host ${spec.id}: ${NO_GATEWAY_REPO}`);
  const gate = podGateDefaults(spec);
  const servers = [...toolsServer(spec, connect), ...connect];
  const computed: Record<string, string> = {
    GATEWAY_GITHUB_REPOS: repos.join(","),
    GATEWAY_PUBLIC_ORIGIN: webOrigin(spec, block.host),
    // Where a pod reaches it, when that is not the public origin (the pods of this machine ask Traefik).
    ...(gatewayThroughTraefik(spec)
      ? { GATEWAY_POD_ORIGIN: podGatewayOrigin(spec) }
      : {}),
    // `coordinationRepo`'s choice (listed first): the pod's workspace.
    GATEWAY_DEFAULT_WORKSPACE: memberName(workspaceRepo ?? repos[0]!),
    // The pod gate: the zone the pods' hostnames are rendered in, and the app
    // (`https://app.<zone>`) a browser without a pod cookie signs in at.
    GATEWAY_POD_ZONE: gate.zone,
    GATEWAY_APP_ORIGIN: gate.appOrigin,
    // The web app served by this host (`gateway.app.serve: host`): where the
    // image holds it and the port it answers on. Absent otherwise, so the
    // server serves no app and the env file is what it was.
    ...(hostServesApp(spec)
      ? {
          GATEWAY_APP_DIR,
          GATEWAY_APP_PORT: String(GATEWAY_APP_PORT),
        }
      : {}),
    // The connect-capable servers and the integrations: MCP urls and the mint/revoke URLs, nothing
    // secret (the gateway discovers the rest and is its own client id).
    ...(servers.length
      ? { GATEWAY_CONNECT_SERVERS: JSON.stringify(servers) }
      : {}),
    ...(gatewayAdmitMode(admit) === "all" ? { GATEWAY_ADMIT: "all" } : {}),
    ...clusterComputed(spec),
    ...(block.tools
      ? {
          GATEWAY_TOOLS_ORIGIN: webOrigin(spec, block.tools.host),
          GATEWAY_TOOLS_ADDRESS: `${TOOLS_CONTAINER}:${TOOLS_PORT}`,
        }
      : {}),
  };
  const env: GatewayEnv = {};
  for (const row of gatewayRowsOf(spec)) {
    let value: string | undefined;
    if (row.source === "computed") {
      value = computed[row.env];
    } else if (row.source === "value") {
      const v = gatewayFieldValue(block, row.field!);
      value = v === undefined ? row.default : gatewayValueText(v, row.format);
    } else {
      const ref = refOf(block, row);
      const name = ref ? secretName(ref) : undefined;
      const resolved = name ? secrets[name] : undefined;
      if (row.required && !resolved) {
        throw new Error(
          `secret \`${name}\` (${row.why}) was not resolved before converge — hostSecretNames() must include every gateway secret`,
        );
      }
      value = resolved;
      if (row.env === "GATEWAY_CLUSTER_KEY" && value !== undefined)
        refuseShortClusterKey(spec, value);
    }
    if (value === undefined || value === "") continue;
    env[row.env] = value;
  }
  // Both are made by the verb that applies them (host/stored-secrets.ts `mintToolsSecrets`): the one the two share, and the
  // key each person's sign-in to the tools server is kept under.
  for (const name of ["GATEWAY_TOOLS_SECRET", "GATEWAY_CONNECT_KEY"])
    if (block.tools && !env[name])
      throw new Error(
        `host ${spec.id}: \`gateway.tools\` needs ${name}, which is not stored: \`hq host up --host ${spec.id}\` makes it`,
      );
  return env;
}

/** The tools server of this host as an integration of the gateway: nothing of it is written in the fleet file. */
function toolsServer(
  spec: HostSpec,
  connect: readonly GatewayConnectServer[],
): GatewayConnectServer[] {
  const tools = spec.gateway?.tools;
  if (!tools) return [];
  if (connect.some((c) => c.name === TOOLS_INTEGRATION))
    throw new Error(
      `host ${spec.id}: \`${TOOLS_INTEGRATION}\` is the name of the tools server this host runs (\`gateway.tools\`): give the integration or connect server of that name in the fleet another one`,
    );
  const api = `${webOrigin(spec, tools.host)}/api`;
  return [
    {
      name: TOOLS_INTEGRATION,
      label: tools.label,
      url: api,
      scopes: ["executor", "offline_access"],
      mintUrl: null,
      revokeUrl: null,
      api,
      manage: true,
    },
  ];
}

/** The bytes the server wants of the cluster key (`apps/gateway/src/server/serve.ts`, `CLUSTER_KEY_MIN_BYTES`). */
export const CLUSTER_KEY_MIN_BYTES = 32;

/**
 * A key the server would refuse at start is refused here, before the host is
 * touched: every converge reads the resolved value anyway.
 */
function refuseShortClusterKey(spec: HostSpec, key: string): void {
  if (Buffer.byteLength(key) >= CLUSTER_KEY_MIN_BYTES) return;
  throw new Error(
    `host ${spec.id}: the cluster key (\`gateway.cluster.keyFrom\`, stored as \`${clusterIdentity(spec)?.keyRef}\`) is ${Buffer.byteLength(key)} bytes and the gateway needs at least ${CLUSTER_KEY_MIN_BYTES} (it refuses to start otherwise): store a longer one on every host of the cluster, for example \`openssl rand -hex 32 | hq secrets set ${clusterIdentity(spec)?.keyRef} --host hosts/${spec.id}.yml\``,
  );
}

/**
 * The computed cluster values of a host: the bucket with its prefix, the address this node listens on
 * inside its container, and the address the other nodes reach it on (its tailnet name).
 */
function clusterComputed(spec: HostSpec): Record<string, string> {
  const cluster = spec.gateway?.cluster;
  const id = clusterIdentity(spec);
  if (!cluster || !id) return {};
  const port = cluster.port ?? GATEWAY_CLUSTER_DEFAULT_PORT;
  return {
    GATEWAY_CLUSTER_BUCKET: clusterBucketUrl(id),
    GATEWAY_CLUSTER_ADDRESS: `0.0.0.0:${port}`,
    GATEWAY_CLUSTER_ADVERTISE: `${cluster.advertise ?? tailscaleHostname(spec)}:${port}`,
  };
}

function refOf(block: object, row: GatewayConfigEntry): string | undefined {
  const v = gatewayFieldValue(block, row.field!);
  return typeof v === "string" ? v : row.defaultRef;
}

/**
 * `KEY='value'` lines for `docker compose --env-file`: the PLAIN values compose
 * interpolates into the service. Not one credential: those travel as files
 * (`gatewaySecretFiles`). Single-quoted so compose applies no interpolation;
 * a value the quoting cannot carry is refused rather than mangled.
 */
export function renderGatewayEnvFile(env: GatewayEnv): string {
  const lines: string[] = [];
  for (const row of GATEWAY_CONFIG) {
    if (row.sensitive) continue;
    const v = env[row.env];
    if (v === undefined) continue;
    if (/[\n\r']/.test(v)) {
      throw new Error(
        `gateway env ${row.env}: the value contains a newline or a single quote, which the env file cannot carry`,
      );
    }
    lines.push(`${row.env}='${v}'`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The credentials, one file each, under the host's `gateway-secrets/`
 * directory. The compose file mounts EVERY credential row, so an OPTIONAL one
 * that is not seeded (the OAuth client secret) still gets its file -- empty,
 * which the server reads as "not set" -- or `compose up` would fail on a
 * missing secret file.
 */
export function gatewaySecretFiles(
  env: GatewayEnv,
  /** The host is a cluster node: its three cluster credentials are files too. */
  clustered = false,
  /** The host's gateway has an identity (`gateway.identity`): its identity key is a file too. */
  identified = false,
  /** The host runs a tools server (`gateway.tools`): the secret they share is a file too. */
  tools = false,
): { name: string; content: string }[] {
  const out: { name: string; content: string }[] = [];
  for (const row of gatewayRowsFor(false, clustered, identified, tools)) {
    if (!row.sensitive) continue;
    const v = env[row.env];
    if (v === undefined) {
      if (!row.required)
        out.push({ name: gatewaySecretFile(row.env), content: "" });
      continue;
    }
    out.push({ name: gatewaySecretFile(row.env), content: v });
  }
  return out;
}

/** Every credential VALUE in a resolved env: what the remote-output masker must hold. */
export function gatewaySecretValues(env: GatewayEnv): string[] {
  const out: string[] = [];
  for (const row of GATEWAY_CONFIG) {
    const v = env[row.env];
    if (row.sensitive && v !== undefined) out.push(v);
  }
  return out;
}

/**
 * How a route template's ONE router attaches to this host's ingress: behind a
 * tunnel it sits on the plain `web` entry point (the template's own line); on a
 * host serving the web itself it sits on the TLS entry point with the
 * certificate resolver. The ingress seam decides, for every route file alike.
 */
function attachToIngress(spec: HostSpec, text: string, file: string): string {
  const r = ingressProvider(spec).routers(spec);
  if (r.entryPoints.join() === "web" && !r.tls) return text;
  const lines = [
    ...r.entryPoints.map((e) => `        - ${e}\n`),
    ...(r.tls
      ? [`      tls:\n        certResolver: ${r.tls.certResolver}\n`]
      : []),
  ].join("");
  if (!text.includes("        - web\n"))
    throw new Error(`${file} has no \`web\` entry point line`);
  return text.replaceAll("        - web\n", lines);
}

/**
 * The web app's route file (`packages/orchestrator/host/traefik.app.yml` → `dynamic/app.yml`), for a
 * host that serves the app itself (`gateway.app.serve: host`): the app's
 * hostname to the gateway container's app port. Two substitutions, `APP_HOST`
 * and `APP_PORT`, and the ingress's entry points. No forwardAuth: the app's
 * own worker gates every route but its sign-in page.
 */
export function renderAppRoute(spec: HostSpec, template: string): string {
  if (!spec.gateway)
    throw new Error(`host ${spec.id} has no \`gateway:\` block`);
  if (!hostServesApp(spec))
    throw new Error(
      `host ${spec.id} does not serve the app (\`gateway.app.serve\` is not \`host\`), so it has no app route`,
    );
  for (const placeholder of ["APP_HOST", "APP_PORT"])
    if (!template.includes(placeholder))
      throw new Error(
        `packages/orchestrator/host/traefik.app.yml has no ${placeholder} placeholder to substitute`,
      );
  return attachToIngress(
    spec,
    template
      .split("APP_HOST")
      .join(appHostname(spec))
      .split("APP_PORT")
      .join(String(GATEWAY_APP_PORT)),
    "packages/orchestrator/host/traefik.app.yml",
  );
}

/** The Traefik route file with the ONE substitution: `GATEWAY_HOST` → `gateway.host`. */
export function renderGatewayRoute(spec: HostSpec, template: string): string {
  if (!spec.gateway)
    throw new Error(`host ${spec.id} has no \`gateway:\` block`);
  if (!template.includes("GATEWAY_HOST")) {
    throw new Error(
      "packages/orchestrator/host/traefik.gateway.yml has no GATEWAY_HOST placeholder to substitute",
    );
  }
  let out = attachToIngress(
    spec,
    withCheckCacheRoute(
      spec,
      withToolsRoute(
        spec,
        template.split("GATEWAY_HOST").join(spec.gateway.host),
      ),
    ),
    "packages/orchestrator/host/traefik.gateway.yml",
  );
  if (gatewayThroughTraefik(spec)) {
    // A container cannot open a `*.localhost` name (its loopback is its own) nor a device of the tailnet,
    // so it asks Traefik by its container name (`podGatewayOrigin`), and that name is the gateway's too.
    const rule = `      rule: "Host(\`${spec.gateway.host}\`)"\n`;
    if (!out.includes(rule))
      throw new Error(
        "packages/orchestrator/host/traefik.gateway.yml has no gateway rule line",
      );
    out = out.replace(
      rule,
      `      rule: "Host(\`${spec.gateway.host}\`) || Host(\`${TRAEFIK_CONTAINER}\`)"\n`,
    );
  }
  const r = ingressProvider(spec).routers(spec);
  if (!r.trustForwardedHeaders) {
    // The key line, not the comment above it that quotes it.
    const key = "        trustForwardHeader: true\n";
    if (!out.includes(key))
      throw new Error(
        "packages/orchestrator/host/traefik.gateway.yml has no trustForwardHeader line",
      );
    out = out.replace(key, "        trustForwardHeader: false\n");
  }
  if (!r.platformAddress) out = withOwnAddress(out);
  return out;
}

/** The router's middleware list in the route template, and the definition the first middleware is followed by. */
const GATEWAY_ROUTER_MIDDLEWARES =
  "      middlewares:\n        - gateway-hsts\n";
const GATEWAY_HSTS_DEFINITION = "    gateway-hsts:\n";

/**
 * A host whose ingress is not a Cloudflare tunnel has no Cloudflare in front of it, so the
 * `Cf-Connecting-Ip` (and `True-Client-Ip`) header on a request is a client's own writing. The
 * gateway reads the connecting address from the first of them (apps/gateway/src/auth/open-limits.ts
 * `clientAddress`), which would let a caller pick the bucket of the limits on the open sign-in
 * endpoints. The router gets a middleware that deletes both (an empty value deletes a header), so
 * the gateway falls back to the address Traefik's own `X-Forwarded-For` states. Behind a tunnel the
 * edge sets the header and it is kept.
 */
function withOwnAddress(route: string): string {
  const file = "packages/orchestrator/host/traefik.gateway.yml";
  if (!route.includes(GATEWAY_ROUTER_MIDDLEWARES))
    throw new Error(`${file} has no gateway router middleware list`);
  if (!route.includes(GATEWAY_HSTS_DEFINITION))
    throw new Error(`${file} has no gateway-hsts middleware to follow`);
  return route
    .replace(
      GATEWAY_ROUTER_MIDDLEWARES,
      `${GATEWAY_ROUTER_MIDDLEWARES}        - gateway-own-address\n`,
    )
    .replace(
      GATEWAY_HSTS_DEFINITION,
      '    gateway-own-address:\n      headers:\n        customRequestHeaders:\n          Cf-Connecting-Ip: ""\n          True-Client-Ip: ""\n' +
        GATEWAY_HSTS_DEFINITION,
    );
}

/**
 * Traefik's access log on a host that runs the gateway (it has a `gateway:` block, local or
 * remote): the request path and request line are left out of every line. A hook's secret is part
 * of its URL path (`/hooks/<name>/<secret>`) and a sign-in or pod ticket is in a query string, and
 * `RequestPath` and `RequestLine` carry both. Method, status, duration, router, service and the
 * client address stay. A host with no gateway keeps the log as it was.
 */
export function gatewayAccessLog(spec: HostSpec, yml: string): string {
  if (!spec.gateway) return yml;
  const line = "accessLog: {}\n";
  if (!yml.includes(line))
    throw new Error(
      `host ${spec.id}: traefik.yml has no \`accessLog: {}\` line to drop the request path from`,
    );
  return yml.replace(
    line,
    "accessLog:\n  fields:\n    defaultMode: keep\n    names:\n      RequestPath: drop\n      RequestLine: drop\n",
  );
}

/**
 * The route file of a host whose gateway runs elsewhere (`gateway.remote`,
 * `packages/orchestrator/host/traefik.gateway.remote.yml` → `dynamic/gateway.yml`): the pod gate and the
 * sign-in callback service, both pointed at the gateway's public name. The ONE substitution is
 * `GATEWAY_HOST`; a host on `ingress.provider: direct` does not trust forwarded headers, as in
 * `renderGatewayRoute`.
 */
export function renderRemoteGatewayRoute(
  spec: HostSpec,
  template: string,
): string {
  if (!spec.gateway?.remote)
    throw new Error(`host ${spec.id} has no \`gateway.remote\``);
  if (!template.includes("GATEWAY_HOST"))
    throw new Error(
      "packages/orchestrator/host/traefik.gateway.remote.yml has no GATEWAY_HOST placeholder to substitute",
    );
  let out = template.split("GATEWAY_HOST").join(spec.gateway.host);
  if (!ingressProvider(spec).routers(spec).trustForwardedHeaders) {
    const key = "        trustForwardHeader: true\n";
    if (!out.includes(key))
      throw new Error(
        "packages/orchestrator/host/traefik.gateway.remote.yml has no trustForwardHeader line",
      );
    out = out.replace(key, "        trustForwardHeader: false\n");
  }
  return out;
}

const IMAGE_MARKER = "@@GATEWAY_IMAGE@@";

const COMPOSE_MARKERS = {
  environment: "    # @@GATEWAY_ENVIRONMENT@@",
  serviceSecrets: "    # @@GATEWAY_SERVICE_SECRETS@@",
  secrets: "# @@GATEWAY_SECRETS@@",
  clusterPorts: "    # @@GATEWAY_CLUSTER_PORTS@@",
  machineEgress: "    # @@GATEWAY_MACHINE_EGRESS@@",
} as const;

/**
 * The compose variable a clustered host's cluster port is published on: the
 * host's OWN tailnet address, which the converge reads from the host
 * (`tailscale ip -4`) and exports before it runs compose. Unset it is the loopback
 * address, so a compose project that is only read (an image pull, `config`)
 * and a host that failed to read its address never publish the port anywhere else.
 */
export const GATEWAY_CLUSTER_BIND_VAR = "FACTORY_GATEWAY_CLUSTER_BIND";
/** The dedicated bridge a cluster node's container is on, and the interface name the host firewall matches. */
const GATEWAY_CLUSTER_NETWORK = "gateway-cluster";
export const GATEWAY_CLUSTER_BRIDGE = "br-gateway";

const commentLines = (note: string, indent: string): string =>
  note
    .split("\n")
    .map((l) => `${indent}# ${l}`)
    .join("\n");

/**
 * The compose file with its three derived sections filled from the
 * declaration table: the service's `environment:` (each plain value as a
 * `${VAR}` interpolation from `gateway.env`, each credential as
 * `VAR_FILE: /run/secrets/<file>`), the service's `secrets:` list and the
 * top-level `secrets:`. No credential value is ever in the result.
 */
export function renderGatewayCompose(
  template: string,
  image: string = GATEWAY_IMAGE_REPOSITORY,
  /** The host serves the web app (`hostServesApp`): the app's rows are rendered too. */
  servesApp = false,
  /** The host is a cluster node (`hostIsClustered`): its rows, the published cluster port and the cluster's own network are rendered too. */
  clusterPort?: number,
  /** The host's gateway has an identity (`gateway.identity`): its rows are rendered too. */
  identified = false,
  /** The machine's proxy and CA, when the host has them: the service dials out through them. */
  machine?: PodMachineEgress | undefined,
  /** The host runs a tools server (`gateway.tools`): its rows are rendered too. */
  tools = false,
): string {
  const clustered = clusterPort !== undefined;
  if (!template.includes(IMAGE_MARKER))
    throw new Error(
      `packages/orchestrator/host/docker-compose.gateway.yml has no \`${IMAGE_MARKER}\` marker to substitute`,
    );
  for (const m of Object.values(COMPOSE_MARKERS)) {
    if (!template.includes(m))
      throw new Error(
        `packages/orchestrator/host/docker-compose.gateway.yml has no \`${m.trim()}\` marker to substitute`,
      );
  }
  const rows = gatewayRowsFor(servesApp, clustered, identified, tools);
  const env: string[] = [];
  // The machine's CA, for the Node process that relays the gateway's outbound calls through the
  // machine's proxy (apps/gateway/src/server/egress-relay.ts): the proxy variables come from the env file.
  if (machine?.caFile)
    env.push(`      NODE_EXTRA_CA_CERTS: ${GATEWAY_MACHINE_CA_PATH}`);
  for (const row of rows) {
    if (row.consumer !== "service") continue;
    if (row.note) env.push(commentLines(row.note, "      "));
    if (row.sensitive) {
      const path = `${GATEWAY_SECRETS_PATH}/${gatewaySecretFile(row.env)}`;
      env.push(`      ${row.env}_FILE: ${path}`);
      continue;
    }
    const expr = row.default
      ? `\${${row.env}:-${row.default}}`
      : row.required
        ? `\${${row.env}}`
        : `\${${row.env}:-}`;
    env.push(`      ${row.env}: ${expr}`);
  }
  const files = rows
    .filter((r) => r.sensitive)
    .map((r) => gatewaySecretFile(r.env));
  const svc = ["    secrets:", ...files.map((f) => `      - ${f}`)];
  const top = [
    "secrets:",
    ...files.map((f) => `  ${f}:\n    file: ./gateway-secrets/${f}`),
  ];
  const imageLine = `    image: ${IMAGE_MARKER}:`;
  if (isMachineImage(image) && !template.includes(imageLine))
    throw new Error(
      `packages/orchestrator/host/docker-compose.gateway.yml has no \`${imageLine.trim()}\` line to add the pull policy to`,
    );
  let out = (
    isMachineImage(image)
      ? template.replace(
          imageLine,
          `    # Built on this machine (\`hq host images\`), so never pulled.\n    pull_policy: never\n${imageLine}`,
        )
      : template
  )
    .split(IMAGE_MARKER)
    .join(image)
    .replace(
      COMPOSE_MARKERS.environment,
      ["    environment:", ...env].join("\n"),
    )
    .replace(COMPOSE_MARKERS.serviceSecrets, svc.join("\n"))
    .replace(COMPOSE_MARKERS.secrets, top.join("\n"));
  out = withMachineEgress(out, machine);
  if (!clustered) return out.replace(`${COMPOSE_MARKERS.clusterPorts}\n`, "");
  const sharedNetwork = "    networks: [traefik-public]\n";
  if (!out.includes(sharedNetwork))
    throw new Error(
      "packages/orchestrator/host/docker-compose.gateway.yml has no `networks: [traefik-public]` line to add the cluster network to",
    );
  out = out
    .replace(
      `${COMPOSE_MARKERS.clusterPorts}\n`,
      [
        "    # THE CLUSTER PORT (`gateway.cluster`): published on this host's tailnet address",
        "    # only (read at converge, `tailscale ip -4`), never on the public address; the host",
        "    # firewall lets nothing but the tailnet reach it and drops it from every pod.",
        "    ports:",
        `      - "\${${GATEWAY_CLUSTER_BIND_VAR}:-${GATEWAY_CLUSTER_BIND_FALLBACK}}:${clusterPort}:${clusterPort}"`,
        "",
      ].join("\n"),
    )
    .replace(
      sharedNetwork,
      `    # The cluster network is the one bridge the host firewall lets reach the other nodes.\n    networks: [traefik-public, ${GATEWAY_CLUSTER_NETWORK}]\n`,
    );
  return out.replace(
    /\nnetworks:\n/,
    `\nnetworks:\n  ${GATEWAY_CLUSTER_NETWORK}:\n    driver: bridge\n    driver_opts:\n      com.docker.network.bridge.name: ${GATEWAY_CLUSTER_BRIDGE}\n`,
  );
}

/** Where the gateway container finds the machine's CA (read-only). */
const GATEWAY_MACHINE_CA_PATH = "/opt/factory/machine-ca.crt";
const GATEWAY_DATA_MOUNT = "      - gateway-data:/data";

/**
 * The machine's proxy and CA in the gateway's service, the way a pod's member gets them: the 0600
 * env file of the standard variables, the name of the machine when the proxy is on its loopback
 * (compose `extra_hosts` with `host-gateway`), and the CA mounted read-only. The gateway's own
 * code calls GitHub (sign-in, the App's tokens, the broker), so a machine whose only way out is
 * a proxy needs it here too; without the machine's egress the file is what it was.
 */
function withMachineEgress(
  compose: string,
  machine: PodMachineEgress | undefined,
): string {
  const marker = COMPOSE_MARKERS.machineEgress;
  if (!machine || (!machine.proxy && !machine.caFile))
    return compose.replace(`${marker}\n`, "");
  const lines = [
    "    # THE MACHINE'S EGRESS (host spec `egress`, or the engine's own proxy variables on this",
    "    # machine): the standard variables from a 0600 file the engine wrote, the CA read-only.",
  ];
  if (machine.proxy) {
    if (!machine.envFile)
      throw new Error("gateway: the machine's proxy has no env file");
    lines.push("    env_file:", `      - ${JSON.stringify(machine.envFile)}`);
    if (machine.proxy.viaMachine)
      lines.push(
        "    extra_hosts:",
        `      - "${MACHINE_HOST_NAME}:host-gateway"`,
      );
  }
  let out = compose.replace(marker, lines.join("\n"));
  if (machine.caFile) {
    if (!out.includes(GATEWAY_DATA_MOUNT))
      throw new Error(
        `packages/orchestrator/host/docker-compose.gateway.yml has no \`${GATEWAY_DATA_MOUNT.trim()}\` line to add the machine's CA to`,
      );
    out = out.replace(
      GATEWAY_DATA_MOUNT,
      `${GATEWAY_DATA_MOUNT}\n      - ${JSON.stringify(`${machine.caFile}:${GATEWAY_MACHINE_CA_PATH}:ro`)}`,
    );
  }
  return out;
}
/** Every secret name a host's `gateway:` block refers to, for the runner to resolve (table order). */
export function gatewaySecretNames(spec: HostSpec): string[] {
  const block = spec.gateway;
  if (!block) return [];
  const names: string[] = [];
  for (const row of gatewayRowsOf(spec)) {
    if (row.source !== "ref") continue;
    const ref = refOf(block, row);
    if (ref) names.push(secretName(ref));
  }
  return names;
}
