import { isMachineImage } from "../schema/safe.js";
import { ISOLATED_CACHE_REFUSAL } from "../schema/cache.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import { RESERVED_ENV } from "../schema/container-config.js";
import {
  POD_DEFAULT_PIDS,
  POD_SIDECAR_PIDS,
  POD_WORKSPACE_DIR,
  memoryToMib,
} from "../schema/fleet.js";
import type { ContainerPlan, PodMemberPlan, PodPlan } from "../plan.js";
import { POD_NET_SERVICE, VOLUME_KEYS } from "./names.js";
import { BASE_IMAGE_REF } from "../replica.js";
import {
  CONTAINER_ENV_FILE_PATH,
  CONTAINER_MANIFEST_PATH,
  GIT_TOKEN_PATH,
  POD_DYNAMIC_DIR,
  POD_HOST_DIR,
  POD_LOCK_DIR,
  POD_RECORD_PATH,
  POD_ROLE_NET,
  POD_ROLE_REPO,
  POD_REQUESTS_DIR,
  POD_STATE_DIR,
  REDIS_REST_PORT,
  REDIS_URL,
  S3_ACCESS_KEY_ID,
  S3_AWS_ACCESS_KEY_ENV,
  S3_AWS_SECRET_KEY_ENV,
  S3_DATA_MOUNT,
  S3_PORT,
  S3_REGION,
  S3_ROOT_ACCESS_KEY_ENV,
  S3_ROOT_DIR,
  S3_ROOT_SECRET_KEY_ENV,
  S3_URL,
  SRH_TOKEN_ENV,
} from "../container/env.js";
import type {
  PodEgressPaths,
  PodMemberPaths,
  PodPaths,
} from "../container/layout.js";
import {
  EGRESS_CA_CERT_MOUNT,
  EGRESS_CA_KEY_MOUNT,
  EGRESS_CONFIG_MOUNT,
  EGRESS_MANAGEMENT_KEY_ENV,
  EGRESS_MEMBER_CA_PATH,
  EGRESS_NETWORK,
  EGRESS_OUT_NETWORK,
  EGRESS_SECRETS_MOUNT,
  EGRESS_SERVICE,
  egressIsolatedIp,
  type EgressPlan,
  podEgress,
} from "../container/egress.js";
import { FRONT_NETWORK } from "../container/front-network.js";
import {
  type ContainerProxy,
  MACHINE_HOST_NAME,
  PROXY_ENV_NAMES,
} from "./egress.js";
import type {
  DevFacts,
  EnvValue,
  PodContainer,
  PodEnvFile,
  PodLimits,
  PodModel,
  PodMount,
  PodNetwork,
  PodSharedVolume,
} from "./model.js";
import { portRoutes } from "./routes.js";

/**
 * Builds the portable pod model (`model.ts`) from what the engine planned: a single container
 * from its plan and manifest, a pod from the pod plan and every member's manifest. Every decision
 * about WHAT runs (images, sidecars, privileges, limits, mounts, the egress proxy, routes) is made
 * here, once; a runtime renderer (`runtime/compose/render.ts`) only says it in its own terms.
 */

/** A registry image is pulled on every provision; one built on this machine is never pulled (`hq host images`). */
function pullPolicy(image: string): "always" | "never" {
  return isMachineImage(image) ? "never" : "always";
}

/** A single container's one service: the container is `{project}-app-1` (`containerName`). */
export const SINGLE_CONTAINER_SERVICE = "app";

/**
 * `services.redis` sidecars (`schema/container-config.ts` `Redis`). Both share the dev
 * container's NETWORK NAMESPACE, so from the app they are loopback — `localhost:6379` and
 * `localhost:8079` — exactly the shape an adopter's CI runs (`redis:7-alpine` + the
 * serverless-redis-http proxy on the host network) and the only `http://` its Upstash client
 * accepts. Digest-pinned: a sidecar with a floating tag would change under a developer on the
 * next `provision`.
 */
export const REDIS_SERVICE = "redis";
export const REDIS_REST_SERVICE = "redis-rest";
const REDIS_VOLUME = "redis-data";
export const REDIS_IMAGE =
  "redis:7-alpine@sha256:520775a41a63e77e06c73e35d2fd9cc15921a609516818796b4ecbb813078bc7";
/** hiett/serverless-redis-http — the digest an adopter's CI pins. */
export const REDIS_REST_IMAGE =
  "hiett/serverless-redis-http@sha256:5b0bb9239fce53abf87b2018a7a0deb9ec7bd900c5360738fe5fbeeb426f9150";
/**
 * The Redis server's argv. Persist: an RDB snapshot every minute if anything changed,
 * plus the append-only log, so a `teardown` (volumes kept) loses nothing.
 *
 * `--bind 127.0.0.1 -::1`: the sidecar shares the app's network namespace, and that
 * namespace sits on the bridge network every container of the host shares, so Redis on
 * its default `*` answered any other pod's developer, with no password. The app, the REST
 * proxy and the CI-shaped `redis://localhost:6379` all reach it on loopback; nothing routes
 * the Redis port (a published port is a REST or store port, never this one), so nothing is
 * lost. The REST proxy keeps its own port and is guarded by its token; the object store by
 * its minted secret.
 */
export const REDIS_COMMAND: readonly string[] = [
  "redis-server",
  "--save",
  "60",
  "1",
  "--appendonly",
  "yes",
  "--bind",
  "127.0.0.1",
  "-::1",
];
/** The reserved name the proxy's token travels under (the provision's secret environment → `SRH_TOKEN`). */
const REDIS_REST_TOKEN_ENV = "FACTORY_REDIS_REST_TOKEN";

/** Whether the manifest wants the REST proxy at all (a TCP-only export does not). */
export function wantsRedisRest(manifest: ResolvedManifest): boolean {
  const e = manifest.services.redis?.exports;
  return Boolean(e && (e.restUrl || e.restToken));
}

/**
 * `services.s3` sidecars (`schema/container-config.ts` `S3`): an S3 gateway in the dev
 * container's network namespace — `localhost:9000` from the app, data on the `s3-data`
 * volume — and a one-shot `s3-init` that creates every bucket in `buckets` at each start,
 * idempotently. The root credential pair is the fixed key id + a secret minted per
 * provision; both images read it from their environment (a single container: the
 * provision's secret environment; a pod: the member's 0600 `s3.env`).
 *
 * THE STORE IS versitygw. MinIO's images (`quay.io/minio/minio`, `minio/minio`
 * and `minio/mc` on Docker Hub, `ghcr.io/minio/minio`, `public.ecr.aws/minio/minio`)
 * all refuse an anonymous pull, so a `provision` — which pulls before every start —
 * could not use them, and an image nobody can pull cannot be mirrored either. The store
 * has to be one we can pull, keep pulling, and ship:
 *
 *   - versitygw (versity/versitygw, APACHE-2.0) — chosen. One Go binary, ONE
 *     listener, S3 over a POSIX tree: the `s3-data` volume IS the bucket
 *     store, so nothing else has to be understood to reason about it. Path
 *     style is the default (`--virtual-domain` is what opts INTO host style),
 *     SigV4 presigned GET and PUT are first-class
 *     (`s3api/middlewares/presign-auth.go`), and `ghcr.io/versity/versitygw`
 *     carries immutable `vX.Y.Z` tags going back to v1.0.1 — a digest pin
 *     against it does not rot.
 *   - SeaweedFS (Apache-2.0) — rejected on SHAPE, not licence: `weed server
 *     -s3` binds master, volume, filer and S3 (and a gRPC port for each). The
 *     pod is ONE network namespace shared with the developer's own app, so
 *     that is seven ports to reserve, two of them 8080 and 8888.
 *   - Garage — AGPL-3.0, the licence exposure that makes MinIO wrong here too
 *     (a container per customer developer with an AGPL store embedded in it).
 *   - `adobe/s3mock` — a test double: ephemeral by design, not a developer's
 *     object store. LocalStack — same, and not a store at all.
 *   - Ceph RGW — a cluster in a sidecar.
 *   - `chainguard/minio` — pulls anonymously today, but the free tier serves
 *     `:latest` only and collects older digests: a digest pin against it rots
 *     by design, and the versioned images are the paid tier.
 *
 * Both images are digest-pinned like the Redis pair: a sidecar on a floating
 * tag would change under a developer on the next `provision`.
 */
export const S3_SERVICE = "s3";
const S3_INIT_SERVICE = "s3-init";
const S3_VOLUME = "s3-data";
export const S3_IMAGE =
  "ghcr.io/versity/versitygw:v1.8.0@sha256:30292fc2eeacc67a36993b01f7a7a5e3361a19cced0e80c1d71cfa2a4b0a2499";
/**
 * The same release as `S3_IMAGE`, as the binaries a sandbox with no container
 * runtime downloads (`runtime/in-place`), each pinned by the SHA-256 the
 * release's own checksums file states.
 */
export const S3_BINARY = {
  version: "1.8.0",
  sha256: {
    x86_64:
      "sha256:2ba2c734d10d2c4e651d03182cb4b246656bc735a2f282db7b0b73fba6073467",
    arm64:
      "sha256:b34051d33f5a9c457f790896acb7bd7d7e15ad8d92efb70616b924f37e401910",
  },
} as const;
/**
 * `s3-init`'s image. The gateway ships no S3 client of its own (versitygw is
 * the server and nothing else), so the one-shot is the AWS CLI — the same
 * client an adopter's CI fixture creates the bucket with, from AWS's own
 * public registry (versioned tags, no Docker Hub pull limit).
 */
export const S3_INIT_IMAGE =
  "public.ecr.aws/aws-cli/aws-cli:2.37.1@sha256:b0dd5a4d216a1786863541a201baa7b7b4c5032bec9c6e72c38d01cafd7e8db8";
/** The reserved name the minted secret travels under (the provision's secret environment → the sidecars' root secret). */
export const S3_SECRET_ENV = "FACTORY_S3_SECRET_ACCESS_KEY";

/** The names the root pair travels under, in the order `s3RootCredentialEnv` and env.ts `renderS3EnvFile` write them. */
const S3_ROOT_CREDENTIAL_NAMES = [
  S3_ROOT_ACCESS_KEY_ENV,
  S3_ROOT_SECRET_KEY_ENV,
  S3_AWS_ACCESS_KEY_ENV,
  S3_AWS_SECRET_KEY_ENV,
] as const;

/**
 * The root credential pair as the sidecars' environment, under BOTH name
 * sets (env.ts `renderS3EnvFile` says why there are two). `secret` is the
 * VALUE for a caller that has one, or a reference to the secret by name, the
 * single container's path, where the value never enters the model.
 */
export function s3RootCredentialEnv(
  secret: EnvValue,
): Record<string, EnvValue> {
  return {
    [S3_ROOT_ACCESS_KEY_ENV]: S3_ACCESS_KEY_ID,
    [S3_ROOT_SECRET_KEY_ENV]: secret,
    [S3_AWS_ACCESS_KEY_ENV]: S3_ACCESS_KEY_ID,
    [S3_AWS_SECRET_KEY_ENV]: secret,
  };
}

/**
 * The store's own entrypoint: create the gateway root inside the volume, then
 * become the gateway. `mkdir -p` because the root is a SUBDIRECTORY of the
 * mounted volume (env.ts `S3_ROOT_DIR` says why) and a fresh volume has none;
 * `exec` because the gateway must be pid 1's process, not a child of a shell
 * that would swallow SIGTERM on a stop.
 *
 * The credentials are NOT argv: versitygw reads them from `ROOT_ACCESS_KEY_ID`
 * / `ROOT_SECRET_ACCESS_KEY`, so the secret never reaches `ps` or an
 * inspection of the container. `--region` is `S3_REGION` — the gateway
 * compares the presigned URL's credential scope for string equality.
 */
export function s3ServerScript(): string {
  return [
    `mkdir -p ${S3_ROOT_DIR}`,
    // `--flag=value`: no argv word begins with `:`.
    `exec /usr/local/bin/versitygw --port=:${S3_PORT} --region=${S3_REGION} posix ${S3_ROOT_DIR}`,
    "",
  ].join("\n");
}

/**
 * The `s3-init` one-shot: wait for the store on loopback (as the root user, so
 * this also proves the credential pair the gateway booted with), then create
 * every bucket that is not already there.
 *
 * `head-bucket || create-bucket` rather than a single call: `CreateBucket`
 * over an existing bucket is an ERROR (`BucketAlreadyOwnedByYou`), and the
 * one-shot runs at every start. The script is literal shell: a runtime that
 * interpolates its own strings (Compose) escapes it on the way out.
 */
export function s3InitScript(buckets: readonly string[]): string {
  for (const b of buckets)
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(b))
      throw new Error(`services.s3.buckets: \`${b}\` is not a bucket name`);
  const aws = `aws --endpoint-url ${S3_URL} s3api`;
  return [
    "i=0",
    `until ${aws} list-buckets >/dev/null 2>&1; do`,
    `  i=$((i+1)); [ "$i" -lt 60 ] || { echo "s3-init: the object store did not answer on :${S3_PORT}" >&2; exit 1; }; sleep 1`,
    "done",
    ...buckets.map(
      (b) =>
        `${aws} head-bucket --bucket ${b} >/dev/null 2>&1 || ${aws} create-bucket --bucket ${b} >/dev/null`,
    ),
    "",
  ].join("\n");
}

/**
 * The capabilities a pod container keeps once everything else is dropped:
 * what a root entrypoint, `sudo -u`, sshd's privilege separation, a
 * database's `chown`/`setuid` and a process manager use, and nothing else.
 * Left out on purpose: `NET_RAW` (raw sockets would let a member sniff or
 * forge traffic in the pod's one network namespace), `MKNOD`, `SETFCAP` and
 * `SETPCAP` (file capabilities are a way back up).
 */
const POD_BASE_CAPS = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "FSETID",
  "KILL",
  "SETGID",
  "SETUID",
  "SYS_CHROOT",
  "AUDIT_WRITE",
  "NET_BIND_SERVICE",
] as const;

/**
 * A single container's kept capabilities: the pod member's list plus the two
 * its own tailnet device takes (`tailscaled` configures the tun device and
 * netfilter itself, as a pod's `net` does).
 */
const SINGLE_CONTAINER_CAPS = [
  "NET_ADMIN",
  "NET_RAW",
  ...POD_BASE_CAPS,
] as const;

/** What a sidecar's entrypoint may still need: it drops from root to its own user. */
const POD_SIDECAR_CAPS = [
  "CHOWN",
  "DAC_OVERRIDE",
  "FOWNER",
  "SETGID",
  "SETUID",
] as const;

/** The tun device `tailscaled` needs, in the container that holds the tailnet device. */
const TUN_DEVICE = "/dev/net/tun";

/**
 * The memory ceiling (also the swap ceiling) of what is not a member: `net`
 * holds a tailnet daemon and a few rules, the proxy a table of names, the cache
 * and the object store what a developer's tests put in them. A ceiling that
 * fits no real use is a bug to raise here, not a reason to leave it off.
 */
const SIDECAR_MEMORY_MIB = {
  net: 256,
  egress: 256,
  redis: 256,
  redisRest: 128,
  s3: 512,
  s3Init: 128,
} as const;

/**
 * What a pod holds besides its members, in MiB: `net`, the proxy when the pod
 * runs one, and a cache and an object store for each member that asks for them
 * (the sidecar ceilings above, which the host's admission counts).
 */
export function podFixedMemoryMib(
  members: readonly {
    services: {
      redis?: unknown;
      s3?: unknown;
      compose?: readonly { memoryMib: number }[] | undefined;
    };
  }[],
  withProxy: boolean,
): number {
  const mib = SIDECAR_MEMORY_MIB;
  let total = mib.net + (withProxy ? mib.egress : 0);
  for (const m of members) {
    // The REST proxy beside the cache is counted whether or not it is asked for: an upper bound.
    if (m.services.redis) total += mib.redis + mib.redisRest;
    if (m.services.s3) total += mib.s3 + mib.s3Init;
    for (const s of m.services.compose ?? []) total += s.memoryMib;
  }
  return total;
}

/** A container with every optional list empty: the builders below fill in what each one has. */
function container(
  c: Pick<PodContainer, "name" | "role" | "image" | "network" | "limits"> &
    Partial<PodContainer>,
): PodContainer {
  return {
    env: {},
    envFiles: [],
    dependsOn: [],
    noNewPrivileges: false,
    devices: [],
    sysctls: {},
    mounts: [],
    ...c,
  };
}

/**
 * Every sidecar of a pod (the database, the object store, the egress proxy):
 * no capability but what dropping to its own user takes, nothing gained
 * through a setuid program, and a process cap and a memory ceiling of its own.
 */
function sidecar(
  c: Pick<PodContainer, "name" | "role" | "image" | "network"> &
    Partial<PodContainer>,
  memoryMib: number,
): PodContainer {
  return container({
    ...c,
    capabilities: { drop: ["ALL"], add: [...POD_SIDECAR_CAPS] },
    noNewPrivileges: true,
    limits: { pids: POD_SIDECAR_PIDS, memoryMib },
  });
}

const volumeMount = (
  volume: string,
  target: string,
  readOnly?: boolean,
): PodMount => ({
  source: { volume },
  target,
  ...(readOnly ? { readOnly: true as const } : {}),
});

const hostMount = (
  hostPath: string,
  target: string,
  readOnly?: boolean,
): PodMount => ({
  source: { hostPath },
  target,
  ...(readOnly ? { readOnly: true as const } : {}),
});

/**
 * The git token of a host with no gateway: the 0600 file the engine wrote, read-only at GIT_TOKEN_PATH
 * and marked a secret. The token is never an environment value of the container.
 */
const gitTokenMount = (hostPath: string): PodMount => ({
  ...hostMount(hostPath, GIT_TOKEN_PATH, true),
  secret: true,
});

/**
 * The machine's egress as the model gets it (pod/egress.ts): the proxy as a container dials it,
 * and the host files the provision writes, the 0600 file of the standard variables and the copy
 * of the CA. Absent: the machine reaches the internet itself.
 */
export interface PodMachineEgress {
  proxy?: ContainerProxy | undefined;
  /** The 0600 env file of the proxy's variables; present with `proxy`. */
  envFile?: string | undefined;
  /** The host's copy of the CA; absent = no CA. */
  caFile?: string | undefined;
}

/** Where a container that dials out itself finds the machine's CA (`entrypoint.sh` `install_machine_egress`). */
const MACHINE_CA_PATH = "/opt/factory/machine-ca.crt";
/** The directory the pod's proxy reads the machine's CA from, beside its own roots (`SSL_CERT_DIR`). */
const EGRESS_MACHINE_CA_DIR = "/etc/iron-proxy/machine-ca";
/** The image's own roots, which `SSL_CERT_DIR` would otherwise replace. */
const SYSTEM_CERT_DIR = "/etc/ssl/certs";

/** The rebuilt system bundle (`update-ca-certificates`), which the machine's CA joins at boot. */
const SYSTEM_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/**
 * What a container trusts the machine's CA with, in its OWN environment (so `docker exec`, ssh
 * commands and daemons see it, not only a login shell): Node adds the mounted file to its roots;
 * Python's requests, curl, pip and anything on OpenSSL's default read the rebuilt system bundle.
 * The same names `egressTrustEnv` gives a member behind the pod's proxy.
 */
export function machineCaEnv(): Record<string, string> {
  return {
    FACTORY_MACHINE_CA: MACHINE_CA_PATH,
    NODE_EXTRA_CA_CERTS: MACHINE_CA_PATH,
    SSL_CERT_FILE: SYSTEM_CA_BUNDLE,
    REQUESTS_CA_BUNDLE: SYSTEM_CA_BUNDLE,
    CURL_CA_BUNDLE: SYSTEM_CA_BUNDLE,
    PIP_CERT: SYSTEM_CA_BUNDLE,
  };
}

/** The proxy variables' env file, with the names it holds (both spellings of each). */
function machineProxyEnvFile(m: PodMachineEgress): PodEnvFile[] {
  if (!m.proxy) return [];
  if (!m.envFile)
    throw new Error(
      "pod model: the machine's proxy has no env file to travel in",
    );
  return [
    {
      path: m.envFile,
      names: PROXY_ENV_NAMES.filter(
        (n) => m.proxy!.noProxy !== undefined || !/no_proxy/i.test(n),
      ),
    },
  ];
}

/**
 * What a container that dials out itself (no pod proxy in front of it) gets of the machine's
 * egress: the variables, the CA (its entrypoint adds it to the system store) and the machine's
 * name when the proxy is on the machine's loopback.
 */
function machineEgressFor(m: PodMachineEgress | undefined): {
  envFiles: PodEnvFile[];
  env: Record<string, string>;
  mounts: PodMount[];
  machineName?: string;
} {
  if (!m) return { envFiles: [], env: {}, mounts: [] };
  return {
    envFiles: machineProxyEnvFile(m),
    env: m.caFile ? machineCaEnv() : {},
    mounts: m.caFile ? [hostMount(m.caFile, MACHINE_CA_PATH, true)] : [],
    ...(m.proxy?.viaMachine ? { machineName: MACHINE_HOST_NAME } : {}),
  };
}

/** The Redis sidecar in `owner`'s namespace, persisting to `volume`. */
function cacheContainer(
  name: string,
  owner: string,
  volume: string,
): PodContainer {
  return sidecar(
    {
      name,
      role: "cache",
      image: REDIS_IMAGE,
      network: { mode: "join", owner },
      command: [...REDIS_COMMAND],
      mounts: [volumeMount(volume, "/data")],
    },
    SIDECAR_MEMORY_MIB.redis,
  );
}

/** The volume keys of a repository's own file and of its compose file's services, each once: `svc_<name>`, as no repository's own name ends in one. */
export function composeVolumes(
  manifest: Pick<ResolvedManifest, "services" | "container">,
  prefix = "",
): string[] {
  return [
    ...new Set(
      [
        ...(manifest.container?.volumes ?? []),
        ...(manifest.services.compose ?? []).flatMap((s) => s.volumes),
      ].map((v) => `${prefix}svc_${v.name}`),
    ),
  ];
}

/** What a repository's file gives its own container: a volume it shares with a service of its compose file is one volume. */
function containerExtras(
  manifest: ResolvedManifest,
  prefix = "",
): Pick<PodContainer, "tmpfs" | "shmMib" | "ulimits"> & {
  volumes: PodMount[];
} {
  const { volumes, ...rest } = manifest.container ?? {};
  return {
    ...rest,
    volumes: (volumes ?? []).map((v) =>
      volumeMount(`${prefix}svc_${v.name}`, v.target, v.readOnly),
    ),
  };
}

/** The key of a compose service's container: `db` is `svc-db`, apart from every name of the engine's own. */
export const composeServiceKey = (name: string, prefix = ""): string =>
  `${prefix}svc-${name}`;

/** The containers of a repository's own compose file, in `owner`'s network, where the app finds each on loopback under its name. */
function composeContainers(
  manifest: ResolvedManifest,
  owner: string,
  prefix = "",
): PodContainer[] {
  return (manifest.services.compose ?? []).map((s) =>
    sidecar(
      {
        name: composeServiceKey(s.name, prefix),
        role: "service",
        image: s.image,
        pull: pullPolicy(s.image),
        network: { mode: "join", owner },
        ...(s.oneshot ? { oneshot: true as const } : {}),
        ...(s.entrypoint ? { entrypoint: s.entrypoint } : {}),
        ...(s.command ? { command: s.command } : {}),
        ...(s.user !== undefined ? { user: s.user } : {}),
        ...(s.workdir !== undefined ? { workdir: s.workdir } : {}),
        env: s.env,
        dependsOn: s.dependsOn.map((d) => ({
          name: composeServiceKey(d.name, prefix),
          until: d.until,
        })),
        ...(s.health ? { health: s.health } : {}),
        mounts: s.volumes.map((v) =>
          volumeMount(`${prefix}svc_${v.name}`, v.target, v.readOnly),
        ),
        ...(s.tmpfs ? { tmpfs: s.tmpfs } : {}),
        ...(s.shmMib !== undefined ? { shmMib: s.shmMib } : {}),
      },
      s.memoryMib,
    ),
  );
}

const composeNames = (manifest: ResolvedManifest): string[] =>
  (manifest.services.compose ?? []).map((s) => s.name);

/** The Redis REST proxy beside `cache`; its token is `token` (a single container) or in `tokenFile` (a pod member). */
function cacheRestContainer(c: {
  name: string;
  owner: string;
  cache: string;
  token?: EnvValue | undefined;
  /** The 0600 file that holds the token, and nothing else. */
  tokenFile?: string | undefined;
}): PodContainer {
  return sidecar(
    {
      name: c.name,
      role: "cache-rest",
      image: REDIS_REST_IMAGE,
      network: { mode: "join", owner: c.owner },
      dependsOn: [{ name: c.cache, until: "started" }],
      env: {
        SRH_MODE: "env",
        ...(c.token !== undefined ? { [SRH_TOKEN_ENV]: c.token } : {}),
        SRH_CONNECTION_STRING: REDIS_URL,
        SRH_PORT: String(REDIS_REST_PORT),
      },
      envFiles:
        c.tokenFile !== undefined
          ? [{ path: c.tokenFile, names: [SRH_TOKEN_ENV] }]
          : [],
    },
    SIDECAR_MEMORY_MIB.redisRest,
  );
}

/**
 * The two `services.s3` containers, named `<prefix>s3` / `<prefix>s3-init`, in
 * `owner`'s namespace; `credentials` is how the root pair reaches them — environment
 * values (a single container: references to the provision's secret) or an env file (a pod
 * member's 0600 `s3.env`).
 */
export function s3Containers(c: {
  prefix: string;
  owner: string;
  volume: string;
  buckets: readonly string[];
  credentials: { env: Record<string, EnvValue> } | { envFiles: PodEnvFile[] };
}): PodContainer[] {
  const server = `${c.prefix}${S3_SERVICE}`;
  const creds = c.credentials;
  return [
    sidecar(
      {
        name: server,
        role: "store",
        image: S3_IMAGE,
        network: { mode: "join", owner: c.owner },
        entrypoint: ["/bin/sh", "-ec", s3ServerScript()],
        ...("env" in creds ? { env: creds.env } : { envFiles: creds.envFiles }),
        mounts: [volumeMount(c.volume, S3_DATA_MOUNT)],
      },
      SIDECAR_MEMORY_MIB.s3,
    ),
    sidecar(
      {
        name: `${c.prefix}${S3_INIT_SERVICE}`,
        role: "store-init",
        image: S3_INIT_IMAGE,
        oneshot: true,
        network: { mode: "join", owner: c.owner },
        dependsOn: [{ name: server, until: "started" }],
        entrypoint: ["/bin/sh", "-ec", s3InitScript(c.buckets)],
        env: {
          // The CLI signs with this region; the gateway refuses any other.
          AWS_DEFAULT_REGION: S3_REGION,
          // Nothing to ask an instance-metadata service for: the credential is
          // in the environment, and a probe here is a 1s stall per call.
          AWS_EC2_METADATA_DISABLED: "true",
          ...("env" in creds ? creds.env : {}),
        },
        ...("envFiles" in creds ? { envFiles: creds.envFiles } : {}),
      },
      SIDECAR_MEMORY_MIB.s3Init,
    ),
  ];
}

function assertReserved(names: readonly string[]): void {
  for (const n of names)
    if (!(RESERVED_ENV as readonly string[]).includes(n))
      throw new Error(
        `\`${n}\` is not a reserved name; it belongs in the env file`,
      );
}

function devFacts(
  manifest: ResolvedManifest,
  extra: Pick<DevFacts, "slug" | "sshPort"> & { ports?: number[] } = {},
): DevFacts {
  return {
    ...(extra.slug ? { slug: extra.slug } : {}),
    user: manifest.repo.user,
    workdir: manifest.repo.path,
    ports: extra.ports ?? manifest.ports.map((p) => p.port),
    ...(extra.sshPort !== undefined ? { sshPort: extra.sshPort } : {}),
    hooks: manifest.hooks,
    postgres: Boolean(manifest.services.postgres),
    innerDocker: manifest.features.innerDocker,
  };
}

export interface ContainerModelInput {
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  /** Where the engine wrote manifest.json + env for this container (layout.ts). */
  containerDir: string;
  /** `sysbox-runc` when `features.innerDocker` and the host has it (verify.ts probes; never assumed). */
  runtime?: string | undefined;
  /** The reserved names present for this provision (each reaches the container by reference). */
  reservedNames: readonly string[];
  /** The image in place of the manifest's: one a checkpoint was restored into (container/checkpoint.ts), else the digest the host pinned. */
  image?: string | undefined;
  /** The host file holding the git token of a host with no gateway (`git.tokenEnv`); absent on any other. */
  gitTokenFile?: string | undefined;
  /** The machine's proxy and CA, when it has them. */
  machine?: PodMachineEgress | undefined;
}

/**
 * A single container: the `app` service (its own namespace on its own front network, its
 * tailnet device inside), and the `services.redis` / `services.s3` sidecars in its namespace.
 *
 * THE CONTRACT (`examples.test.ts`): the service is `app` and the five volume keys are
 * `repo-data, postgres-data, tailscale-state, ssh-keys, docker-data`, verbatim, so a runtime
 * that derives names from the project reconciles a project created by the legacy file instead
 * of creating a second one beside the developer's data.
 *
 * Two inputs the entrypoint reads by PATH are mounted read-only from the host: the resolved
 * manifest and the env file (0600 root on the host, `layout.ts`). The reserved set is
 * environment by REFERENCE, so no credential is ever written into the model or a rendering of it.
 */
export function buildContainerModel(input: ContainerModelInput): PodModel {
  const { manifest, plan } = input;
  const home = `/home/${manifest.repo.user}`;
  assertReserved(input.reservedNames);
  if (manifest.cache?.length)
    throw new Error(
      `container model: \`cache\` is a pod feature (its volume is shared by the pods that hold the repository); a single container has none`,
    );

  const sudo = manifest.env.static.FACTORY_SUDO ?? "setup";
  const env: Record<string, EnvValue> = {
    FACTORY_MANIFEST: CONTAINER_MANIFEST_PATH,
    FACTORY_ENV_FILE: CONTAINER_ENV_FILE_PATH,
    FACTORY_SUDO: sudo,
  };
  for (const name of input.reservedNames) env[name] = { secret: name };

  const mounts: Record<(typeof VOLUME_KEYS)[number], string> = {
    "repo-data": manifest.repo.path,
    "postgres-data": "/var/lib/postgresql",
    "tailscale-state": "/var/lib/tailscale",
    "ssh-keys": `${home}/.ssh`,
    "docker-data": "/var/lib/docker",
  };

  const app = SINGLE_CONTAINER_SERVICE;
  const image = input.image ?? manifest.image.ref ?? manifest.image.base;
  const out = machineEgressFor(input.machine);
  const { volumes: ownVolumes, ...extras } = containerExtras(manifest);
  const containers: PodContainer[] = [
    container({
      name: app,
      role: "app",
      image,
      pull: pullPolicy(image),
      ...(input.runtime ? { innerDocker: { runtime: input.runtime } } : {}),
      env: { ...env, ...out.env },
      envFiles: out.envFiles,
      ...(out.machineName ? { machineName: out.machineName } : {}),
      // tailscaled inside the container: NET_ADMIN + the tun device. No host
      // port for ssh/mosh — the container is its own tailnet device (a
      // 60000-61000/udp mapping was 1001 iptables rules and a hung start).
      // Every other capability is dropped, as in a pod; the one named exception
      // is the inner-Docker runtime, whose daemon is root inside a user
      // namespace of its own and needs the full set there.
      capabilities: input.runtime
        ? { drop: [], add: ["NET_ADMIN"] }
        : { drop: ["ALL"], add: [...SINGLE_CONTAINER_CAPS] },
      noNewPrivileges: (sudo === "setup" || sudo === "none") && !input.runtime,
      // A process cap always: a build cannot fork the host to a halt.
      limits: { pids: POD_DEFAULT_PIDS },
      devices: [TUN_DEVICE],
      network: { mode: "own", attach: [{ network: FRONT_NETWORK }] },
      ...(manifest.services.compose
        ? { loopbackNames: composeNames(manifest) }
        : {}),
      mounts: [
        ...VOLUME_KEYS.map((k) => volumeMount(k, mounts[k])),
        hostMount(
          `${input.containerDir}/manifest.json`,
          CONTAINER_MANIFEST_PATH,
          true,
        ),
        hostMount(`${input.containerDir}/env`, CONTAINER_ENV_FILE_PATH, true),
        ...(input.gitTokenFile ? [gitTokenMount(input.gitTokenFile)] : []),
        ...out.mounts,
        ...ownVolumes,
      ],
      ...extras,
      dev: devFacts(manifest),
    }),
  ];
  const volumes: string[] = [...VOLUME_KEYS];

  if (manifest.services.redis) {
    containers.push(cacheContainer(REDIS_SERVICE, app, REDIS_VOLUME));
    volumes.push(REDIS_VOLUME);
    if (wantsRedisRest(manifest)) {
      if (!input.reservedNames.includes(REDIS_REST_TOKEN_ENV))
        throw new Error(
          `services.redis names a REST export but no ${REDIS_REST_TOKEN_ENV} was minted for this provision`,
        );
      containers.push(
        cacheRestContainer({
          name: REDIS_REST_SERVICE,
          owner: app,
          cache: REDIS_SERVICE,
          token: { secret: REDIS_REST_TOKEN_ENV },
        }),
      );
    }
  }

  if (manifest.services.s3) {
    if (!input.reservedNames.includes(S3_SECRET_ENV))
      throw new Error(
        `services.s3 is on but no ${S3_SECRET_ENV} was minted for this provision`,
      );
    containers.push(
      ...s3Containers({
        prefix: "",
        owner: app,
        volume: S3_VOLUME,
        buckets: manifest.services.s3.buckets,
        credentials: {
          env: s3RootCredentialEnv({ secret: S3_SECRET_ENV }),
        },
      }),
    );
    volumes.push(S3_VOLUME);
  }
  containers.push(...composeContainers(manifest, app));
  volumes.push(...composeVolumes(manifest));

  return {
    kind: "container",
    name: plan.project,
    user: plan.user,
    containers,
    networks: [{ key: FRONT_NETWORK, ingress: true, internal: false }],
    volumes,
    routes: portRoutes(manifest, plan).map((r) => ({ container: app, ...r })),
  };
}

// ── the pod ────────────────────────────────────────────────────

/**
 * The image the pod's `net` runs: THIS engine's factory-base float.
 * `net` is a pause container running the entrypoint's `main_net` — the
 * tailnet device, the shared host keys, the front door, the select loop —
 * so it must be the base image the engine ships with, not a member's
 * `image.base` (informational: what a member image was built FROM, possibly
 * a fork or an older major). A BYOC host that mirrors the base image
 * overrides it per pod through `PodModelInput.netImage`.
 */
export const POD_NET_IMAGE = BASE_IMAGE_REF;

/** The pod's shared volumes and where every container mounts them. */
const POD_TAILSCALE_VOLUME = "tailscale-state";
const POD_STATE_VOLUME = "pod-state";
const POD_REQUESTS_VOLUME = "pod-requests";
const POD_WORKSPACE_VOLUME = "workspace-data";
/** `net`'s health: the shared host keys exist and the front door is applied — what every member waits for. */
const POD_NET_HEALTHCHECK = `test -f ${POD_STATE_DIR}/hostkeys/ssh_host_ed25519_key && test -f ${POD_STATE_DIR}/front-door.applied`;

/** Where the pod's lock file is mounted inside `net` (`factory-pod-select` opens `dirname(POD_HOST_DIR)/.<project>.lock`). */
export function podLockMountPath(project: string): string {
  return `${POD_LOCK_DIR}/.${project}.lock`;
}

/**
 * The proxy's mounts, host path → container path. The secrets are ONE
 * directory mount: a value renamed into the directory is seen inside at once,
 * where a single-file mount pins the inode the rename replaced — that is what
 * lets `net` change a connected value without recreating the proxy.
 */
function egressProxyMounts(paths: PodEgressPaths): PodMount[] {
  return [
    hostMount(paths.config, EGRESS_CONFIG_MOUNT, true),
    hostMount(paths.caCert, EGRESS_CA_CERT_MOUNT, true),
    hostMount(paths.caKey, EGRESS_CA_KEY_MOUNT, true),
    hostMount(paths.secretsDir, EGRESS_SECRETS_MOUNT, true),
  ];
}

/** One of a member's package-manager caches (`manifest.cache`), and the host volume that holds it. */
export interface PodMemberCache {
  manager: string;
  /** The cache volume's name on the host (container/cache.ts `cacheVolumeName`). */
  volume: string;
  /** Where it is mounted in the member (`manifest.cache[].path`). */
  path: string;
  /** The labels the volume is made with (container/cache.ts). */
  labels?: Record<string, string> | undefined;
}

interface PodMemberModelInput {
  member: PodMemberPlan;
  manifest: ResolvedManifest;
  /** `podPaths(spec, project).member(service)` — where this member's files are on the host. */
  paths: PodMemberPaths;
  /** The reserved names in this member's `compose.env` (validated against RESERVED_ENV; the file carries them). */
  reservedNames: readonly string[];
  /** One per `manifest.cache` entry, in its order: the volume the engine created for it. */
  caches?: PodMemberCache[] | undefined;
  /**
   * `sysbox-runc` for an ISOLATED member whose manifest asks for inner Docker
   * and whose host has the runtime (verify.ts probes it; never assumed). A
   * member of the shared namespace never has one.
   */
  runtime?: string | undefined;
  /** The image in place of the manifest's: one a checkpoint was restored into (container/checkpoint.ts), else the digest the host pinned. */
  image?: string | undefined;
  /** The host file holding the git token of a host with no gateway (`git.tokenEnv`); absent on any other. */
  gitTokenFile?: string | undefined;
}

export interface PodModelInput {
  pod: PodPlan;
  /** One per `pod.members`, in the same order; `member.service` keys them. */
  members: PodMemberModelInput[];
  /** `podPaths(spec, pod.project)` — the pod dir, the dynamic dir, the lock and the record are all mounted from it. */
  paths: PodPaths;
  /** Override for `POD_NET_IMAGE` (a mirrored base image). */
  netImage?: string | undefined;
  /** Every name `net.env` holds (env.ts `renderNetEnvFile`; `envFileNames` reads them off the file). */
  netEnvNames: readonly string[];
  /**
   * The egress plan, when the caller has already decided it (lifecycle.ts
   * drops the `env.optionalSecrets` entries the store lacks). `undefined`
   * with the key present = no proxy. Absent key = computed from the members'
   * manifests (the tests' and the smoke's path).
   */
  egress?: EgressPlan | undefined;
  /**
   * The machine's proxy and CA, when it has them. With a pod proxy, the proxy chains to them and
   * the members do not see them (the proxy is their only way out); with none, every member gets
   * them through `net`'s namespace and its own entrypoint.
   */
  machine?: PodMachineEgress | undefined;
}

/** What every container of the pod is told of `pod.sudo` and `pod.tailnet` (read by `images/entrypoint.sh`). */
function podSecurityEnv(pod: PodPlan): Record<string, string> {
  return { FACTORY_SUDO: pod.sudo, FACTORY_TAILNET: pod.tailnet };
}

/** `pod.limits` of a MEMBER; memory is also the swap ceiling. */
function memberLimits(limits: PodPlan["limits"]): PodLimits {
  return {
    pids: limits.pids,
    ...(limits.memory ? { memoryMib: memoryToMib(limits.memory) } : {}),
    ...(limits.cpus ? { cpus: limits.cpus } : {}),
  };
}

/**
 * A member's cache mounts and the shared volumes behind them: exactly one volume per
 * `manifest.cache` entry, by manager, or the model refuses (a cache the engine named no volume
 * for would otherwise land on the container's own layer and vanish with it, unnoticed).
 */
function memberCacheMounts(
  service: string,
  manifest: ResolvedManifest,
  caches: readonly PodMemberCache[],
  isolated: boolean,
): { mounts: PodMount[]; shared: PodSharedVolume[] } {
  const wanted = manifest.cache ?? [];
  if (isolated && (wanted.length || caches.length))
    throw new Error(
      `pod model: member \`${service}\`: ${ISOLATED_CACHE_REFUSAL}`,
    );
  const mounts: PodMount[] = [];
  const shared: PodSharedVolume[] = [];
  for (const c of wanted) {
    const given = caches.filter((x) => x.manager === c.manager);
    if (given.length !== 1 || given[0]!.path !== c.path)
      throw new Error(
        `pod model: member \`${service}\` keeps a ${c.manager} cache at ${c.path}, and ${given.length ? "the volume given for it is mounted elsewhere" : "no volume was given for it"}`,
      );
    const key = `${service}-cache-${c.manager}`;
    shared.push({
      key,
      name: given[0]!.volume,
      ...(given[0]!.labels ? { labels: given[0]!.labels } : {}),
    });
    mounts.push(volumeMount(key, c.path));
  }
  if (caches.length !== wanted.length)
    throw new Error(
      `pod model: member \`${service}\` was given ${caches.length} cache volume(s) for ${wanted.length} declared cache(s)`,
    );
  return { mounts, shared };
}

/**
 * A pod: ONE `net` container that owns the network namespace — the tailnet
 * device on the legacy `tailscale-state` volume, NET_ADMIN + the tun device,
 * the pod's own `front` network (Traefik is its only other endpoint), the
 * front door — and one container per member joined to it, each waiting for
 * `net` to be healthy (host keys minted, front door applied). Members carry
 * no network, capability, device or runtime of their own (no inner Docker in
 * the shared namespace; validate warns), and every secret reaches them by
 * reference: the reserved set through the member's 0600 `compose.env`, `net`'s
 * through `net.env` (`FACTORY_USER` only), and a `services.redis` member's
 * REST token through `redis.env`, attached to its `<svc>-redis-rest` sidecar
 * alone (a `services.s3` member's root pair through `s3.env` the same way).
 *
 * Every file the containers read by path is mounted from the pod's host
 * directory: the record read-only as `/opt/factory/pod.json` everywhere
 * (the switch rewrites it IN PLACE, so the read-only mounts follow the
 * inode), each member's manifest and env read-only, and — in `net` only,
 * writable — the pod dir, the Traefik dynamic dir and the pod's LOCK FILE,
 * so `factory-pod-select`'s flock inside `net` is the very flock the engine's
 * verbs take on the host. A mount of a file needs the file to exist before
 * the pod starts, or the runtime creates a directory in its place; the
 * engine's lock preamble (`exec 9>lock`) creates it under the flock first.
 *
 * `egress.proxy` (egress.ts), when ANY member turns it on, adds exactly
 * these: an `egress` sidecar on a pod-private `egress` network at a fixed
 * address, `net` joined to that network with the proxy as its DNS server
 * (so every member's), the proxy's CA certificate mounted read-only into
 * every member, and the proxy's own files. With no member asking, none of
 * them is in the model.
 *
 * Volumes: the pod's (`tailscale-state`, `pod-state`, `pod-requests`,
 * `workspace-data` — `/workspace`, the shared root every member mounts,
 * always) then every member's four prefixed keys (+ `<svc>-redis-data`,
 * `<svc>-s3-data`) — `pod.volumes`, verbatim, so a runtime that derives
 * `<project>_<key>` lets the v1 → pod upgrade copy `dev-alice_repo-data` into
 * `dev-alice_web-repo-data` by name.
 */
export function buildPodModel(input: PodModelInput): PodModel {
  const { pod, paths } = input;
  const byService = new Map(input.members.map((m) => [m.member.service, m]));
  for (const m of pod.members)
    if (!byService.has(m.service))
      throw new Error(
        `pod model: no input for member \`${m.service}\` (${m.slug})`,
      );
  if (byService.size !== pod.members.length)
    throw new Error(
      "pod model: members do not match the pod plan's members one to one",
    );

  const egress =
    "egress" in input
      ? input.egress
      : podEgress(
          pod.project,
          input.members.map((m) => m.manifest),
          { upstream: input.machine?.proxy },
        );

  // Members in their OWN network namespace (`repos[].pod.isolated`): each
  // sits on the pod's egress network at a fixed address and has no other
  // network, so the proxy is its only way out.
  const isolatedMembers = pod.members.filter((m) => m.netns === "isolated");
  if (isolatedMembers.length && !egress)
    throw new Error(
      `pod model: ${isolatedMembers.map((m) => m.slug).join(", ")} ${isolatedMembers.length === 1 ? "is" : "are"} \`pod.isolated\`, which needs the egress proxy (its only exit) — the pod runs none`,
    );
  const isolatedIp = new Map(
    egress
      ? isolatedMembers.map((m, i) => [m.service, egressIsolatedIp(egress, i)])
      : [],
  );

  // Behind the machine's proxy: the pod's proxy chains to it, or, with none, every member dials
  // through it itself.
  const direct = egress ? undefined : machineEgressFor(input.machine);
  const netImage = input.netImage ?? POD_NET_IMAGE;
  const sharedNames = [
    ...new Set(
      input.members
        .filter((m) => m.member.netns !== "isolated")
        .flatMap((m) => composeNames(m.manifest)),
    ),
  ];
  const containers: PodContainer[] = [
    container({
      name: POD_NET_SERVICE,
      role: "net",
      image: netImage,
      pull: pullPolicy(netImage),
      env: {
        FACTORY_POD_ROLE: POD_ROLE_NET,
        FACTORY_POD_FILE: POD_RECORD_PATH,
        // What the lockdown chain needs to know (entrypoint.sh).
        ...podSecurityEnv(pod),
      },
      envFiles: [{ path: paths.netEnv, names: [...input.netEnvNames] }],
      // The members share this namespace, and so its resolver.
      ...(direct?.machineName ? { machineName: direct.machineName } : {}),
      // The compose services of every member that shares it, each by its name.
      ...(sharedNames.length ? { loopbackNames: sharedNames } : {}),
      // tailscaled + the iptables front door live here, and only here: the
      // one container that holds NET_ADMIN (and NET_RAW, which iptables opens
      // its netfilter socket with).
      capabilities: {
        drop: ["ALL"],
        add: ["NET_ADMIN", "NET_RAW", ...POD_BASE_CAPS],
      },
      noNewPrivileges: true,
      limits: { pids: POD_SIDECAR_PIDS, memoryMib: SIDECAR_MEMORY_MIB.net },
      devices: [TUN_DEVICE],
      // The pod's OWN network, shared with Traefik alone (it is connected to
      // it by the provision and again by every host converge): never the
      // host-wide bridge every pod and the gateway sit on, so one developer's
      // pod cannot reach another's ports, ssh or sign-in-gated apps.
      network: {
        mode: "own",
        attach: egress
          ? [{ network: FRONT_NETWORK }, { network: EGRESS_NETWORK }]
          : [{ network: FRONT_NETWORK }],
        // The pod's resolver is the proxy (every member shares this
        // namespace); it must be up before anything resolves a name.
        ...(egress ? { dns: [egress.proxyIp] } : {}),
      },
      dependsOn: egress ? [{ name: EGRESS_SERVICE, until: "started" }] : [],
      // An isolated member shares net's egress network, so net must never
      // route for it: no forwarding, whatever a process in net asks of the
      // kernel (the chain in net filters OUTPUT only).
      sysctls: isolatedMembers.length ? { "net.ipv4.ip_forward": "0" } : {},
      health: { command: POD_NET_HEALTHCHECK, intervalSeconds: 5, retries: 36 },
      mounts: [
        volumeMount(POD_TAILSCALE_VOLUME, "/var/lib/tailscale"),
        // writable here and here only: net is the one writer of the host keys,
        // the front-door marker and the select result.
        volumeMount(POD_STATE_VOLUME, POD_STATE_DIR),
        // Members drop select requests here; net only reads and unlinks.
        volumeMount(POD_REQUESTS_VOLUME, POD_REQUESTS_DIR),
        hostMount(paths.dir, POD_HOST_DIR),
        hostMount(paths.dynamicDir, POD_DYNAMIC_DIR),
        hostMount(paths.lock, podLockMountPath(pod.project)),
        hostMount(paths.record, POD_RECORD_PATH, true),
      ],
    }),
  ];

  const shared: PodSharedVolume[] = [];
  for (const m of pod.members) {
    const {
      manifest,
      paths: mp,
      reservedNames,
      image: restored,
      gitTokenFile,
      caches = [],
    } = byService.get(m.service)!;
    const cacheMounts = memberCacheMounts(
      m.service,
      manifest,
      caches,
      m.netns === "isolated",
    );
    shared.push(...cacheMounts.shared);
    assertReserved(reservedNames);
    const home = `/home/${manifest.repo.user}`;
    const svc = m.service;
    const ownIp = isolatedIp.get(svc);
    // The namespace this member's sidecars join: net's, or the member's own.
    const owner = ownIp !== undefined ? svc : POD_NET_SERVICE;
    const runtime =
      ownIp !== undefined ? byService.get(svc)!.runtime : undefined;
    const image = restored ?? manifest.image.ref ?? manifest.image.base;
    const { volumes: ownVolumes, ...extras } = containerExtras(
      manifest,
      `${svc}-`,
    );
    containers.push(
      container({
        name: svc,
        role: "member",
        image,
        pull: pullPolicy(image),
        ...(runtime ? { innerDocker: { runtime } } : {}),
        network:
          ownIp !== undefined
            ? {
                // Its OWN namespace on the pod's internal egress network: the
                // proxy answers its DNS and is its only exit.
                mode: "own",
                attach: [{ network: EGRESS_NETWORK, address: ownIp }],
                dns: [egress!.proxyIp],
              }
            : { mode: "join", owner: POD_NET_SERVICE },
        ...(ownIp !== undefined && manifest.services.compose
          ? { loopbackNames: composeNames(manifest) }
          : {}),
        // net still comes first: it mints the shared host keys every sshd reads.
        dependsOn: [
          { name: POD_NET_SERVICE, until: "healthy" },
          ...(ownIp !== undefined
            ? [{ name: EGRESS_SERVICE, until: "started" as const }]
            : []),
        ],
        env: {
          FACTORY_MANIFEST: CONTAINER_MANIFEST_PATH,
          FACTORY_ENV_FILE: CONTAINER_ENV_FILE_PATH,
          FACTORY_POD_ROLE: POD_ROLE_REPO,
          FACTORY_POD_FILE: POD_RECORD_PATH,
          FACTORY_SSH_PORT: String(m.sshPort),
          ...podSecurityEnv(pod),
          ...(direct?.env ?? {}),
        },
        envFiles: [
          { path: mp.composeEnv, names: [...reservedNames] },
          ...(direct?.envFiles ?? []),
        ],
        // A member never holds NET_ADMIN or NET_RAW: the namespace is `net`'s.
        // The one named exception is the inner-Docker runtime of an isolated
        // member, whose daemon is root inside a user namespace of its own (as a
        // single container's is): its capabilities are that namespace's.
        ...(runtime
          ? {}
          : { capabilities: { drop: ["ALL"], add: [...POD_BASE_CAPS] } }),
        // With no sudo in a terminal nothing in a member has a reason to gain
        // privileges, so the kernel is told never to let it (a setuid program
        // then runs as its caller). `full` and `narrow` keep sudo working; under
        // `setup` the entrypoint hands the setup commands what they need.
        noNewPrivileges:
          (pod.sudo === "none" || pod.sudo === "setup") && !runtime,
        limits: memberLimits(pod.limits),
        mounts: [
          volumeMount(`${svc}-repo-data`, manifest.repo.path),
          volumeMount(`${svc}-postgres-data`, "/var/lib/postgresql"),
          volumeMount(`${svc}-ssh-keys`, `${home}/.ssh`),
          volumeMount(`${svc}-docker-data`, "/var/lib/docker"),
          // The shared root, always: the workspace clones, the sibling mount
          // points and the root's tool-server file live on it.
          volumeMount(POD_WORKSPACE_VOLUME, POD_WORKSPACE_DIR),
          // Siblings: every member's checkout, this one's included, mounted
          // writable at its `path` — the SAME volume a second time for the own
          // repo (a named volume may sit at two mount points; git records no
          // absolute path). Never a symlink: the root is shared, so a link
          // planted by one member would land in every other, where the target
          // path does not exist.
          ...(pod.siblings
            ? pod.members
                .filter((o) => o.sibling)
                .map((o) => volumeMount(`${o.service}-repo-data`, o.path))
            : []),
          // read-only — the shared host keys (root 0600 in a 0755 dir) and the
          // select result are net's to write; a member never gets a writable
          // path net then creates files in (a member's developer has sudo, so
          // a planted symlink would redirect net's writes). The keys stay
          // READABLE by that sudo: the boundary is the pod's one-developer
          // trust domain, not the modes (docs/byoc.md, limits).
          volumeMount(POD_STATE_VOLUME, POD_STATE_DIR, true),
          // writable: the developer's select request goes here (1777, net reads).
          volumeMount(POD_REQUESTS_VOLUME, POD_REQUESTS_DIR),
          hostMount(mp.manifest, CONTAINER_MANIFEST_PATH, true),
          hostMount(mp.envFile, CONTAINER_ENV_FILE_PATH, true),
          hostMount(paths.record, POD_RECORD_PATH, true),
          // The proxy's CA (the certificate only): the entrypoint installs it
          // into the trust store before the first clone.
          ...(egress
            ? [hostMount(paths.egress.caCert, EGRESS_MEMBER_CA_PATH, true)]
            : []),
          ...(gitTokenFile ? [gitTokenMount(gitTokenFile)] : []),
          ...(direct?.mounts ?? []),
          // The package-manager caches: host volumes shared with every pod that
          // holds this repository at the same lockfile, outside the clone.
          ...cacheMounts.mounts,
          ...ownVolumes,
        ],
        ...extras,
        dev: devFacts(manifest, {
          slug: m.slug,
          ports: m.ports,
          sshPort: m.sshPort,
        }),
      }),
    );
    if (manifest.services.redis) {
      const cache = `${svc}-${REDIS_SERVICE}`;
      containers.push(cacheContainer(cache, owner, `${svc}-${REDIS_VOLUME}`));
      if (wantsRedisRest(manifest))
        containers.push(
          cacheRestContainer({
            name: `${svc}-${REDIS_REST_SERVICE}`,
            owner,
            cache,
            // SRH_TOKEN, and nothing else, from the member's 0600 redis.env.
            tokenFile: mp.redisEnv,
          }),
        );
    }
    if (manifest.services.s3)
      containers.push(
        ...s3Containers({
          prefix: `${svc}-`,
          owner,
          volume: `${svc}-${S3_VOLUME}`,
          buckets: manifest.services.s3.buckets,
          // The root pair, and nothing else, from the member's 0600 s3.env.
          credentials: {
            envFiles: [
              {
                path: mp.s3Env,
                names: [...S3_ROOT_CREDENTIAL_NAMES],
              },
            ],
          },
        }),
      );
    containers.push(...composeContainers(manifest, owner, `${svc}-`));
  }

  if (egress)
    containers.push(
      sidecar(
        {
          name: EGRESS_SERVICE,
          role: "egress",
          image: egress.image,
          // iron-proxy's one flag; the image's entrypoint is the binary.
          command: ["-config", EGRESS_CONFIG_MOUNT],
          // The management API's key (`api_key_env`) and nothing else: no
          // provider value is ever in the proxy's environment.
          envFiles: [
            {
              path: paths.egress.managementEnv,
              names: [EGRESS_MANAGEMENT_KEY_ENV],
            },
            // The machine's proxy, which this one chains to: iron-proxy dials
            // through the standard variables (Go's ProxyFromEnvironment;
            // test/container/egress-deny.net.test.ts sees the CONNECT arrive).
            ...(input.machine ? machineProxyEnvFile(input.machine) : []),
          ],
          // The machine's CA beside the image's own roots (Go reads every
          // file of every directory `SSL_CERT_DIR` names).
          ...(input.machine?.caFile
            ? {
                env: {
                  SSL_CERT_DIR: `${SYSTEM_CERT_DIR}:${EGRESS_MACHINE_CA_DIR}`,
                },
              }
            : {}),
          ...(input.machine?.proxy?.viaMachine
            ? { machineName: MACHINE_HOST_NAME }
            : {}),
          network: {
            mode: "own",
            attach: [
              { network: EGRESS_NETWORK, address: egress.proxyIp },
              // With an isolated member the egress network is `internal`, so the
              // proxy takes the one outbound-only network beside it.
              ...(isolatedMembers.length
                ? [{ network: EGRESS_OUT_NETWORK }]
                : []),
            ],
          },
          mounts: [
            ...egressProxyMounts(paths.egress),
            ...(input.machine?.caFile
              ? [
                  hostMount(
                    input.machine.caFile,
                    `${EGRESS_MACHINE_CA_DIR}/ca.crt`,
                    true,
                  ),
                ]
              : []),
          ],
        },
        SIDECAR_MEMORY_MIB.egress,
      ),
    );

  const networks: PodNetwork[] = [
    { key: FRONT_NETWORK, ingress: true, internal: false },
  ];
  if (egress) {
    networks.push({
      key: EGRESS_NETWORK,
      // With an isolated member: no gateway, no masquerade — nothing on it
      // reaches beyond the /24 — and Traefik joins it to answer the isolated
      // members' routes.
      ingress: isolatedMembers.length > 0,
      internal: isolatedMembers.length > 0,
      addressing: {
        subnet: egress.subnet,
        ipRange: egress.ipRange,
        gateway: egress.gateway,
      },
    });
    if (isolatedMembers.length)
      networks.push({
        key: EGRESS_OUT_NETWORK,
        ingress: false,
        internal: false,
      });
  }

  return {
    kind: "pod",
    name: pod.project,
    user: pod.user,
    containers,
    networks,
    volumes: [...pod.volumes],
    ...(shared.length ? { shared } : {}),
    routes: pod.members.flatMap((m) =>
      portRoutes(byService.get(m.service)!.manifest, m.plan).map((r) => ({
        container: m.service,
        ...r,
      })),
    ),
    ...(egress ? { egress } : {}),
  };
}
