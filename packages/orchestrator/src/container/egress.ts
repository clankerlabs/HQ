import { sha256 } from "../shared/values.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import type { PodEgressPaths } from "./layout.ts";
import {
  type ContainerProxy,
  EGRESS_BUNDLES,
  egressDeniedAddresses,
  expandEgressAllow,
} from "../pod/egress.ts";

/**
 * The per-pod EGRESS PROXY (`egress.proxy`; the pod holds only proxy tokens): iron-proxy (https://github.com/paradigmxyz/iron-proxy),
 * one sidecar per pod, ON BY DEFAULT: a member that declares no
 * `egress.proxy` gets it with `EGRESS_BASELINE_ALLOW`; a member that declares
 * one gets exactly its own `allow`; `enabled: false` opts that member out, and
 * the pod runs without a proxy only when every member opted out.
 *
 * WHAT IT CHANGES, and only when on:
 *
 *   - a pod-private network `egress` with a fixed /24; the proxy holds `.2`
 *     on it, and `net` (the pod's network namespace, so every member) joins
 *     it and takes the proxy as its DNS server — every name that is not in
 *     `EGRESS_DNS_PASSTHROUGH` resolves to the proxy, so HTTP(S) flows
 *     through it. A workload that dials a literal address instead meets
 *     `net`'s lockdown chain (images/entrypoint.sh `apply_egress_lockdown`),
 *     which lets a member's new connections reach the proxy and nothing else;
 *   - whatever name or address a request names, the proxy refuses to dial
 *     cloud metadata, loopback, link-local and private addresses
 *     (`upstream_deny_cidrs`, pod/egress.ts `egressDeniedAddresses`), checked
 *     on the address it resolved, so a name pointed inward is refused like the
 *     address written out;
 *   - the proxy terminates TLS with a CA the engine generates on the host at
 *     the first provision (`_egress/ca.{crt,key}`); the certificate is
 *     mounted read-only into every member, whose entrypoint installs it into
 *     the system trust store; the key is mounted into the proxy alone;
 *   - each listed secret is a PROXY TOKEN in the members' env file, and the
 *     real value is a 0400 file mounted into the proxy (a `file` source, so
 *     it is never in the proxy's environment, `docker inspect` or argv).
 *
 * TOKENS ARE DERIVED, NOT MINTED: `egressToken(project, name)` is a pure
 * function of the pod and the secret's name. A token is worthless off the
 * proxy — it is swapped only on a request from inside this pod's network to
 * the hosts the manifest names — so it needs to be unique and stable, not
 * secret; stable is what lets an unchanged pod keep byte-identical files
 * (the change gate that decides whether a member is recreated).
 */

export const EGRESS_SERVICE = "egress";
export const EGRESS_NETWORK = "egress";
/** The proxy's address on its network: `.2` of the /24 (Docker's gateway is `.1`). */
const EGRESS_PROXY_HOST_OCTET = 2;
/** Docker numbers the pod's own containers from `.128`, so `.2` is never taken by one of them first. */
const EGRESS_IP_RANGE_HOST_OCTET = 128;

/**
 * iron-proxy v0.52.0, the multi-arch index digest of `ironsh/iron-proxy:0.52.0`
 * (Docker Hub; `linux/amd64` and `linux/arm64`). Digest-pinned
 * like every other sidecar: a floating tag would change under a developer
 * on the next `provision`. A manifest overrides it with its own digest
 * (`egress.proxy.image`).
 */
export const EGRESS_IMAGE =
  "ironsh/iron-proxy:0.52.0@sha256:004fdc067dc4cc47cebfc0dab3c63ab9a5e21a3230c965e69775a565df99efc6";

/** Where the proxy finds its files (iron-proxy's documented layout). */
/** A folder, so that the file `net` renames into place is the one the proxy reads at its next reload. */
export const EGRESS_CONFIG_DIR_MOUNT = "/etc/iron-proxy/config";
export const EGRESS_CONFIG_MOUNT = `${EGRESS_CONFIG_DIR_MOUNT}/proxy.yaml`;
export const EGRESS_CA_CERT_MOUNT = "/etc/iron-proxy/ca.crt";
export const EGRESS_CA_KEY_MOUNT = "/etc/iron-proxy/ca.key";
export const EGRESS_SECRETS_MOUNT = "/etc/iron-proxy/secrets";

/**
 * iron-proxy's management API (`management:` in `proxy.yaml`; v0.52.0
 * `internal/management/server.go`), on for every pod proxy so `net` can ask
 * for `POST /v1/reload` after it changes a connected value
 * (`images/bin/factory-pod-connections`). It listens on the proxy's own
 * address on the pod-private `egress` network and nowhere else. Its three
 * routes all demand the per-pod key as a bearer (a constant-time compare,
 * 401 otherwise): `/v1/reload` (POST: re-read `proxy.yaml`, rebuild every
 * transform, swap atomically; 422 keeps the old pipeline), and `/v1/status`
 * and `/v1/sync`, which answer 404 in standalone mode (they exist only for a
 * control-plane-managed proxy). No route returns a secret value or the
 * config: the worst a caller holding the key can do is make the proxy re-read
 * its own files. The key is in the proxy's environment (`api_key_env`) and
 * `net`'s, never in a member's.
 */
export const EGRESS_MANAGEMENT_PORT = 9091;
export const EGRESS_MANAGEMENT_KEY_ENV = "IRON_MANAGEMENT_API_KEY";

/**
 * A connect-capable secret's `failure_ttl`: iron-proxy caches a failed read
 * (missing or empty file) for a minute by default, so a value written while
 * the proxy runs would wait that long if the reload that follows it were
 * lost. With 5 s the connect lands anyway (measured).
 */
const EGRESS_CONNECT_FAILURE_TTL = "5s";

/** Where a member finds the CA certificate (`entrypoint.sh` `install_egress_ca`, `FACTORY_EGRESS_CA`). */
export const EGRESS_MEMBER_CA_PATH = "/opt/factory/egress-ca.crt";
/** The system bundle `update-ca-certificates` rebuilds (Debian/Ubuntu, the base image). */
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/**
 * Names the proxy must NOT capture: the tailnet's control plane and relays.
 * `net` keeps the device on the tailnet by talking to them directly, and a
 * TLS-terminating proxy in front of Tailscale's own protocol would break it.
 * The proxy forwards these lookups to its OS resolver, so the answer is the
 * real address and the traffic never touches the proxy.
 */
export const EGRESS_DNS_PASSTHROUGH = [
  "tailscale.com",
  "*.tailscale.com",
  "*.tailscale.io",
] as const;

/**
 * What a member that declares no `egress.proxy` may reach: what the base
 * image itself needs whatever the repository is — git and the GitHub APIs,
 * the npm and PyPI registries, the OS package mirrors, and the three agent
 * harnesses every pod ships (Claude Code, Codex, the Antigravity CLI). The host's own gateway is
 * added by `podEgress` from the host spec. Anything else the repository
 * calls is its `egress.proxy.allow` to declare; a member that declares its
 * own list gets exactly that list and not this one.
 */
export const EGRESS_BASELINE_ALLOW: readonly string[] = [
  ...EGRESS_BUNDLES.github,
  ...EGRESS_BUNDLES.npm,
  ...EGRESS_BUNDLES.pypi,
  "archive.ubuntu.com",
  "security.ubuntu.com",
  "deb.debian.org",
  "deb.nodesource.com",
  "*.anthropic.com",
  "claude.ai",
  "*.claude.ai",
  "*.openai.com",
  "chatgpt.com",
  "*.chatgpt.com",
  // The Antigravity CLI (`agy`): the hostnames Google's enterprise guide lists for it, over
  // port 443 (the global names, which the CLI uses at sign-in whatever the region, and the US
  // and EU multi-region ones). Not here: the mutual-TLS names (only for an organisation that
  // enforces mTLS: its host spec adds them under `egress.proxy.allow`) and any name the guide
  // does not give, such as the Gemini API's own.
  "businessaicode.googleapis.com",
  "businessaicode.us.rep.googleapis.com",
  "businessaicode.eu.rep.googleapis.com",
  "aiplatform.googleapis.com",
  "aiplatform.us.rep.googleapis.com",
  "aiplatform.eu.rep.googleapis.com",
  "discoveryengine.googleapis.com",
  "us-discoveryengine.googleapis.com",
  "eu-discoveryengine.googleapis.com",
  "cloudcode-pa.googleapis.com",
  // Google's token endpoint: the sign-in code the developer pastes is exchanged here, from the pod.
  "oauth2.googleapis.com",
];

type EgressManifest = Pick<ResolvedManifest, "egress"> & {
  access?: Pick<ResolvedManifest["access"], "ssh"> | undefined;
};

/**
 * The host a member's sshd fetches authorized keys from (images/bin/
 * factory-authorized-keys), allowed through the proxy without a second
 * declaration, or a member behind the proxy would have no keys
 * (host-diagnostics). `list` fetches nothing.
 */
export function keySourceHost(
  keySource: ResolvedManifest["access"]["ssh"]["keySource"] | undefined,
): string | undefined {
  switch (keySource) {
    case "github-keys":
      return "github.com";
    case "sshid":
      return "sshid.io";
    default:
      return undefined;
  }
}

export interface EgressSecretPlan {
  name: string;
  /** The value the pod holds instead of the real one. */
  token: string;
  hosts: string[];
  headers: string[];
  require: boolean;
  /**
   * The real value is the pod OWNER's own: the host store holds it under
   * `perDeveloperSecretName(name, login)` and never hands this pod the bare
   * `name`. The proxy file and the token are named by `name` either way —
   * only where secrets.ts READS the value changes.
   */
  perDeveloper: boolean;
}

/**
 * The store name of a per-developer secret: `NAME__<LOGIN>`, the GitHub
 * login upper-cased with every character outside `[A-Z0-9]` as `_`
 * (`alice` → `NAME__ALICE`, `white-hat` → `NAME__WHITE_HAT`, `o'neil` →
 * `NAME__O_NEIL`), so the result is an identifier every secrets provider
 * accepts. The double underscore is the seam `parsePerDeveloperSecretName`
 * splits on. There is deliberately NO fallback to the bare `NAME` anywhere
 * (secrets.ts): a shared value standing in for a missing developer's would
 * silently give every pod on the host one identity again.
 */
export function perDeveloperSecretName(name: string, login: string): string {
  const trimmed = login.trim();
  if (!trimmed) throw new Error("perDeveloperSecretName: an empty login");
  return `${name}__${trimmed.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
}

/**
 * The inverse, for `orchestrator secrets list`: a stored name of the shape
 * `NAME__LOGIN` (the suffix all `[A-Z0-9_]`, as the forward form writes it)
 * is a developer's row. The split is on the LAST `__`, so a manifest name
 * that itself carries one still parses; a name with no such seam is a plain
 * row (`undefined`).
 */
export function parsePerDeveloperSecretName(
  stored: string,
): { name: string; developer: string } | undefined {
  const m = /^(.+)__([A-Z0-9_]+)$/.exec(stored);
  if (!m || !m[1] || m[1].endsWith("_")) return undefined;
  return { name: m[1], developer: m[2]! };
}

/** The name the host store is read under for one secret of the plan: the developer's own, or the shared one. */
export function egressStoreName(
  secret: Pick<EgressSecretPlan, "name" | "perDeveloper">,
  login: string,
): string {
  return secret.perDeveloper
    ? perDeveloperSecretName(secret.name, login)
    : secret.name;
}

/**
 * The per-developer egress secrets of a pod, by manifest name → store name,
 * from its members' manifests: `perDeveloper: true` in ANY member that turned
 * the proxy on makes the pod read the developer's own (the same OR
 * `podEgress` applies — a shared value can never be substituted for one
 * member's say-so). Pure, so `openPod` can use it before any plan exists.
 */
export function podPerDeveloperSecrets(
  members: readonly EgressManifest[],
  login: string,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of members) {
    const p = m.egress?.proxy;
    if (!p?.enabled) continue;
    for (const s of p.secrets)
      if (s.perDeveloper && !out.has(s.name))
        out.set(s.name, perDeveloperSecretName(s.name, login));
  }
  return out;
}

/**
 * The connect-capable HTTP MCP servers of a pod (`agents.http[].connect`),
 * by server name → the bearer env NAME, from its members'
 * manifests (the first member naming a server wins; the fleet's connect
 * list is de-duplicated by name the same way). What `provisionPod` swaps
 * a connection the gateway reports into: the bearer, when it is a
 * `perDeveloper` secret of the pod's proxy.
 */
function podConnectBearers(
  members: readonly Pick<ResolvedManifest, "agents">[],
): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of members)
    for (const h of m.agents.http)
      if (h.connect && !out.has(h.name)) out.set(h.name, h.bearer);
  return out;
}

/**
 * A connect-capable MCP server of the pod: its bearer is a `perDeveloper`
 * secret the proxy swaps, so the developer's connection from the app is that
 * secret's value (`net`'s `factory-pod-connections` writes it live).
 */
export interface EgressConnectServer {
  /** The `agents.http[].name` — what `GET /broker/connections` names it. */
  name: string;
  /** The bearer env NAME — the proxy's file under `secrets/`. */
  bearer: string;
}

/**
 * The connect-capable servers of an egress plan: `podConnectBearers`' servers
 * whose bearer is a `perDeveloper` secret of the plan (a shared value is never
 * swapped for a developer's connection), sorted by name.
 */
export function podEgressConnect(
  plan: Pick<EgressPlan, "secrets">,
  members: readonly Pick<ResolvedManifest, "agents">[],
): EgressConnectServer[] {
  const out: EgressConnectServer[] = [];
  for (const [name, bearer] of podConnectBearers(members)) {
    const sec = plan.secrets.find((s) => s.name === bearer);
    if (sec?.perDeveloper) out.push({ name, bearer });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * `_egress/connect.json`, what `factory-pod-connections` reads: the servers
 * and the file each one's value goes to, and whether a person may allow one
 * more address (`gateway.peopleMayAllow`). No value in it.
 */
export function renderConnectMap(
  servers: readonly EgressConnectServer[],
  addresses: boolean,
): string {
  return `${JSON.stringify({ servers: servers.map(({ name, bearer }) => ({ name, bearer })), addresses }, null, 2)}\n`;
}

export interface EgressPlan {
  image: string;
  subnet: string;
  gateway: string;
  /** The proxy's fixed address. */
  proxyIp: string;
  /** Docker's allocation range for the pod's own containers (the upper half of the /24). */
  ipRange: string;
  /** Every domain the proxy lets through: the members' `allow` and the hosts of their `secrets`. */
  allow: string[];
  /** The address ranges the proxy refuses to dial (pod/egress.ts `egressDeniedAddresses`). */
  deny: string[];
  /** The machine's proxy this one chains to, as a container dials it; absent = the proxy dials out itself. */
  upstream?: ContainerProxy | undefined;
  passthrough: string[];
  secrets: EgressSecretPlan[];
  /**
   * The secrets whose value `net` keeps live (`EgressConnectServer.bearer`):
   * always rendered, `require: true` and a short `failure_ttl`, the file
   * possibly absent (the proxy refuses 403 until a value exists). Empty
   * unless the provision attached them (`podEgressConnect`).
   */
  connect?: string[] | undefined;
}

/** The management API's address: the proxy's own IP on the pod's egress network. */
export function egressManagementUrl(plan: Pick<EgressPlan, "proxyIp">): string {
  return `http://${plan.proxyIp}:${EGRESS_MANAGEMENT_PORT}`;
}

/** `proxy-<name>-<24 hex>`: unique per pod and secret, stable across provisions. */
export function egressToken(project: string, name: string): string {
  const h = sha256(`${project}\0${name}`).slice(0, 24);
  return `proxy-${name.toLowerCase().replace(/_/g, "-")}-${h}`;
}

/**
 * How many pods with a proxy one host holds: one /24 of `172.16.0.0/16` each.
 * That /16 is the one RFC 1918 block no pool of the container engine hands
 * out (its built-in pools start at `172.17.0.0/16`, and the converge gives a
 * host `192.168.0.0/16` for its bridges, host/converge.ts; `10.0.0.0/8` is the
 * cloud's).
 */
export const EGRESS_SLOTS = 256;

/**
 * The pod's proxy network: the /24 of its SLOT. The slot is the host's to
 * give (`egressSlotScript`: a ledger under one host-wide lock, read when the
 * pod's state is), because the network has to differ from every other pod's
 * on the host and nothing a pod knows about itself guarantees that. It used
 * to be one byte of a hash of the project name: 256 values chosen by chance,
 * so two pods of twenty shared one more often than not, and the second could
 * not be created ("networks have overlapping IPv4").
 */
export function egressSubnetForSlot(slot: number): string {
  if (!Number.isInteger(slot) || slot < 0 || slot >= EGRESS_SLOTS)
    throw new Error(
      `egress: slot ${slot} is not one of the ${EGRESS_SLOTS} proxy networks a host holds`,
    );
  return `172.16.${slot}.0/24`;
}

function withHostOctet(subnet: string, octet: number): string {
  return subnet.replace(/\.0\/24$/, `.${octet}`);
}

/**
 * The pod's egress network is `internal` while an isolated member
 * (`repos[].pod.isolated`) sits on it: no gateway, no masquerade, so the
 * ONLY thing a member of its own namespace can reach beyond the pod's
 * private /24 is the proxy, which holds the second, outbound-only network.
 */
export const EGRESS_OUT_NETWORK = "egress-out";
/** The fixed addresses of isolated members start here (`.1` gateway, `.2` proxy, `.128/25` Docker's own range). */
const ISOLATED_FIRST_HOST_OCTET = 10;
/** How many isolated members one pod can address (`.10` to `.109`, below Docker's range). */
export const ISOLATED_MEMBERS_MAX = 100;

/** The address of the `index`-th (0-based) isolated member on the pod's egress network. */
export function egressIsolatedIp(
  plan: Pick<EgressPlan, "subnet">,
  index: number,
): string {
  if (!Number.isInteger(index) || index < 0 || index >= ISOLATED_MEMBERS_MAX)
    throw new Error(
      `egress: a pod holds at most ${ISOLATED_MEMBERS_MAX} isolated members (asked for #${index + 1})`,
    );
  return withHostOctet(plan.subnet, ISOLATED_FIRST_HOST_OCTET + index);
}

/** The Docker name compose gives the pod's `egress` network (`<project>_egress`): what Traefik joins while isolated members sit on it. */
export const egressNetworkName = (project: string): string =>
  `${project}_${EGRESS_NETWORK}`;

function unique<T>(xs: readonly T[]): T[] {
  return [...new Set(xs)];
}

/** Does the pod run a proxy at all: any member that does not say `enabled: false`. */
export function podWantsEgress(members: readonly EgressManifest[]): boolean {
  return members.some((m) => m.egress?.proxy?.enabled !== false);
}

/**
 * The pod's proxy plan from its members' manifests, or `undefined` when every
 * member opted out with `enabled: false` (the whole feature is then absent
 * from every rendering). A member with no `egress.proxy` counts as ON with
 * `EGRESS_BASELINE_ALLOW` (plus `opts.gatewayHost`, the host's coordination
 * server). The proxy is the POD's — one DNS server, one namespace — so the
 * members' declarations are merged: `allow` is the union, a secret named by
 * two members is one entry (its hosts unioned, `require` only if both require
 * it, every header scanned if either scans them all, `perDeveloper` if
 * either says so), and two members naming different images is refused
 * rather than picked from.
 */
export function podEgress(
  project: string,
  members: readonly EgressManifest[],
  opts: {
    gatewayHost?: string | undefined;
    /** The host spec's `egress.allow`: bundles and domains every pod on the host may reach. */
    hostAllow?: readonly string[] | undefined;
    /** The machine's proxy, when the host has one (pod/egress.ts `containerProxy`). */
    upstream?: ContainerProxy | undefined;
    /**
     * The pod's slot in the host's ledger. `provisionPod` always passes the
     * one the host gave; a plan made without a host (an offline `plan`, a
     * rendering test) shows the first.
     */
    slot?: number | undefined;
  } = {},
): EgressPlan | undefined {
  type Proxy = NonNullable<NonNullable<EgressManifest["egress"]>["proxy"]>;
  const baseline: Proxy = {
    enabled: true,
    allow: [
      ...EGRESS_BASELINE_ALLOW,
      ...(opts.gatewayHost ? [opts.gatewayHost.toLowerCase()] : []),
    ],
    secrets: [],
  };
  const on = members
    .map((m) => m.egress?.proxy ?? baseline)
    .filter((p) => p.enabled);
  if (on.length === 0) return undefined;

  const images = unique(on.flatMap((p) => (p.image ? [p.image] : [])));
  if (images.length > 1)
    throw new Error(
      `egress.proxy.image: the pod's members name ${images.length} different proxy images (${images.join(", ")}) — the pod has one proxy`,
    );
  const subnet = egressSubnetForSlot(opts.slot ?? 0);

  const byName = new Map<string, EgressSecretPlan>();
  for (const p of on)
    for (const s of p.secrets) {
      const prev = byName.get(s.name);
      byName.set(
        s.name,
        prev
          ? {
              ...prev,
              hosts: unique([...prev.hosts, ...s.hosts]),
              headers:
                prev.headers.length === 0 || s.headers.length === 0
                  ? []
                  : unique([...prev.headers, ...s.headers]),
              require: prev.require && s.require,
              perDeveloper: prev.perDeveloper || s.perDeveloper,
            }
          : {
              name: s.name,
              token: egressToken(project, s.name),
              hosts: [...s.hosts],
              headers: [...s.headers],
              require: s.require,
              perDeveloper: s.perDeveloper,
            },
      );
    }
  const secrets = [...byName.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  return {
    image: images[0] ?? EGRESS_IMAGE,
    subnet,
    gateway: withHostOctet(subnet, 1),
    proxyIp: withHostOctet(subnet, EGRESS_PROXY_HOST_OCTET),
    ipRange: subnet.replace(/\.0\/24$/, `.${EGRESS_IP_RANGE_HOST_OCTET}/25`),
    allow: unique([
      ...expandEgressAllow([
        ...on.flatMap((p) => p.allow),
        ...(opts.hostAllow ?? []),
      ]),
      ...secrets.flatMap((s) => s.hosts),
      ...members.flatMap((m) => {
        const h = keySourceHost(m.access?.ssh.keySource);
        return h ? [h] : [];
      }),
    ]).sort(),
    deny: egressDeniedAddresses(opts.upstream),
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
    passthrough: [...EGRESS_DNS_PASSTHROUGH],
    secrets,
  };
}

/**
 * The tokens ONE member holds: only its own `egress.proxy.secrets`, and only
 * when it turned the proxy on itself. A member that did not opt in keeps the
 * real value of a secret another member has the proxy swap.
 */
export function memberEgressTokens(
  project: string,
  manifest: EgressManifest,
): Record<string, string> {
  const p = manifest.egress?.proxy;
  if (!p?.enabled) return {};
  return Object.fromEntries(
    p.secrets.map((s) => [s.name, egressToken(project, s.name)]),
  );
}

/**
 * The env entries that make a member's runtimes trust the proxy's CA. The
 * system store (curl, git, Python's `ssl`) is handled by the entrypoint;
 * these are for the ones that carry their own roots — Node
 * (`NODE_EXTRA_CA_CERTS` adds to its bundle) and Python's `requests`
 * (certifi). JVM trust stores are the manifest's business.
 */
export function egressTrustEnv(): Record<string, string> {
  return {
    NODE_EXTRA_CA_CERTS: EGRESS_MEMBER_CA_PATH,
    REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
    SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
  };
}

/**
 * iron-proxy's `proxy.yaml`. Every real secret is a `file` source under
 * `EGRESS_SECRETS_MOUNT`, so the config itself holds no secret and can be
 * read, logged and diffed. Default-deny: `allowlist` is the boundary, and
 * the `secrets` transform runs after it.
 */
export function renderProxyConfig(plan: EgressPlan): string {
  const connect = new Set(plan.connect ?? []);
  const transforms: unknown[] = [
    { name: "allowlist", config: { domains: plan.allow } },
  ];
  if (plan.secrets.length)
    transforms.push({
      name: "secrets",
      config: {
        secrets: plan.secrets.map((s) => ({
          source: {
            type: "file",
            path: `${EGRESS_SECRETS_MOUNT}/${s.name}`,
            ...(connect.has(s.name)
              ? { failure_ttl: EGRESS_CONNECT_FAILURE_TTL }
              : {}),
          },
          replace: {
            proxy_value: s.token,
            match_headers: s.headers,
            // A connect-capable secret fails CLOSED before it is connected:
            // the placeholder token is never forwarded upstream.
            require: connect.has(s.name) ? true : s.require,
          },
          rules: s.hosts.map((host) => ({ host })),
        })),
      },
    });
  const doc = {
    dns: {
      listen: ":53",
      proxy_ip: plan.proxyIp,
      passthrough: plan.passthrough,
    },
    proxy: {
      http_listen: ":80",
      https_listen: ":443",
      upstream_deny_cidrs: plan.deny,
    },
    tls: { ca_cert: EGRESS_CA_CERT_MOUNT, ca_key: EGRESS_CA_KEY_MOUNT },
    transforms,
    management: {
      listen: `${plan.proxyIp}:${EGRESS_MANAGEMENT_PORT}`,
      api_key_env: EGRESS_MANAGEMENT_KEY_ENV,
    },
    log: { level: "info" },
  };
  // JSON is YAML: `net` adds the addresses a person allowed with jq (images/bin/factory-pod-connections).
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/**
 * The shell that makes the CA on the host, under the provision's flock,
 * once: both halves are created only when either is missing, written beside
 * their final names and renamed (a crash leaves neither a half pair nor a
 * key readable by anyone else). RSA 4096 and the extensions are iron-proxy's
 * own instructions. The key is 0400 root; the certificate is public.
 */
export function generateCaScript(
  paths: PodEgressPaths,
  project: string,
  q: (s: string) => string,
): string {
  return `if [ ! -f ${q(paths.caKey)} ] || [ ! -f ${q(paths.caCert)} ]; then
  command -v openssl >/dev/null 2>&1 || { echo "::error::egress.proxy needs openssl on the host to make the pod's CA" >&2; exit 1; }
  echo "egress: generating the pod's CA"
  rm -f ${q(paths.caKey)} ${q(paths.caCert)} ${q(`${paths.caKey}.tmp`)} ${q(`${paths.caCert}.tmp`)}
  ( umask 077; openssl genrsa -out ${q(`${paths.caKey}.tmp`)} 4096 2>/dev/null ) \\
    && openssl req -x509 -new -nodes -key ${q(`${paths.caKey}.tmp`)} -sha256 -days 3650 \\
      -subj ${q(`/CN=factory egress CA (${project})`)} \\
      -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" \\
      -out ${q(`${paths.caCert}.tmp`)} \\
    || { rm -f ${q(`${paths.caKey}.tmp`)} ${q(`${paths.caCert}.tmp`)}; echo "::error::could not generate the egress CA" >&2; exit 1; }
  chmod 0400 ${q(`${paths.caKey}.tmp`)}; chmod 0644 ${q(`${paths.caCert}.tmp`)}
  mv -f ${q(`${paths.caKey}.tmp`)} ${q(paths.caKey)}
  mv -f ${q(`${paths.caCert}.tmp`)} ${q(paths.caCert)}
fi
`;
}
