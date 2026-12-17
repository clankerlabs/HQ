import * as yaml from "yaml";
import { isMachineImage } from "../schema/safe.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import { RESERVED_ENV } from "../schema/container-config.js";
import {
  POD_DEFAULT_PIDS,
  POD_SIDECAR_PIDS,
  POD_WORKSPACE_DIR,
} from "../schema/fleet.js";
import type { ContainerPlan, PodMemberPlan, PodPlan } from "../plan.js";
import { POD_NET_SERVICE, VOLUME_KEYS } from "../plan.js";
import { DEFAULT_BASE_IMAGE } from "../devcontainer/read.js";
import {
  CONTAINER_ENV_FILE_PATH,
  CONTAINER_MANIFEST_PATH,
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
} from "./env.js";
import type { PodMemberPaths, PodPaths } from "./layout.js";
import {
  EGRESS_CONFIG_MOUNT,
  EGRESS_MEMBER_CA_PATH,
  EGRESS_NETWORK,
  EGRESS_OUT_NETWORK,
  EGRESS_SERVICE,
  egressIsolatedIp,
  egressProxyVolumes,
  type EgressPlan,
  podEgress,
} from "./egress.js";
import { FRONT_LABEL, FRONT_NETWORK, frontNetwork } from "./front-network.js";

/** A registry image is pulled on every provision; one built on this machine is never pulled (`hq host images`). */
function pullPolicy(image: string): "always" | "never" {
  return isMachineImage(image) ? "never" : "always";
}

/**
 * The generated `docker-compose.<project>.yml` — one per container, written
 * to the host by `provision` and consumed by every later verb. The
 * `environment:` block is GENERATED from the reserved set (nothing to keep in
 * sync by hand), and routes are not labels at all — they are the Traefik
 * file-provider document `routes.ts` renders (the host's Docker provider is
 * disabled).
 *
 * THE CONTRACT (`examples.test.ts`): the compose PROJECT is
 * `dev-{user}` when `hostnames.default` is `dev-{user}.{zone}` (else
 * `{user}-{repo}`), the service is `app` (so the container is
 * `{project}-app-1`, the name the routes target), and the five volume keys
 * are `repo-data, postgres-data, tailscale-state, ssh-keys, docker-data` —
 * verbatim, so `docker compose up -d` over a project created by the legacy
 * compose RECONCILES (`Recreating`) instead of creating a second stack beside
 * the developer's data. Volumes are declared but never given a name or a
 * driver option: compose derives `{project}_{key}`, which is the name the
 * legacy file produced.
 *
 * Two inputs the entrypoint reads by PATH are bind-mounted read-only from
 * the host — the resolved manifest and the env file (0600 root on the host,
 * `layout.ts`). The reserved set is the `environment:` block, interpolated
 * from a 0600 `--env-file` so no credential is ever written into this YAML.
 */
const COMPOSE_SERVICE = "app";

/**
 * `services.redis` sidecars (`schema/container-config.ts` `Redis`). Both share the app
 * container's NETWORK NAMESPACE (`network_mode: service:app`), so from the
 * app they are loopback — `localhost:6379` and `localhost:8079` — exactly
 * the shape an adopter's CI runs (`redis:7-alpine` + the
 * serverless-redis-http proxy on the host network) and the only `http://`
 * its Upstash client accepts. Digest-pinned: a sidecar with a floating tag
 * would change under a developer on the next `provision`.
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
const REDIS_COMMAND: readonly string[] = [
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
/** The reserved name the proxy's token travels under (compose env file → `SRH_TOKEN`). */
const REDIS_REST_TOKEN_ENV = "FACTORY_REDIS_REST_TOKEN";

/** Whether the manifest wants the REST proxy at all (a TCP-only export does not). */
export function wantsRedisRest(manifest: ResolvedManifest): boolean {
  const e = manifest.services.redis?.exports;
  return Boolean(e && (e.restUrl || e.restToken));
}

/**
 * `services.s3` sidecars (`schema/container-config.ts` `S3`): an S3 gateway on the app
 * container's network namespace — `localhost:9000` from the app, data on the
 * `s3-data` volume — and a one-shot `s3-init` that creates every bucket in
 * `buckets` at each `up`, idempotently. The root credential pair is the fixed
 * key id + a secret minted per provision; both images read it from their
 * environment (v1: the compose env file; a pod: the member's 0600 `s3.env`).
 *
 * THE STORE IS versitygw. MinIO's images (`quay.io/minio/minio`, `minio/minio`
 * and `minio/mc` on Docker Hub, `ghcr.io/minio/minio`, `public.ecr.aws/minio/minio`)
 * all refuse an anonymous pull, so a `provision` — which runs
 * `compose pull` before every `up` — could not use them, and an image nobody can
 * pull cannot be mirrored either. The store has to be one we can pull, keep
 * pulling, and ship:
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
 * `s3-init`'s image. The gateway ships no S3 client of its own (versitygw is
 * the server and nothing else), so the one-shot is the AWS CLI — the same
 * client an adopter's CI fixture creates the bucket with, from AWS's own
 * public registry (versioned tags, no Docker Hub pull limit).
 */
export const S3_INIT_IMAGE =
  "public.ecr.aws/aws-cli/aws-cli:2.37.1@sha256:b0dd5a4d216a1786863541a201baa7b7b4c5032bec9c6e72c38d01cafd7e8db8";
/** The reserved name the minted secret travels under (compose env file → the sidecars' root secret). */
export const S3_SECRET_ENV = "FACTORY_S3_SECRET_ACCESS_KEY";

/**
 * The root credential pair as the sidecars' environment, under BOTH name
 * sets (env.ts `renderS3EnvFile` says why there are two). `secret` is the
 * VALUE for a caller that has one, or a compose `${…}` reference for the v1
 * path, where the value lives in the 0600 `--env-file` and never in the YAML.
 */
export function s3RootCredentialEnv(secret: string): Record<string, string> {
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
 * that would swallow SIGTERM on `compose down`.
 *
 * The credentials are NOT argv: versitygw reads them from `ROOT_ACCESS_KEY_ID`
 * / `ROOT_SECRET_ACCESS_KEY`, so the secret never reaches `ps` or a `docker
 * inspect`. `--region` is `S3_REGION` — the gateway compares the presigned
 * URL's credential scope for string equality.
 */
export function s3ServerScript(): string {
  return [
    `mkdir -p ${S3_ROOT_DIR}`,
    // `--flag=value`: no argv word begins with `:`, and no `$` at all, so
    // compose has nothing to interpolate out of this string.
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
 * one-shot runs at every `up`.
 *
 * The script is a compose `entrypoint` string, so COMPOSE interpolates it
 * before the shell sees it: a bare `$i` is read from the engine's own
 * environment (empty on a runner — "variable is not set" warnings, `[ "" -lt
 * 60 ]` a shell error, the one-shot dead at once and no bucket ever made).
 * Every shell `$` is written `$$`, which compose turns
 * back into one `$`.
 */
export function s3InitScript(buckets: readonly string[]): string {
  for (const b of buckets)
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(b))
      throw new Error(`services.s3.buckets: \`${b}\` is not a bucket name`);
  const aws = `aws --endpoint-url ${S3_URL} s3api`;
  return [
    "i=0",
    `until ${aws} list-buckets >/dev/null 2>&1; do`,
    `  i=$$((i+1)); [ "$$i" -lt 60 ] || { echo "s3-init: the object store did not answer on :${S3_PORT}" >&2; exit 1; }; sleep 1`,
    "done",
    ...buckets.map(
      (b) =>
        `${aws} head-bucket --bucket ${b} >/dev/null 2>&1 || ${aws} create-bucket --bucket ${b} >/dev/null`,
    ),
    "",
  ].join("\n");
}

/**
 * The two `services.s3` compose services, keyed `<prefix>s3` / `<prefix>s3-init`,
 * joined to `netService`'s namespace; `credentials` is how the root pair
 * reaches them — `${…}` interpolation (v1) or an `env_file` (a pod member).
 *
 * Exported for the CI smoke (`.github/workflows/ci.yml`, "Object store"),
 * which boots THESE services rather than a hand-written copy of them: a
 * substitution like this one is exactly what passes a unit test and fails in
 * a real pod.
 */
export function s3Services(c: {
  prefix: string;
  netService: string;
  volume: string;
  buckets: readonly string[];
  credentials: { environment: Record<string, string> } | { env_file: string[] };
}): Record<string, unknown> {
  const creds = c.credentials;
  const server = `${c.prefix}${S3_SERVICE}`;
  return {
    [server]: {
      image: S3_IMAGE,
      restart: "unless-stopped",
      network_mode: `service:${c.netService}`,
      entrypoint: ["/bin/sh", "-ec", s3ServerScript()],
      ...creds,
      volumes: [`${c.volume}:${S3_DATA_MOUNT}`],
    },
    [`${c.prefix}${S3_INIT_SERVICE}`]: {
      image: S3_INIT_IMAGE,
      network_mode: `service:${c.netService}`,
      depends_on: [server],
      entrypoint: ["/bin/sh", "-ec", s3InitScript(c.buckets)],
      environment: {
        // The CLI signs with this region; the gateway refuses any other.
        AWS_DEFAULT_REGION: S3_REGION,
        // Nothing to ask an instance-metadata service for: the credential is
        // in the environment, and a probe here is a 1s stall per call.
        AWS_EC2_METADATA_DISABLED: "true",
        ...("environment" in creds ? creds.environment : {}),
      },
      ...("env_file" in creds ? { env_file: creds.env_file } : {}),
    },
  };
}

export function containerName(project: string): string {
  return `${project}-${COMPOSE_SERVICE}-1`;
}

export interface ComposeInput {
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  /** Where the engine wrote manifest.json + env for this container (layout.ts). */
  containerDir: string;
  /** `sysbox-runc` when `features.innerDocker` and the host has it (verify.ts probes; never assumed). */
  runtime?: string | undefined;
  /** The reserved names present for this provision (compose interpolates `${NAME}` for each). */
  reservedNames: readonly string[];
}

export function composeDocument(input: ComposeInput): Record<string, unknown> {
  const { manifest, plan } = input;
  const home = `/home/${manifest.repo.user}`;
  for (const n of input.reservedNames)
    if (!(RESERVED_ENV as readonly string[]).includes(n))
      throw new Error(
        `\`${n}\` is not a reserved name; it belongs in the env file`,
      );

  const environment: Record<string, string> = {
    FACTORY_MANIFEST: CONTAINER_MANIFEST_PATH,
    FACTORY_ENV_FILE: CONTAINER_ENV_FILE_PATH,
  };
  for (const name of input.reservedNames) environment[name] = `\${${name}:-}`;

  const mounts: Record<(typeof VOLUME_KEYS)[number], string> = {
    "repo-data": manifest.repo.path,
    "postgres-data": "/var/lib/postgresql",
    "tailscale-state": "/var/lib/tailscale",
    "ssh-keys": `${home}/.ssh`,
    "docker-data": "/var/lib/docker",
  };

  const service: Record<string, unknown> = {
    image: manifest.image.ref ?? manifest.image.base,
    pull_policy: pullPolicy(manifest.image.ref ?? manifest.image.base),
    restart: "unless-stopped",
    ...(input.runtime ? { runtime: input.runtime } : {}),
    environment,
    // tailscaled inside the container: NET_ADMIN + the tun device. No host
    // port mapping for ssh/mosh — the container is its own tailnet device
    // (a 60000-61000/udp mapping was 1001 iptables rules and a hung start).
    // Every other capability is dropped, as in a pod; the one named exception
    // is the inner-Docker runtime, whose daemon is root inside a user
    // namespace of its own and needs the full set there.
    ...(input.runtime
      ? { cap_add: ["NET_ADMIN"] }
      : {
          cap_drop: ["ALL"],
          cap_add: [...SINGLE_CONTAINER_CAPS],
        }),
    // A process cap always (a build cannot fork the host to a halt). No
    // `no-new-privileges`: a single container keeps its developer's sudo.
    pids_limit: POD_DEFAULT_PIDS,
    devices: ["/dev/net/tun:/dev/net/tun"],
    networks: [FRONT_NETWORK],
    volumes: [
      ...VOLUME_KEYS.map((k) => `${k}:${mounts[k]}`),
      `${input.containerDir}/manifest.json:${CONTAINER_MANIFEST_PATH}:ro`,
      `${input.containerDir}/env:${CONTAINER_ENV_FILE_PATH}:ro`,
    ],
  };

  const services: Record<string, unknown> = { [COMPOSE_SERVICE]: service };
  const volumes: Record<string, unknown> = Object.fromEntries(
    VOLUME_KEYS.map((k) => [k, {}]),
  );
  if (manifest.services.redis) {
    services[REDIS_SERVICE] = hardenSidecar(
      {
        image: REDIS_IMAGE,
        restart: "unless-stopped",
        network_mode: `service:${COMPOSE_SERVICE}`,
        command: [...REDIS_COMMAND],
        volumes: [`${REDIS_VOLUME}:/data`],
      },
      SIDECAR_MEMORY.redis,
    );
    volumes[REDIS_VOLUME] = {};
    if (wantsRedisRest(manifest)) {
      if (!input.reservedNames.includes(REDIS_REST_TOKEN_ENV))
        throw new Error(
          `services.redis names a REST export but no ${REDIS_REST_TOKEN_ENV} was minted for this provision`,
        );
      services[REDIS_REST_SERVICE] = hardenSidecar(
        {
          image: REDIS_REST_IMAGE,
          restart: "unless-stopped",
          network_mode: `service:${COMPOSE_SERVICE}`,
          depends_on: [REDIS_SERVICE],
          environment: {
            SRH_MODE: "env",
            SRH_TOKEN: `\${${REDIS_REST_TOKEN_ENV}:-}`,
            SRH_CONNECTION_STRING: REDIS_URL,
            SRH_PORT: String(REDIS_REST_PORT),
          },
        },
        SIDECAR_MEMORY.redisRest,
      );
    }
  }

  if (manifest.services.s3) {
    if (!input.reservedNames.includes(S3_SECRET_ENV))
      throw new Error(
        `services.s3 is on but no ${S3_SECRET_ENV} was minted for this provision`,
      );
    for (const [name, doc] of Object.entries(
      s3Services({
        prefix: "",
        netService: COMPOSE_SERVICE,
        volume: S3_VOLUME,
        buckets: manifest.services.s3.buckets,
        credentials: {
          environment: s3RootCredentialEnv(`\${${S3_SECRET_ENV}:-}`),
        },
      }),
    ))
      services[name] = hardenSidecar(
        doc as Record<string, unknown>,
        s3Memory(name),
      );
    volumes[S3_VOLUME] = {};
  }

  return {
    name: plan.project,
    services,
    networks: {
      [FRONT_NETWORK]: {
        name: frontNetwork(plan.project),
        labels: { [FRONT_LABEL]: "1" },
      },
    },
    volumes,
  };
}

export function renderCompose(input: ComposeInput): string {
  const header = [
    `# docker-compose.${input.plan.project}.yml — GENERATED by the orchestrator container engine for ${input.plan.user}.`,
    "# Source of truth: the repo's .devcontainer/devcontainer.json. Do not hand-edit; re-run `orchestrator container provision`.",
    "",
  ].join("\n");
  return header + yaml.stringify(composeDocument(input), { lineWidth: 0 });
}

// ── the pod ────────────────────────────────────────────────────

/**
 * The image the pod's `net` service runs: THIS engine's factory-base float.
 * `net` is a pause container running the entrypoint's `main_net` — the
 * tailnet device, the shared host keys, the front door, the select loop —
 * so it must be the base image the engine ships with, not a member's
 * `image.base` (informational: what a member image was built FROM, possibly
 * a fork or an older major). A BYOC host that mirrors the base image
 * overrides it per pod through `PodComposeInput.netImage`.
 */
export const POD_NET_IMAGE = DEFAULT_BASE_IMAGE;

/** The pod's shared volumes and where every service mounts them. */
const POD_TAILSCALE_VOLUME = "tailscale-state";
const POD_STATE_VOLUME = "pod-state";
const POD_REQUESTS_VOLUME = "pod-requests";
const POD_WORKSPACE_VOLUME = "workspace-data";
/** Where it is mounted — the shared root, defined once in `schema/fleet.ts`. */
/** `net`'s healthcheck: the shared host keys exist and the front door is applied — what every member waits for. */
const POD_NET_HEALTHCHECK = `test -f ${POD_STATE_DIR}/hostkeys/ssh_host_ed25519_key && test -f ${POD_STATE_DIR}/front-door.applied`;

/** Where the pod's lock file is bind-mounted inside `net` (`factory-pod-select` opens `dirname(POD_HOST_DIR)/.<project>.lock`). */
export function podLockMountPath(project: string): string {
  return `${POD_LOCK_DIR}/.${project}.lock`;
}

interface PodMemberComposeInput {
  member: PodMemberPlan;
  manifest: ResolvedManifest;
  /** `podPaths(spec, project).member(service)` — where this member's files are on the host. */
  paths: PodMemberPaths;
  /** The reserved names in this member's `compose.env` (validated against RESERVED_ENV; the file, not `${…}`, carries them). */
  reservedNames: readonly string[];
  /**
   * `sysbox-runc` for an ISOLATED member whose manifest asks for inner Docker
   * and whose host has the runtime (verify.ts probes it; never assumed). A
   * member of the shared namespace never has one.
   */
  runtime?: string | undefined;
}

export interface PodComposeInput {
  pod: PodPlan;
  /** One per `pod.members`, in the same order; `member.service` keys them. */
  members: PodMemberComposeInput[];
  /** `podPaths(spec, pod.project)` — the pod dir, the dynamic dir, the lock and the record are all mounted from it. */
  paths: PodPaths;
  /** Override for `POD_NET_IMAGE` (a mirrored base image). */
  netImage?: string | undefined;
  /**
   * The egress plan to render, when the caller has already decided it
   * (lifecycle.ts drops the `env.optionalSecrets` entries the store lacks).
   * `undefined` with the key present = no proxy. Absent key = computed from
   * the members' manifests (the tests' and the smoke's path).
   */
  egress?: EgressPlan | undefined;
}

/**
 * The capabilities a pod container keeps once everything else is dropped
 * (`cap_drop: [ALL]`): what a root entrypoint, `sudo -u`, sshd's privilege
 * separation, a database's `chown`/`setuid` and a process manager use, and
 * nothing else. Left out on purpose: `NET_RAW` (raw sockets would let a
 * member sniff or forge traffic in the pod's one network namespace), `MKNOD`,
 * `SETFCAP` and `SETPCAP` (file capabilities are a way back up).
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

/** `no-new-privileges`: no program, setuid or file-capable, raises a process above where it started. */
const NO_NEW_PRIVILEGES = ["no-new-privileges:true"];

/**
 * Every sidecar of a pod (the database, the object store, the egress proxy):
 * no capability but what dropping to its own user takes, nothing gained
 * through a setuid program, and a process cap of its own.
 */
function hardenSidecar(
  service: Record<string, unknown>,
  memory: string,
): Record<string, unknown> {
  return {
    ...service,
    cap_drop: ["ALL"],
    cap_add: [...POD_SIDECAR_CAPS],
    security_opt: [...NO_NEW_PRIVILEGES],
    pids_limit: POD_SIDECAR_PIDS,
    mem_limit: memory,
    memswap_limit: memory,
  };
}

/** What every container of the pod is told of `pod.sudo` and `pod.tailnet` (read by `images/entrypoint.sh`). */
function podSecurityEnv(pod: PodPlan): Record<string, string> {
  return { FACTORY_SUDO: pod.sudo, FACTORY_TAILNET: pod.tailnet };
}

/**
 * The memory ceiling (also the swap ceiling) of what is not a member: `net`
 * holds a tailnet daemon and a few rules, the proxy a table of names, the cache
 * and the object store what a developer's tests put in them. A ceiling that
 * fits no real use is a bug to raise here, not a reason to leave it off.
 */
const SIDECAR_MEMORY = {
  net: "256m",
  egress: "256m",
  redis: "256m",
  redisRest: "128m",
  s3: "512m",
  s3Init: "128m",
} as const;

/**
 * What a pod holds besides its members, in MiB: `net`, the proxy when the pod
 * runs one, and a cache and an object store for each member that asks for them
 * (the sidecar ceilings above, which the host's admission counts).
 */
export function podFixedMemoryMib(
  members: readonly {
    services: { redis?: unknown; s3?: unknown };
  }[],
  withProxy: boolean,
): number {
  const mib = (m: string) => Number.parseInt(m, 10);
  let total =
    mib(SIDECAR_MEMORY.net) + (withProxy ? mib(SIDECAR_MEMORY.egress) : 0);
  for (const m of members) {
    // The REST proxy beside the cache is counted whether or not it is asked for: an upper bound.
    if (m.services.redis)
      total += mib(SIDECAR_MEMORY.redis) + mib(SIDECAR_MEMORY.redisRest);
    if (m.services.s3)
      total += mib(SIDECAR_MEMORY.s3) + mib(SIDECAR_MEMORY.s3Init);
  }
  return total;
}

/** The one-shot that makes the buckets needs less than the store it fills. */
function s3Memory(service: string): string {
  return service.endsWith("s3-init")
    ? SIDECAR_MEMORY.s3Init
    : SIDECAR_MEMORY.s3;
}

/** `pod.limits` as the compose keys of a MEMBER; memory is also the swap ceiling. */
function memberLimits(limits: PodPlan["limits"]): Record<string, unknown> {
  return {
    pids_limit: limits.pids,
    ...(limits.memory
      ? { mem_limit: limits.memory, memswap_limit: limits.memory }
      : {}),
    ...(limits.cpus ? { cpus: limits.cpus } : {}),
  };
}

/**
 * The pod's `docker-compose.<project>.yml`:
 * ONE `net` service that owns the network namespace — the tailnet device on
 * the legacy `tailscale-state` volume, NET_ADMIN + the tun device, the
 * pod's own `front` network (Traefik is its only other endpoint), the front door — and one service per container
 * member joined to it with `network_mode: service:net`, each waiting for
 * `net` to be healthy (host keys minted, front door applied). Members carry
 * NO `networks`, `cap_add`, `devices` or `runtime` (no inner Docker in a
 * pod; validate warns), and no `${…}` interpolation anywhere: the reserved
 * set reaches a member through compose's `env_file` (its 0600
 * `compose.env`), `net` through `net.env` (`FACTORY_USER` only), and a
 * `services.redis` member's REST token through `redis.env`, attached to its
 * `<svc>-redis-rest` sidecar alone (a `services.s3` member's root pair
 * through `s3.env` the same way). The pod compose is never run with
 * `--env-file`.
 *
 * Every file the containers read by path is bind-mounted from the pod's
 * host directory: the record `:ro` as `/opt/factory/pod.json` everywhere
 * (the switch rewrites it IN PLACE, so the read-only mounts follow the
 * inode), each member's manifest and env `:ro`, and — in `net` only, rw —
 * the pod dir, the Traefik dynamic dir and the pod's LOCK FILE, so
 * `factory-pod-select`'s flock inside `net` is the very flock the engine's
 * verbs take on the host. A bind mount of a file needs the file to exist
 * before `compose up` or Docker creates a directory in its place; the
 * engine's lock preamble (`exec 9>lock`) creates it under the flock before
 * any compose command runs.
 *
 * `egress.proxy` (egress.ts), when ANY member turns it on, adds exactly
 * these: an `egress` sidecar on a pod-private `egress` network at a fixed
 * address, `net` joined to that network with the proxy as its DNS server
 * (so every member's), the proxy's CA certificate mounted `:ro` into every
 * member, and the proxy's own files. With no member asking, none of them is
 * rendered: the document is byte-for-byte what it was without the feature.
 *
 * Volumes: the pod's (`tailscale-state`, `pod-state`, `pod-requests`,
 * `workspace-data` — `/workspace`, the shared root every member mounts,
 * always) then every member's four prefixed keys (+ `<svc>-redis-data`,
 * `<svc>-s3-data`) — `pod.volumes`, verbatim, so compose derives
 * `<project>_<key>` and the v1 → pod upgrade can copy `dev-alice_repo-data`
 * into `dev-alice_web-repo-data` by name.
 */
export function podComposeDocument(
  input: PodComposeInput,
): Record<string, unknown> {
  const { pod, paths } = input;
  const byService = new Map(input.members.map((m) => [m.member.service, m]));
  for (const m of pod.members)
    if (!byService.has(m.service))
      throw new Error(
        `podComposeDocument: no compose input for member \`${m.service}\` (${m.slug})`,
      );
  if (byService.size !== pod.members.length)
    throw new Error(
      "podComposeDocument: members do not match the pod plan's members one to one",
    );

  const egress =
    "egress" in input
      ? input.egress
      : podEgress(
          pod.project,
          input.members.map((m) => m.manifest),
        );

  // Members in their OWN network namespace (`repos[].pod.isolated`): each
  // sits on the pod's egress network at a fixed address and has no other
  // network, so the proxy is its only way out.
  const isolatedMembers = pod.members.filter((m) => m.netns === "isolated");
  if (isolatedMembers.length && !egress)
    throw new Error(
      `podComposeDocument: ${isolatedMembers.map((m) => m.slug).join(", ")} ${isolatedMembers.length === 1 ? "is" : "are"} \`pod.isolated\`, which needs the egress proxy (its only exit) — the pod runs none`,
    );
  const isolatedIp = new Map(
    egress
      ? isolatedMembers.map((m, i) => [m.service, egressIsolatedIp(egress, i)])
      : [],
  );

  const services: Record<string, unknown> = {
    [POD_NET_SERVICE]: {
      image: input.netImage ?? POD_NET_IMAGE,
      pull_policy: pullPolicy(input.netImage ?? POD_NET_IMAGE),
      restart: "unless-stopped",
      environment: {
        FACTORY_POD_ROLE: POD_ROLE_NET,
        FACTORY_POD_FILE: POD_RECORD_PATH,
        // What the lockdown chain needs to know (entrypoint.sh).
        ...podSecurityEnv(pod),
      },
      env_file: [paths.netEnv],
      // tailscaled + the iptables front door live here, and only here: the
      // one container that holds NET_ADMIN (and NET_RAW, which iptables opens
      // its netfilter socket with).
      cap_drop: ["ALL"],
      cap_add: ["NET_ADMIN", "NET_RAW", ...POD_BASE_CAPS],
      security_opt: [...NO_NEW_PRIVILEGES],
      pids_limit: POD_SIDECAR_PIDS,
      mem_limit: SIDECAR_MEMORY.net,
      memswap_limit: SIDECAR_MEMORY.net,
      devices: ["/dev/net/tun:/dev/net/tun"],
      // The pod's OWN network, shared with Traefik alone (it is connected to
      // it by the provision and again by every host converge): never the
      // host-wide bridge every pod and the gateway sit on, so one developer's
      // pod cannot reach another's ports, ssh or sign-in-gated apps.
      networks: egress ? [FRONT_NETWORK, EGRESS_NETWORK] : [FRONT_NETWORK],
      ...(egress
        ? {
            // The pod's resolver is the proxy (every member shares this
            // namespace); it must be up before anything resolves a name.
            dns: [egress.proxyIp],
            depends_on: { [EGRESS_SERVICE]: { condition: "service_started" } },
          }
        : {}),
      // An isolated member shares net's egress network, so net must never
      // route for it: no forwarding, whatever a process in net asks of the
      // kernel (the chain in net filters OUTPUT only).
      ...(isolatedMembers.length
        ? { sysctls: { "net.ipv4.ip_forward": "0" } }
        : {}),
      healthcheck: {
        test: ["CMD-SHELL", POD_NET_HEALTHCHECK],
        interval: "5s",
        retries: 36,
      },
      volumes: [
        `${POD_TAILSCALE_VOLUME}:/var/lib/tailscale`,
        // rw here and here only: net is the one writer of the host keys,
        // the front-door marker and the select result.
        `${POD_STATE_VOLUME}:${POD_STATE_DIR}`,
        // Members drop select requests here; net only reads and unlinks.
        `${POD_REQUESTS_VOLUME}:${POD_REQUESTS_DIR}`,
        `${paths.dir}:${POD_HOST_DIR}`,
        `${paths.dynamicDir}:${POD_DYNAMIC_DIR}`,
        `${paths.lock}:${podLockMountPath(pod.project)}`,
        `${paths.record}:${POD_RECORD_PATH}:ro`,
      ],
    },
  };
  const volumes: Record<string, unknown> = Object.fromEntries(
    pod.volumes.map((k) => [k, {}]),
  );

  for (const m of pod.members) {
    const { manifest, paths: mp, reservedNames } = byService.get(m.service)!;
    for (const n of reservedNames)
      if (!(RESERVED_ENV as readonly string[]).includes(n))
        throw new Error(
          `\`${n}\` is not a reserved name; it belongs in the env file`,
        );
    const home = `/home/${manifest.repo.user}`;
    const svc = m.service;
    const ownIp = isolatedIp.get(svc);
    // The namespace this member's sidecars join: net's, or the member's own.
    const netService = ownIp !== undefined ? svc : POD_NET_SERVICE;
    const runtime =
      ownIp !== undefined ? byService.get(svc)!.runtime : undefined;
    services[svc] = {
      image: manifest.image.ref ?? manifest.image.base,
      pull_policy: pullPolicy(manifest.image.ref ?? manifest.image.base),
      restart: "unless-stopped",
      ...(runtime ? { runtime } : {}),
      ...(ownIp !== undefined
        ? {
            // Its OWN namespace on the pod's internal egress network: the
            // proxy answers its DNS and is its only exit.
            networks: { [EGRESS_NETWORK]: { ipv4_address: ownIp } },
            dns: [egress!.proxyIp],
          }
        : { network_mode: `service:${POD_NET_SERVICE}` }),
      // net still comes first: it mints the shared host keys every sshd reads.
      depends_on: {
        [POD_NET_SERVICE]: { condition: "service_healthy" },
        ...(ownIp !== undefined
          ? { [EGRESS_SERVICE]: { condition: "service_started" } }
          : {}),
      },
      environment: {
        FACTORY_MANIFEST: CONTAINER_MANIFEST_PATH,
        FACTORY_ENV_FILE: CONTAINER_ENV_FILE_PATH,
        FACTORY_POD_ROLE: POD_ROLE_REPO,
        FACTORY_POD_FILE: POD_RECORD_PATH,
        FACTORY_SSH_PORT: String(m.sshPort),
        ...podSecurityEnv(pod),
      },
      env_file: [mp.composeEnv],
      // A member never holds NET_ADMIN or NET_RAW: the namespace is `net`'s.
      // The one named exception is the inner-Docker runtime of an isolated
      // member, whose daemon is root inside a user namespace of its own (as a
      // single container's is): its capabilities are that namespace's.
      ...(runtime ? {} : { cap_drop: ["ALL"], cap_add: [...POD_BASE_CAPS] }),
      // With no sudo at all nothing in a member has a reason to gain
      // privileges, so the kernel is told never to let it (a setuid program
      // then runs as its caller). `full` and `narrow` keep sudo working.
      ...(pod.sudo === "none" && !runtime
        ? { security_opt: [...NO_NEW_PRIVILEGES] }
        : {}),
      ...memberLimits(pod.limits),
      volumes: [
        `${svc}-repo-data:${manifest.repo.path}`,
        `${svc}-postgres-data:/var/lib/postgresql`,
        `${svc}-ssh-keys:${home}/.ssh`,
        `${svc}-docker-data:/var/lib/docker`,
        // The shared root, always: the workspace clones, the sibling mount
        // points and the root's tool-server file live on it.
        `${POD_WORKSPACE_VOLUME}:${POD_WORKSPACE_DIR}`,
        // Siblings: every member's checkout, this one's
        // included, mounted read-write at its `path` — the SAME volume a
        // second time for the own repo (Docker allows a named volume at two
        // mount points; git records no absolute path). Never a symlink: the
        // root is shared, so a link planted by one member would land in
        // every other, where the target path does not exist.
        ...(pod.siblings
          ? pod.members
              .filter((o) => o.sibling)
              .map((o) => `${o.service}-repo-data:${o.path}`)
          : []),
        // :ro — the shared host keys (root 0600 in a 0755 dir) and the
        // select result are net's to write; a member never gets a writable
        // path net then creates files in (a member's developer has sudo, so
        // a planted symlink would redirect net's writes). The keys stay
        // READABLE by that sudo: the boundary is the pod's one-developer
        // trust domain, not the modes (docs/byoc.md, limits).
        `${POD_STATE_VOLUME}:${POD_STATE_DIR}:ro`,
        // rw: the developer's select request goes here (1777, net reads).
        `${POD_REQUESTS_VOLUME}:${POD_REQUESTS_DIR}`,
        `${mp.manifest}:${CONTAINER_MANIFEST_PATH}:ro`,
        `${mp.envFile}:${CONTAINER_ENV_FILE_PATH}:ro`,
        `${paths.record}:${POD_RECORD_PATH}:ro`,
        // The proxy's CA (the certificate only): the entrypoint installs it
        // into the trust store before the first clone.
        ...(egress
          ? [`${paths.egress.caCert}:${EGRESS_MEMBER_CA_PATH}:ro`]
          : []),
      ],
    };
    if (manifest.services.redis) {
      services[`${svc}-${REDIS_SERVICE}`] = hardenSidecar(
        {
          image: REDIS_IMAGE,
          restart: "unless-stopped",
          network_mode: `service:${netService}`,
          command: [...REDIS_COMMAND],
          volumes: [`${svc}-${REDIS_VOLUME}:/data`],
        },
        SIDECAR_MEMORY.redis,
      );
      if (wantsRedisRest(manifest)) {
        services[`${svc}-${REDIS_REST_SERVICE}`] = hardenSidecar(
          {
            image: REDIS_REST_IMAGE,
            restart: "unless-stopped",
            network_mode: `service:${netService}`,
            depends_on: [`${svc}-${REDIS_SERVICE}`],
            environment: {
              SRH_MODE: "env",
              SRH_CONNECTION_STRING: REDIS_URL,
              SRH_PORT: String(REDIS_REST_PORT),
            },
            // SRH_TOKEN, and nothing else, from the member's 0600 redis.env.
            env_file: [mp.redisEnv],
          },
          SIDECAR_MEMORY.redisRest,
        );
      }
    }
    if (manifest.services.s3) {
      const s3 = s3Services({
        prefix: `${svc}-`,
        netService,
        volume: `${svc}-${S3_VOLUME}`,
        buckets: manifest.services.s3.buckets,
        // The root pair, and nothing else, from the member's 0600 s3.env.
        credentials: { env_file: [mp.s3Env] },
      });
      for (const [name, svcDoc] of Object.entries(s3))
        services[name] = hardenSidecar(
          svcDoc as Record<string, unknown>,
          s3Memory(name),
        );
    }
  }

  if (egress)
    services[EGRESS_SERVICE] = hardenSidecar(
      {
        image: egress.image,
        restart: "unless-stopped",
        // iron-proxy's one flag; the image's entrypoint is the binary.
        command: ["-config", EGRESS_CONFIG_MOUNT],
        // The management API's key (`api_key_env`) and nothing else: no
        // provider value is ever in the proxy's environment.
        env_file: [paths.egress.managementEnv],
        networks: {
          [EGRESS_NETWORK]: { ipv4_address: egress.proxyIp },
          // With an isolated member the egress network is `internal`, so the
          // proxy takes the one outbound-only network beside it.
          ...(isolatedMembers.length ? { [EGRESS_OUT_NETWORK]: {} } : {}),
        },
        volumes: egressProxyVolumes(paths.egress),
      },
      SIDECAR_MEMORY.egress,
    );

  return {
    name: pod.project,
    services,
    networks: {
      [FRONT_NETWORK]: {
        name: frontNetwork(pod.project),
        labels: { [FRONT_LABEL]: "1" },
      },
      ...(egress
        ? {
            [EGRESS_NETWORK]: {
              ...(isolatedMembers.length
                ? {
                    // No gateway, no masquerade: nothing on it reaches beyond
                    // the /24. Traefik joins it (the label) to answer the
                    // isolated members' routes.
                    internal: true,
                    labels: { [FRONT_LABEL]: "1" },
                  }
                : {}),
              ipam: {
                config: [
                  {
                    subnet: egress.subnet,
                    ip_range: egress.ipRange,
                    gateway: egress.gateway,
                  },
                ],
              },
            },
            ...(isolatedMembers.length ? { [EGRESS_OUT_NETWORK]: {} } : {}),
          }
        : {}),
    },
    volumes,
  };
}

export function renderPodCompose(input: PodComposeInput): string {
  const header = [
    `# docker-compose.${input.pod.project}.yml — GENERATED by the orchestrator container engine for ${input.pod.user}'s pod (${input.pod.members.map((m) => m.service).join(", ")}).`,
    "# Source of truth: the host's fleet file and each repo's dev-container file. Do not hand-edit; re-run `orchestrator container provision` or `fleet-sync`.",
    "",
  ].join("\n");
  return header + yaml.stringify(podComposeDocument(input), { lineWidth: 0 });
}
