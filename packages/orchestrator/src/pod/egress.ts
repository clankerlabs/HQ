/**
 * THE MACHINE'S EGRESS, and the names and addresses a pod's proxy decides on. Runtime-free: what
 * the engine read, as data, for every runtime to render.
 *
 * The machine a host runs on may reach the internet only through a proxy of its own (a company
 * network, a coding agent's sandbox), which may re-sign TLS with a certificate authority of its
 * own. The engine then runs with the standard variables every tool reads: `HTTPS_PROXY` (or
 * `https_proxy`), `NO_PROXY` (or `no_proxy`) and one CA file (`SSL_CERT_FILE`, else
 * `NODE_EXTRA_CA_CERTS`). Where they come from (`machineEgress`):
 *
 *   - the host spec's `egress` names them: `proxyFrom` and `noProxyFrom` are the NAMES of variables
 *     of the engine's environment (the URL may carry a password, so the spec never holds it), and
 *     `caFile` is a path on the host. A name the spec gives whose variable is unset is an error:
 *     the engine never falls back to a direct connection;
 *   - else, on `transport.provider: local` (the engine runs on the host), the engine's own
 *     environment. On any other transport the engine's environment is not the host's, so nothing
 *     is read from it.
 *
 * What each consumer does with it: an image built on the machine (`host/images.ts`) gets the proxy
 * as the standard build arguments and the CA as the build context `egress`, installed in the first
 * layer; a pod's proxy chains to it (`upstream_proxy`, and the CA beside its own roots); a container
 * with no pod proxy gets the variables and the CA, which its entrypoint adds to the system store.
 * A proxy on the machine's loopback is reached from a container through `MACHINE_HOST_NAME`,
 * which the runtime points at the machine (Compose: `extra_hosts` with `host-gateway`), and from
 * a build through the machine's own network. No CA content is ever read by the engine: it is a
 * path, copied on the host.
 */

/** The name a container reaches the machine it runs on by (Docker's and Compose's `host-gateway` alias). */
export const MACHINE_HOST_NAME = "host.docker.internal";

/**
 * A CA file's path: the host schema's own pattern (`schema/host.ts` `egress.caFile`), applied to a
 * path read from the engine's environment too (`SSL_CERT_FILE`), since it reaches shell scripts
 * and a compose file. The value is never echoed in the refusal.
 */
export const CA_FILE_PATTERN = /^\/[A-Za-z0-9._@+/-]+$/;

/** The host spec's `egress` block, as the schema parses it. */
export interface HostEgressSpec {
  proxyFrom?: string | undefined;
  noProxyFrom?: string | undefined;
  caFile?: string | undefined;
  allow?: readonly string[] | undefined;
}

/** The machine's egress: what the engine read. The URL is never printed (it may carry a password). */
export interface MachineEgress {
  proxy?:
    | {
        url: string;
        /** The variable it came from, for messages. */
        from: string;
      }
    | undefined;
  noProxy?: string | undefined;
  /** A path on the host: the CA every build and container trusts beside its own roots. */
  caFile?: string | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;

const PROXY_SCHEMES = ["http:", "https:", "socks5:", "socks5h:"];

function firstSet(env: Env, names: readonly string[]): [string, string] | [] {
  for (const n of names) {
    const v = env[n]?.trim();
    if (v) return [n, v];
  }
  return [];
}

/** The URL's host, without brackets, or undefined when it is not a URL the engine accepts. */
function proxyHost(url: string): string | undefined {
  const m =
    /^([a-z0-9+.-]+:)\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/?#]+)(?::(\d+))?\/?$/i.exec(
      url,
    );
  if (!m || !PROXY_SCHEMES.includes(m[1]!.toLowerCase())) return undefined;
  return m[2]!.replace(/^\[|\]$/g, "").toLowerCase();
}

/**
 * The machine's egress for a host. Throws, naming the variable and never its value, when the spec
 * names a variable that is unset or a proxy that is not a URL.
 */
export function machineEgress(
  spec: {
    id: string;
    transport: { provider: string };
    egress?: HostEgressSpec | undefined;
  },
  env: Env,
): MachineEgress {
  const named = spec.egress ?? {};
  const fromEngine = spec.transport.provider === "local";
  const read = (name: string, what: string): string => {
    const v = env[name]?.trim();
    if (!v)
      throw new Error(
        `host ${spec.id}: \`egress.${what}\` names ${name}, which is not set in the engine's environment; the engine never falls back to a direct connection: set ${name}, or remove \`egress.${what}\``,
      );
    return v;
  };
  const [proxyFrom, proxyUrl] = named.proxyFrom
    ? [named.proxyFrom, read(named.proxyFrom, "proxyFrom")]
    : fromEngine
      ? firstSet(env, ["HTTPS_PROXY", "https_proxy"])
      : [];
  if (proxyUrl !== undefined && !proxyHost(proxyUrl))
    throw new Error(
      `host ${spec.id}: ${proxyFrom} is not a proxy URL the engine takes (\`http://host:port\`, \`https://\`, \`socks5://\` or \`socks5h://\`, no path)`,
    );
  const noProxy = named.noProxyFrom
    ? read(named.noProxyFrom, "noProxyFrom")
    : fromEngine
      ? firstSet(env, ["NO_PROXY", "no_proxy"])[1]
      : undefined;
  const caFile =
    named.caFile ??
    (fromEngine
      ? firstSet(env, ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"])[1]
      : undefined);
  if (caFile !== undefined && !CA_FILE_PATTERN.test(caFile))
    throw new Error(
      `host ${spec.id}: the CA file must be an absolute path on the host of letters, digits and \`. _ - @ + /\` only (no space, quote, \`$\` or backtick); the engine's environment names one that is not`,
    );
  return {
    ...(proxyUrl ? { proxy: { url: proxyUrl, from: proxyFrom! } } : {}),
    ...(noProxy ? { noProxy } : {}),
    ...(caFile ? { caFile } : {}),
  };
}

/** Does this host name the machine's own loopback (which a container cannot reach as it is)? */
function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** The proxy as a container sees it: a loopback address becomes `MACHINE_HOST_NAME`, which the runtime points at the machine. */
export interface ContainerProxy {
  url: string;
  noProxy?: string | undefined;
  /** The container needs `MACHINE_HOST_NAME` (the proxy was on the machine's loopback). */
  viaMachine: boolean;
  /** The proxy's host as the container dials it (a name, or an address literal). */
  host: string;
}

export function containerProxy(e: MachineEgress): ContainerProxy | undefined {
  if (!e.proxy) return undefined;
  const host = proxyHost(e.proxy.url)!;
  const viaMachine = isLoopbackHost(host);
  const url = viaMachine
    ? e.proxy.url.replace(
        /^([a-z0-9+.-]+:\/\/(?:[^@/]*@)?)(\[[^\]]+\]|[^:/?#]+)/i,
        `$1${MACHINE_HOST_NAME}`,
      )
    : e.proxy.url;
  return {
    url,
    ...(e.noProxy ? { noProxy: e.noProxy } : {}),
    viaMachine,
    host: viaMachine ? MACHINE_HOST_NAME : host,
  };
}

/** The variables that carry a proxy, in the order a container's environment lists them. */
export const PROXY_ENV_NAMES = [
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

/** The standard variables for a container or a build: both spellings, since tools read one or the other. */
export function proxyEnv(p: {
  url: string;
  noProxy?: string | undefined;
}): Record<string, string> {
  return {
    HTTPS_PROXY: p.url,
    https_proxy: p.url,
    ...(p.noProxy ? { NO_PROXY: p.noProxy, no_proxy: p.noProxy } : {}),
  };
}

/** What a build on the machine gets: the proxy as it is, over the machine's own network when it is on loopback. */
export function buildEgress(e: MachineEgress): {
  proxy?: { url: string; noProxy?: string | undefined } | undefined;
  caFile?: string | undefined;
  machineNetwork: boolean;
} {
  return {
    ...(e.proxy
      ? {
          proxy: {
            url: e.proxy.url,
            ...(e.noProxy ? { noProxy: e.noProxy } : {}),
          },
        }
      : {}),
    ...(e.caFile ? { caFile: e.caFile } : {}),
    machineNetwork: e.proxy ? isLoopbackHost(proxyHost(e.proxy.url)!) : false,
  };
}

// ── named allowlists ──────────────────────────────────────────────────────────

/**
 * Named allowlists a host (`egress.allow`) or a pod member (`egress.proxy.allow`) lists by name
 * instead of spelling the domains: each is what that service's own clients reach.
 */
export const EGRESS_BUNDLES = {
  github: [
    "github.com",
    "*.github.com",
    "*.githubusercontent.com",
    "ghcr.io",
    "*.pkg.github.com",
  ],
  npm: ["registry.npmjs.org", "*.npmjs.org"],
  pypi: ["pypi.org", "files.pythonhosted.org"],
  docker: ["docker.io", "*.docker.io", "production.cloudflare.docker.com"],
} as const satisfies Record<string, readonly string[]>;

export type EgressBundle = keyof typeof EGRESS_BUNDLES;
export const EGRESS_BUNDLE_NAMES = Object.keys(
  EGRESS_BUNDLES,
) as EgressBundle[];

function isEgressBundle(entry: string): entry is EgressBundle {
  return Object.prototype.hasOwnProperty.call(EGRESS_BUNDLES, entry);
}

/** An allow list with every bundle name replaced by its domains, each domain once, in first-seen order. */
export function expandEgressAllow(entries: readonly string[]): string[] {
  const out = new Set<string>();
  for (const e of entries)
    for (const d of isEgressBundle(e) ? EGRESS_BUNDLES[e] : [e]) out.add(d);
  return [...out];
}

// ── the addresses a pod's proxy never dials ──────────────────────────────────

/** Cloud instance metadata (AWS, GCP, Azure, and the IPv6 forms AWS and others answer on). */
const METADATA = [
  "169.254.169.254/32",
  "fd00:ec2::254/128",
  "fd20:ce::254/128",
];
/** The machine's own loopback, the unspecified address, link-local. */
const LOCAL = [
  "127.0.0.0/8",
  "::1/128",
  "0.0.0.0/8",
  "169.254.0.0/16",
  "fe80::/10",
];
/** Private networks: RFC 1918, the carrier-grade NAT range (tailnets live there) and IPv6 unique-local. */
const PRIVATE = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
];

/** Every address range a pod's proxy refuses to dial when nothing else is in the way. */
export const EGRESS_DENIED_ADDRESSES = [...METADATA, ...LOCAL, ...PRIVATE];

function ipv4ToInt(ip: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return undefined;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return undefined;
  return ((o[0]! << 24) | (o[1]! << 16) | (o[2]! << 8) | o[3]!) >>> 0;
}

const intToIpv4 = (n: number): string =>
  [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");

/** An IPv4 prefix minus one address: the prefixes that cover the rest (at most one per bit). */
function excludeAddress(cidr: string, ip: number): string[] {
  const [base, lenText] = cidr.split("/");
  const len = Number(lenText);
  const start = ipv4ToInt(base!)!;
  const mask = len === 0 ? 0 : (~0 << (32 - len)) >>> 0;
  if ((ip & mask) >>> 0 !== start) return [cidr];
  const out: string[] = [];
  for (let l = len + 1; l <= 32; l++) {
    const bit = 1 << (32 - l);
    const m = (~0 << (32 - l)) >>> 0;
    // The half of this level that does not hold `ip`.
    out.push(`${intToIpv4(((ip & m) ^ bit) >>> 0)}/${l}`);
  }
  return out;
}

/**
 * What a pod's proxy refuses to dial. With no proxy of the machine's in the way, every range of
 * `EGRESS_DENIED_ADDRESSES`, checked at connect time against the resolved address, so a name that
 * resolves there and a literal address are refused alike. Behind the machine's proxy the pod's
 * proxy dials that proxy and nothing else (bar `NO_PROXY`), so its address is carved out: exactly
 * that one address when the URL gives a literal IPv4 one; when it is a name (which the machine's
 * resolver answers at connect time, as `MACHINE_HOST_NAME` is), the private ranges are left to the
 * machine's proxy, and the metadata, loopback and link-local ones stay refused.
 */
export function egressDeniedAddresses(
  upstream?: Pick<ContainerProxy, "host"> | undefined,
): string[] {
  if (!upstream) return [...EGRESS_DENIED_ADDRESSES];
  const ip = ipv4ToInt(upstream.host);
  if (ip === undefined) return [...METADATA, ...LOCAL];
  return EGRESS_DENIED_ADDRESSES.flatMap((c) =>
    c.includes(":") ? [c] : excludeAddress(c, ip),
  );
}
