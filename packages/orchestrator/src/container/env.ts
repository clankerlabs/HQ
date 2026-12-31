import { cacheEnv } from "../schema/cache.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { RESERVED_ENV, S3_PORT } from "../schema/container-config.ts";
import type { BrokerEnv } from "./broker.ts";
import { ENV_NAME_PATTERN } from "../schema/refs.ts";
import { CREDENTIAL_NAME } from "../schema/allow.ts";
import type { ContainerPlan } from "../plan/plan.ts";
import type { ActorIdentity } from "./identity.ts";
import { EGRESS_MANAGEMENT_KEY_ENV, egressTrustEnv } from "./egress.ts";

/**
 * The container's environment, resolved ON THE RUNNER from the manifest's
 * five sets — `static ∪ templated ∪ secrets ∪ computed ∪ resources` — plus
 * the RESERVED set the engine sets itself. Two outputs, two destinations:
 *
 *   - the ENV FILE (`renderEnvFile`): the five manifest sets. Written 0600
 *     root on the host, bind-mounted read-only into the container as
 *     `FACTORY_ENV_FILE`, copied VERBATIM by the entrypoint into
 *     `repo.path/env.file`. This is what every hook and
 *     every Procfile window sources.
 *   - the RESERVED set (`reservedEnv`): identity and the two per-provision
 *     credentials (`TAILSCALE_AUTH_KEY`, `FACTORY_BROKER_SECRET`, and the broker's
 *     optional Access service token). These are the compose
 *     `environment:` block, interpolated from a second 0600 file via
 *     `--env-file`, because the entrypoint reads them from ITS OWN process
 *     environment before the repo exists (the clone needs the token; the
 *     tailnet join needs the key). They never enter the env file — a hook
 *     sees a reserved value only through `hooks.env`.
 *
 * One list is rendered once, so a key is never listed by hand in a second place and silently
 * dropped, and the schema has already refused a name in two sets.
 */
/** `services.redis` loopback endpoints (the sidecars share the app's network namespace; pod/build.ts). */
export const REDIS_URL = "redis://localhost:6379";
export const REDIS_REST_PORT = 8079;
const REDIS_REST_URL = `http://localhost:${REDIS_REST_PORT}`;
/** `services.s3` loopback endpoint (the store sidecar shares the app's network namespace; pod/build.ts). */
export { S3_PORT };
export const S3_URL = `http://localhost:${S3_PORT}`;
/** The fixed access key id: the secret is what is minted (loopback, one developer). */
export const S3_ACCESS_KEY_ID = "factory";
/**
 * The SigV4 credential-scope region every client must sign with, and the one
 * the gateway is started with (`--region`). `auto` is what an adopter's
 * presigner and its `S3Bucket` client default to (`shared/s3-bucket.ts`:
 * "Region `auto`: what R2 expects"), and the gateway compares the scope's
 * region STRING for equality — a mismatch is `AuthorizationQueryParametersError`
 * on every presigned URL, so the two values are one decision, written here.
 */
export const S3_REGION = "auto";
/**
 * Where the `s3-data` volume is mounted in the store, and the gateway's root
 * INSIDE it. Every top-level directory of the root is a bucket, so the root is
 * a SUBDIRECTORY of the volume and not the volume itself: a volume that already
 * carries a previous store's on-disk layout (the MinIO `.minio.sys` tree an older
 * pod left behind) would otherwise surface as a set
 * of bogus buckets. The old tree is left alone — `purge` is what removes a
 * volume — and the gateway starts on a clean root beside it.
 */
export const S3_DATA_MOUNT = "/data";
export const S3_ROOT_DIR = `${S3_DATA_MOUNT}/buckets`;
/** The name the Redis REST proxy reads its token under (`redis.env`, or a single container's reference). */
export const SRH_TOKEN_ENV = "SRH_TOKEN";
/** The gateway's root-credential env names (versitygw `--access`/`--secret`). */
export const S3_ROOT_ACCESS_KEY_ENV = "ROOT_ACCESS_KEY_ID";
export const S3_ROOT_SECRET_KEY_ENV = "ROOT_SECRET_ACCESS_KEY";
/** The same pair under the names `s3-init`'s AWS CLI reads. */
export const S3_AWS_ACCESS_KEY_ENV = "AWS_ACCESS_KEY_ID";
export const S3_AWS_SECRET_KEY_ENV = "AWS_SECRET_ACCESS_KEY";

type EnvSource =
  | "static"
  | "templated"
  | "secrets"
  | "minted"
  | "computed"
  | "resources"
  | "services"
  | "cache"
  | "reserved";

export interface EnvEntry {
  name: string;
  value: string;
  source: EnvSource;
}

/** Where the engine puts the two mounted inputs inside the container (the entrypoint reads the paths from its env). */
export const CONTAINER_MANIFEST_PATH = "/opt/factory/manifest.json";
export const CONTAINER_ENV_FILE_PATH = "/opt/factory/env";
/**
 * Where a pod's git token appears inside every dev container of a host with no gateway (host spec
 * `git.tokenEnv`): a file, mounted read-only from the 0600 one the engine writes on the host, never an
 * environment value. `images/entrypoint.sh` hands it to the developer's git credential helper.
 */
export const GIT_TOKEN_PATH = "/run/secrets/git-token";

/**
 * The pod's in-container paths — what `images/entrypoint.sh`,
 * `factory-pod-select` and `factory-pod-front` read, so the compose renderer
 * mounts exactly these:
 *   the v2 record (`FACTORY_POD_FILE`, `:ro` in `net` and every member),
 *   the state volume (host keys under `hostkeys/`, the select result; net
 *   writes, members read `:ro`), the requests volume (a member's select
 *   request; members write, net reads),
 *   the pod's host directory and the Traefik dynamic directory (rw in `net`
 *   only — the in-host switch), and the directory the lock file is bind-
 *   mounted into (`factory-pod-select` takes `dirname(POD_HOST_DIR)/.<project>.lock`).
 */
export const POD_RECORD_PATH = "/opt/factory/pod.json";
export const POD_STATE_DIR = "/opt/factory/pod/state";
export const POD_REQUESTS_DIR = "/opt/factory/pod/requests";
export const POD_HOST_DIR = "/opt/factory/pod/host";
export const POD_DYNAMIC_DIR = "/opt/factory/pod/dynamic";
export const POD_LOCK_DIR = "/opt/factory/pod";
/** The two role values `FACTORY_POD_ROLE` takes. */
export const POD_ROLE_NET = "net";
export const POD_ROLE_REPO = "repo";

export interface ReservedInput {
  identity: ActorIdentity;
  plan: ContainerPlan;
  /** Minted on the runner for this provision; absent on a host without Tailscale. */
  tailscaleAuthKey?: string | undefined;
  /** The gateway's git token broker for this container; absent when there is none. */
  broker?: BrokerEnv | undefined;
  /** `services.redis` REST proxy token, minted per provision (compose interpolates it for the sidecar). */
  redisRestToken?: string | undefined;
  /** `services.s3` root secret, minted per provision (compose interpolates it for the sidecar). */
  s3SecretAccessKey?: string | undefined;
  /**
   * Present when the container is a POD MEMBER: the set gains
   * `FACTORY_POD_ROLE=repo`, `FACTORY_POD_FILE` and `FACTORY_SSH_PORT`, and
   * LOSES the two per-pod values a member never holds — `TAILSCALE_AUTH_KEY`
   * (the device is `net`'s; no auth key enters any pod file, so an
   * unchanged member is never recreated by a re-minted key) and
   * `FACTORY_REDIS_REST_TOKEN` (the token travels in the member's
   * `redis.env`, attached to the REST sidecar only — never through the
   * member image's environment); `FACTORY_S3_SECRET_ACCESS_KEY` the same
   * way through `s3.env`.
   */
  pod?: { sshPort: number } | undefined;
}

/** The reserved set, in RESERVED_ENV order. */
export function reservedEnv(input: ReservedInput): EnvEntry[] {
  const { identity, plan } = input;
  const values: Record<string, string | undefined> = {
    FACTORY_USER: identity.login,
    FACTORY_REPO: plan.repo,
    FACTORY_HOSTNAME: plan.hostname,
    FACTORY_ZONE: plan.zone,
    GITHUB_USERNAME: identity.login,
    SSHID_USERNAME: identity.sshidUsername,
    TAILSCALE_AUTH_KEY: input.pod ? undefined : input.tailscaleAuthKey,
    FACTORY_BROKER_URL: input.broker?.url,
    FACTORY_BROKER_REPOS: input.broker?.repos,
    FACTORY_BROKER_SUBJECT: input.broker?.subject,
    FACTORY_BROKER_SECRET: input.broker?.secret,
    FACTORY_BROKER_EXPIRY: input.broker?.expiry,
    FACTORY_BROKER_ACCESS_ID: input.broker?.accessId,
    FACTORY_BROKER_ACCESS_SECRET: input.broker?.accessSecret,
    GIT_USER_NAME: identity.gitUserName,
    GIT_USER_EMAIL: identity.gitUserEmail,
    REPO_URL: identity.repoUrl,
    FACTORY_REDIS_REST_TOKEN: input.pod ? undefined : input.redisRestToken,
    FACTORY_S3_SECRET_ACCESS_KEY: input.pod
      ? undefined
      : input.s3SecretAccessKey,
    ...(input.pod
      ? {
          FACTORY_POD_ROLE: POD_ROLE_REPO,
          FACTORY_POD_FILE: POD_RECORD_PATH,
          FACTORY_SSH_PORT: String(input.pod.sshPort),
        }
      : {}),
  };
  const out: EnvEntry[] = [];
  for (const name of RESERVED_ENV) {
    const value = values[name];
    if (value !== undefined) out.push({ name, value, source: "reserved" });
  }
  return out;
}

/**
 * Parse one computed script's stdout: `NAME=value` lines, blank lines and
 * `#` comments. Every name must be in the script's declared `exports` and
 * every declared export must be present — a script that prints an extra
 * name is writing an env var nobody reviewed, and one that omits a declared
 * name would leave a key the manifest promised silently unset.
 */
export function parseComputedOutput(
  text: string,
  exports: readonly string[],
  script: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1)
      throw new Error(
        `env.computed script ${script}: line \`${line}\` is not NAME=value`,
      );
    const name = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (!ENV_NAME_PATTERN.test(name))
      throw new Error(
        `env.computed script ${script}: \`${name}\` is not an env name`,
      );
    if (!exports.includes(name))
      throw new Error(
        `env.computed script ${script} printed \`${name}\`, which is not in its exports [${exports.join(", ")}]`,
      );
    out[name] = value;
  }
  const missing = exports.filter((n) => !(n in out));
  if (missing.length)
    throw new Error(
      `env.computed script ${script} did not print ${missing.join(", ")}`,
    );
  return out;
}

/** The runner variables every computed script of a fleet member may see: where programs are, and a stable locale. Nothing else, unless the fleet entry names it. */
const COMPUTED_BASE_ENV = ["PATH", "LANG", "LC_ALL", "TZ"] as const;

/**
 * The environment a fleet member's `env.computed` script runs in: a minimal
 * one, built from nothing. The runner's own environment holds the host's state
 * token, the registry and GitHub tokens and every stored credential the job
 * resolved, and the script is the member repository's code, so none of it is
 * passed — only `COMPUTED_BASE_ENV` and the names the fleet entry grants
 * (`allow.computedEnv`, never a credential name). A script that is trusted
 * with the runner at all (`allow.computed`) still reads the runner's own
 * process by other means, which is why that grant is the host owner's to give.
 */
export function computedEnvFor(
  runner: NodeJS.ProcessEnv,
  granted: readonly string[] = [],
  home?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...COMPUTED_BASE_ENV, ...granted]) {
    if (name !== "PATH" && CREDENTIAL_NAME.test(name)) continue;
    const v = runner[name];
    if (v !== undefined) env[name] = v;
  }
  if (home !== undefined) env.HOME = home;
  return env;
}

export async function runComputed(
  manifest: ResolvedManifest,
  c: {
    runLocal: (
      script: string,
      opts: { cwd: string; env: NodeJS.ProcessEnv },
    ) => Promise<string>;
    cwd: string;
    /** The RUNNER's environment. */
    env: NodeJS.ProcessEnv;
    /**
     * A fleet member's script is the repository's code: it gets `computedEnvFor`
     * (plus these granted names). `undefined` = a lone container's own manifest,
     * trusted, which sees the runner's environment as before.
     */
    member?: { granted: readonly string[] } | undefined;
  },
): Promise<EnvEntry[]> {
  const out: EnvEntry[] = [];
  const env = c.member ? computedEnvFor(c.env, c.member.granted, c.cwd) : c.env;
  for (const entry of manifest.env.computed) {
    const text = await c.runLocal(entry.script, { cwd: c.cwd, env });
    const values = parseComputedOutput(text, entry.exports, entry.script);
    for (const name of entry.exports)
      out.push({ name, value: values[name]!, source: "computed" });
  }
  return out;
}

export interface ResolveEnvInput {
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  /** Every secret the provider resolved; only `env.secrets` names are read here. */
  secrets: Record<string, string>;
  /** The value of each `env.minted` name (`minted.ts`: kept from the last provision, else made now). */
  minted: Record<string, string>;
  computed: EnvEntry[];
  resources: EnvEntry[];
  /** The `services.redis` REST token, when a REST export is named. */
  redisRestToken?: string | undefined;
  /** The `services.s3` secret access key, when the service is on. */
  s3SecretAccessKey?: string | undefined;
  /**
   * The pod's egress proxy is on for this member (egress.ts
   * `memberEgressTokens`): the listed `env.secrets` names carry these proxy
   * TOKENS in the env file — the real value is resolved all the same (it is
   * the proxy's) but never written here — and the runtimes that ship their
   * own CA roots are pointed at the proxy's.
   */
  egressTokens?: Record<string, string> | undefined;
}

/** `services.redis.exports` as env entries: loopback endpoints the compose sidecars serve. */
export function redisExports(
  manifest: ResolvedManifest,
  restToken: string | undefined,
): EnvEntry[] {
  const r = manifest.services.redis;
  if (!r) return [];
  const out: EnvEntry[] = [];
  if (r.exports.url)
    out.push({ name: r.exports.url, value: REDIS_URL, source: "services" });
  if (r.exports.restUrl)
    out.push({
      name: r.exports.restUrl,
      value: REDIS_REST_URL,
      source: "services",
    });
  if (r.exports.restToken) {
    if (!restToken)
      throw new Error(
        `services.redis.exports.restToken names ${r.exports.restToken} but no token was minted for this provision`,
      );
    out.push({
      name: r.exports.restToken,
      value: restToken,
      source: "services",
    });
  }
  return out;
}

/** The endpoint an app is handed: the `public` port's `https://` origin (the one every presigned URL must carry), else loopback. */
export function s3Endpoint(
  manifest: ResolvedManifest,
  plan: Pick<ContainerPlan, "portHostnames">,
): string {
  const s3 = manifest.services.s3;
  if (!s3?.public) return S3_URL;
  const hostname = plan.portHostnames[s3.public];
  if (!hostname)
    throw new Error(
      `services.s3.public names port \`${s3.public}\` but the plan rendered no hostname for it`,
    );
  return `https://${hostname}`;
}

/** `services.s3.exports` as env entries: the endpoint (`s3Endpoint`), the fixed key id, the minted secret and each bucket's name. */
export function s3Exports(
  manifest: ResolvedManifest,
  secretAccessKey: string | undefined,
  plan: Pick<ContainerPlan, "portHostnames">,
): EnvEntry[] {
  const s3 = manifest.services.s3;
  if (!s3) return [];
  const out: EnvEntry[] = [];
  const e = s3.exports;
  if (e.endpoint)
    out.push({
      name: e.endpoint,
      value: s3Endpoint(manifest, plan),
      source: "services",
    });
  if (e.accessKeyId)
    out.push({
      name: e.accessKeyId,
      value: S3_ACCESS_KEY_ID,
      source: "services",
    });
  if (e.secretAccessKey) {
    if (!secretAccessKey)
      throw new Error(
        `services.s3.exports.secretAccessKey names ${e.secretAccessKey} but no secret was minted for this provision`,
      );
    out.push({
      name: e.secretAccessKey,
      value: secretAccessKey,
      source: "services",
    });
  }
  for (const [name, bucket] of Object.entries(e.buckets))
    out.push({ name, value: bucket, source: "services" });
  return out;
}

/** The env FILE's entries: `static ∪ templated ∪ secrets ∪ minted ∪ computed ∪ resources ∪ services`, in that order. */
export function resolveEnv(input: ResolveEnvInput): EnvEntry[] {
  const { manifest, plan } = input;
  const out: EnvEntry[] = [];
  for (const [name, value] of Object.entries(manifest.env.static))
    out.push({ name, value, source: "static" });
  for (const [name, value] of Object.entries(plan.env.templated))
    out.push({ name, value, source: "templated" });
  for (const name of manifest.env.secrets) {
    const value = input.secrets[name];
    if (value === undefined || value === "")
      throw new Error(
        `env.secrets names ${name} but the host's secrets provider did not resolve it`,
      );
    out.push({
      name,
      value: input.egressTokens?.[name] ?? value,
      source: "secrets",
    });
  }
  // `env.optionalSecrets`: present → exactly like a secret (a proxy token
  // where the proxy swaps it); absent → no line at all — UNLESS the proxy
  // swaps it anyway (`egressTokens` names it: a connect-capable bearer, whose
  // value `net` keeps live), when the member holds the token regardless.
  for (const name of manifest.env.optionalSecrets) {
    const value = input.secrets[name];
    const token = input.egressTokens?.[name];
    if ((value === undefined || value === "") && token === undefined) continue;
    out.push({
      name,
      value: token ?? value!,
      source: "secrets",
    });
  }
  for (const name of manifest.env.minted) {
    const value = input.minted[name];
    if (value === undefined || value === "")
      throw new Error(`env.minted names ${name} but no value was made for it`);
    out.push({ name, value, source: "minted" });
  }
  out.push(...input.computed);
  out.push(...input.resources);
  out.push(...redisExports(manifest, input.redisRestToken));
  out.push(...s3Exports(manifest, input.s3SecretAccessKey, plan));
  if (input.egressTokens)
    for (const [name, value] of Object.entries(egressTrustEnv()))
      out.push({ name, value, source: "services" });
  // The package managers pointed at their cache volumes (schema/cache.ts).
  for (const e of cacheEnv(manifest.cache)) out.push({ ...e, source: "cache" });

  // Defensive re-check of the schema's keyset rule: the entries above come
  // from three producers, and a bug in one of them would surface here as a
  // duplicate line whose LAST value silently won in every reader.
  const seen = new Map<string, EnvSource>();
  for (const e of out) {
    if ((RESERVED_ENV as readonly string[]).includes(e.name))
      throw new Error(
        `env file would carry reserved name ${e.name} (from ${e.source})`,
      );
    const prev = seen.get(e.name);
    if (prev)
      throw new Error(
        `env file would carry ${e.name} twice (${prev} and ${e.source})`,
      );
    seen.set(e.name, e.source);
  }
  return out;
}

/**
 * Single-quoted, the quoting both readers agree on: `set -a; . file` (the
 * entrypoint, every tmux window) and a dotenv loader. Matches the
 * entrypoint's own `sq()`. A single quote inside a value is closed, escaped
 * and reopened — correct for the shell; a dotenv reader would take the four
 * characters literally, which is recorded rather than hidden.
 */
export function quoteEnvValue(value: string): string {
  if (/[\r\n]/.test(value))
    throw new Error("an env value cannot contain a newline");
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function renderEnvFile(entries: readonly EnvEntry[]): string {
  const lines = [
    "# Written by the orchestrator container engine (packages/orchestrator/src/container/env.ts).",
    "# env.static ∪ env.templated ∪ env.secrets ∪ env.computed ∪ resources.*.exports — never hand-edit.",
  ];
  let current: EnvSource | undefined;
  for (const e of entries) {
    if (e.source !== current) {
      lines.push(`# --- ${e.source} ---`);
      current = e.source;
    }
    lines.push(`${e.name}=${quoteEnvValue(e.value)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The compose `--env-file`, in compose's OWN dotenv grammar (no shell ever
 * sources it): a single-quoted value is literal — no `${…}` interpolation,
 * which matters because a credential may legally contain `$` — and the
 * quotes are stripped. A value holding a single quote falls back to the
 * double-quoted form with `\`, `"` escaped and `$` doubled.
 */
export function quoteComposeEnvValue(value: string): string {
  if (/[\r\n]/.test(value))
    throw new Error("a reserved value cannot contain a newline");
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replace(/[\\"]/g, (c) => `\\${c}`).replace(/\$/g, "$$$$")}"`;
}

/**
 * The names an env file this module rendered holds, in order: every `NAME=` line (a value never
 * holds a newline, `quoteComposeEnvValue`, so a line is always one entry). What the pod model
 * records beside the file's path (`PodEnvFile.names`).
 */
export function envFileNames(text: string): string[] {
  return [...text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)=/gm)].map((m) => m[1]!);
}

export function renderComposeEnvFile(entries: readonly EnvEntry[]): string {
  const lines = [
    "# Reserved env for compose interpolation — written by the orchestrator container engine; 0600.",
  ];
  for (const e of entries)
    lines.push(`${e.name}=${quoteComposeEnvValue(e.value)}`);
  return `${lines.join("\n")}\n`;
}

/**
 * The pod's `net.env`: `net`'s compose `env_file`,
 * carrying `FACTORY_USER`, the egress proxy's address (the lockdown) and,
 * with the proxy on, what the live-connections loop needs (the management
 * API's URL and per-pod key; the broker capability when a connect-capable
 * server exists — stable across provisions, so the change gate holds) — and
 * in particular no `TAILSCALE_AUTH_KEY`. The device joins from the persisted state on the
 * legacy `tailscale-state` volume; when it is not online the lifecycle's
 * `ensureJoined` mints a key and passes it to `tailscale up` over `docker
 * exec`, so no per-run secret ever lands in a file the change gate `cmp`s.
 * Same dotenv grammar as `compose.env` (compose reads both).
 */
export function renderNetEnvFile(
  user: string,
  egress?: { proxyIp: string; subnet: string } | undefined,
  live?: NetLiveConnections | undefined,
  jumpTargets: readonly string[] = [],
  frontPorts: readonly number[] = [],
): string {
  return [
    "# The pod's net container — written by the orchestrator container engine; 0600.",
    "# The tailnet auth key is never written to a pod file.",
    `FACTORY_USER=${quoteComposeEnvValue(user)}`,
    // With the egress proxy on, `net` locks the namespace down to it
    // (entrypoint.sh `apply_egress_lockdown`): a workload that dials a
    // literal address, around the proxy's DNS steering, is refused.
    ...(egress
      ? [
          `FACTORY_EGRESS_PROXY_IP=${quoteComposeEnvValue(egress.proxyIp)}`,
          `FACTORY_EGRESS_SUBNET=${quoteComposeEnvValue(egress.subnet)}`,
        ]
      : []),
    // The isolated members' sshd addresses (`ip:port`, comma-separated): the
    // ONLY other places the lockdown chain lets an unprivileged process of
    // `net`'s namespace open a connection to, so a jump through a shared
    // member reaches them and nothing else around the proxy.
    ...(jumpTargets.length
      ? [
          `FACTORY_POD_JUMP_TARGETS=${quoteComposeEnvValue(jumpTargets.join(","))}`,
        ]
      : []),
    // The TCP ports of the host's Traefik that the lockdown lets through over the pod's own
    // front network (`podGatewayFrontPorts`): the gateway, where it is Traefik by name.
    ...(egress && frontPorts.length
      ? [
          `FACTORY_EGRESS_FRONT_PORTS=${quoteComposeEnvValue(frontPorts.join(","))}`,
        ]
      : []),
    // Live connections (`images/bin/factory-pod-connections`):
    // the proxy's management API (a reload after a changed value) and —
    // only when the pod has a connect-capable server — the pod's broker
    // capability, the same one the members' credential helper holds. net
    // alone reads this file; no member mounts it.
    ...(live
      ? [
          `FACTORY_EGRESS_MANAGEMENT_URL=${quoteComposeEnvValue(live.managementUrl)}`,
          `FACTORY_EGRESS_MANAGEMENT_PORT=${quoteComposeEnvValue(String(live.managementPort))}`,
          `FACTORY_EGRESS_MANAGEMENT_KEY=${quoteComposeEnvValue(live.managementKey)}`,
        ]
      : []),
    ...(live?.broker
      ? [
          `FACTORY_BROKER_URL=${quoteComposeEnvValue(live.broker.url)}`,
          `FACTORY_BROKER_SUBJECT=${quoteComposeEnvValue(live.broker.subject)}`,
          `FACTORY_BROKER_REPOS=${quoteComposeEnvValue(live.broker.repos)}`,
          `FACTORY_BROKER_SECRET=${quoteComposeEnvValue(live.broker.secret)}`,
          ...(live.broker.expiry
            ? [
                `FACTORY_BROKER_EXPIRY=${quoteComposeEnvValue(live.broker.expiry)}`,
              ]
            : []),
          ...(live.broker.accessId && live.broker.accessSecret
            ? [
                `FACTORY_BROKER_ACCESS_ID=${quoteComposeEnvValue(live.broker.accessId)}`,
                `FACTORY_BROKER_ACCESS_SECRET=${quoteComposeEnvValue(live.broker.accessSecret)}`,
              ]
            : []),
        ]
      : []),
    "",
  ].join("\n");
}

/** What net needs to keep the pod's connected values live (`renderNetEnvFile`). */
export interface NetLiveConnections {
  /** `egressManagementUrl(plan)`. */
  managementUrl: string;
  /** The port `apply_egress_lockdown` closes to the members' unprivileged users. */
  managementPort: number;
  /** The per-pod key the proxy's management API demands. */
  managementKey: string;
  /** The pod's broker capability — only when a connect-capable server exists. */
  broker?: BrokerEnv | undefined;
}

/**
 * The egress proxy's `env_file` (`_egress/management.env`, 0600): the
 * management API's key under the name `api_key_env` gives, and nothing else.
 */
export function renderManagementEnvFile(key: string): string {
  if (!/^[A-Za-z0-9_-]{16,}$/.test(key))
    throw new Error(
      "the egress management key must be 16+ URL-safe characters",
    );
  return [
    "# The egress proxy's management API key — written by the orchestrator container engine; 0600.",
    `${EGRESS_MANAGEMENT_KEY_ENV}=${quoteComposeEnvValue(key)}`,
    "",
  ].join("\n");
}

/**
 * A pod member's `redis.env`: the `services.redis` REST proxy's
 * token, `SRH_TOKEN` and nothing else, attached as the `env_file` of that
 * member's `<svc>-redis-rest` sidecar ONLY. 0600 root on the host — the
 * writer sets the mode; fleet-sync reads it back so an unchanged member
 * keeps its token across syncs.
 */
export function renderRedisEnvFile(token: string): string {
  if (token === "") throw new Error("a redis REST token cannot be empty");
  return [
    "# The REST proxy sidecar's token — written by the orchestrator container engine; 0600.",
    `${SRH_TOKEN_ENV}=${quoteComposeEnvValue(token)}`,
    "",
  ].join("\n");
}

/**
 * A pod member's `s3.env`: the `services.s3` sidecars' root
 * credential pair and nothing else, attached as the `env_file` of that
 * member's `<svc>-s3` sidecar and its one-shot `<svc>-s3-init` ONLY. 0600
 * root on the host — the writer sets the mode; fleet-sync reads the secret
 * back so an unchanged member keeps it across syncs (the change gate `cmp`s
 * the file).
 *
 * The ONE pair is written under TWO name sets because the two sidecars are
 * two programs: the gateway reads `ROOT_ACCESS_KEY_ID`/`ROOT_SECRET_ACCESS_KEY`
 * and the one-shot's AWS CLI reads `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY`.
 * A second file per sidecar would be a second thing to keep in step for no
 * boundary: both sidecars already hold the same root credential.
 * `pod-state.ts`'s read-back greps `ROOT_SECRET_ACCESS_KEY=`, the name that
 * appears exactly once.
 */
export function renderS3EnvFile(secretAccessKey: string): string {
  if (secretAccessKey === "")
    throw new Error("an s3 secret access key cannot be empty");
  const id = quoteComposeEnvValue(S3_ACCESS_KEY_ID);
  const secret = quoteComposeEnvValue(secretAccessKey);
  return [
    "# The object store sidecars' root credential — written by the orchestrator container engine; 0600.",
    `${S3_ROOT_ACCESS_KEY_ENV}=${id}`,
    `${S3_ROOT_SECRET_KEY_ENV}=${secret}`,
    `${S3_AWS_ACCESS_KEY_ENV}=${id}`,
    `${S3_AWS_SECRET_KEY_ENV}=${secret}`,
    "",
  ].join("\n");
}
