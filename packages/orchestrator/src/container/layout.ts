import type { HostSpec } from "../schema/host.ts";
import { hostDir, hostUserns } from "../host/layout.ts";

/**
 * Where a container's files live ON THE HOST. One function per path so the
 * provision that writes them and the teardown that removes them cannot
 * disagree about a path.
 *
 *   ${hostDir}/containers/<project>/docker-compose.<project>.yml   the generated compose (runtime/compose/render.ts)
 *   ${hostDir}/containers/<project>/manifest.json                  the RESOLVED manifest (bind-mounted, FACTORY_MANIFEST)
 *   ${hostDir}/containers/<project>/env                            the env file, 0600 root (bind-mounted, FACTORY_ENV_FILE)
 *   ${hostDir}/containers/<project>/compose.env                    the reserved set, 0600 root (`docker compose --env-file`)
 *   ${hostDir}/containers/<project>/git-token                      ONLY on a host with `git.tokenEnv`: the token, 0600 root (mounted :ro at GIT_TOKEN_PATH)
 *   ${hostDir}/containers/<project>/container.json                 the RECORD: who holds it, which repo, from which fleet ref/sha
 *   ${hostDir}/dynamic/<project>.yml                               the Traefik file-provider routes (routes.ts)
 */
export interface ContainerPaths {
  /** `remap` when the host's engine remaps user ids (`security.userns`): the scripts give the files its containers read to the remapped root (userns.ts). Absent otherwise. */
  userns?: "remap";
  dir: string;
  compose: string;
  manifest: string;
  envFile: string;
  composeEnv: string;
  /** The git token of a host with no gateway (`git.tokenEnv`), 0600 root; absent on any other host. */
  gitToken: string;
  record: string;
  routes: string;
  /** flock(1) file serialising the verbs for one project on the host. */
  lock: string;
}

/** `{ userns: "remap" }` on a host that remaps user ids, nothing otherwise (a path set of any other host is unchanged). */
function usernsOf(spec: HostSpec): { userns?: "remap" } {
  return hostUserns(spec) === "remap" ? { userns: "remap" } : {};
}

export function containerPaths(
  spec: HostSpec,
  project: string,
): ContainerPaths {
  const base = hostDir(spec);
  const dir = `${base}/containers/${project}`;
  return {
    ...usernsOf(spec),
    dir,
    compose: `${dir}/docker-compose.${project}.yml`,
    manifest: `${dir}/manifest.json`,
    envFile: `${dir}/env`,
    composeEnv: `${dir}/compose.env`,
    gitToken: `${dir}/git-token`,
    record: `${dir}/container.json`,
    routes: `${base}/dynamic/${project}.yml`,
    lock: `${base}/containers/.${project}.lock`,
  };
}

// ── the pod ────────────────────────────────────────────────────

/**
 * Where a POD's files live ON THE HOST. The pod takes
 * the legacy project's directory and lock (`containers/dev-<user>`,
 * `containers/.dev-<user>.lock`) and fans out per member below it:
 *
 *   ${hostDir}/containers/<project>/docker-compose.<project>.yml   the pod compose (pod/build.ts buildPodModel, runtime/compose/render.ts)
 *   ${hostDir}/containers/<project>/container.json                 the v2 RECORD (mounted :ro as /opt/factory/pod.json everywhere)
 *   ${hostDir}/containers/<project>/net.env                        `net`'s env_file — FACTORY_USER only, never an auth key
 *   ${hostDir}/containers/<project>/routes/<svc>.yml               every member's Traefik routes, PRE-RENDERED (the switch copies one)
 *   ${hostDir}/containers/<project>/<svc>/manifest.json            that member's RESOLVED manifest (FACTORY_MANIFEST)
 *   ${hostDir}/containers/<project>/<svc>/env                      that member's env file, 0600 root (FACTORY_ENV_FILE)
 *   ${hostDir}/containers/<project>/<svc>/compose.env              that member's reserved set, 0600 root (compose `env_file`)
 *   ${hostDir}/containers/<project>/<svc>/redis.env                `SRH_TOKEN` only, 0600 root — the REST sidecar's `env_file`
 *   ${hostDir}/containers/<project>/<svc>/s3.env                   the object store's root pair only, 0600 root — the `s3` sidecars' `env_file`
 *   ${hostDir}/containers/<project>/<svc>/git-token                ONLY on a host with `git.tokenEnv`: the token, 0600 root (mounted :ro at GIT_TOKEN_PATH)
 *   ${hostDir}/containers/<project>/_egress/                       ONLY with `egress.proxy` (egress.ts): the proxy's config, its CA, `secrets/` (one 0400 file per real secret, mounted as a directory),
 *                                                                  `management.env` (the reload key), `connect.json` + `fallback/` (what net keeps live)
 *   ${hostDir}/dynamic/<project>.yml                               the ONE loaded Traefik file = the SELECTED member's routes
 *   ${hostDir}/dynamic/.<project>.yml.tmp                          the switch's staging file (`cp` there, `mv -f` over the loaded one)
 *
 * Inside the pod's containers the same files are reached through the mounts
 * the pod model mounts (`POD_HOST_DIR`, `POD_DYNAMIC_DIR`, `POD_STATE_DIR`,
 * `POD_RECORD_PATH`, `podLockMountPath`): the lock is a bind mount of the
 * FILE, so `factory-pod-select`'s flock in `net` is the engine's flock on
 * the host.
 */
export interface PodMemberPaths {
  dir: string;
  manifest: string;
  envFile: string;
  composeEnv: string;
  redisEnv: string;
  s3Env: string;
  /** The git token of a host with no gateway (`git.tokenEnv`), 0600 root; absent on any other host. */
  gitToken: string;
  /** This member's pre-rendered routes — `routes/<svc>.yml`, what a select copies into `dynamic/`. */
  routes: string;
}

/**
 * The egress proxy's host files (`_egress/`: a leading underscore is not a
 * legal service slug, so no member can take the name, and the teardown's
 * `*` glob still removes it with the rest of the pod's directory).
 */
export interface PodEgressPaths {
  dir: string;
  /** iron-proxy's config — no secret in it (every secret is a `file` source). */
  config: string;
  /** `config` as the proxy reads it: with the addresses a person allows for an hour (`net`'s `factory-pod-connections`). Mounted as a directory. */
  liveDir: string;
  live: string;
  /** The CA certificate: mounted `:ro` into every member's trust store. */
  caCert: string;
  /** The CA key: mounted into the proxy alone, 0400. */
  caKey: string;
  /** Mounted as ONE directory into the proxy (`:ro`), so a rename inside it is seen at once. */
  secretsDir: string;
  /** One real secret value, exactly its bytes (no trailing newline), 0400. */
  secret(name: string): string;
  /** `IRON_MANAGEMENT_API_KEY=<per-pod key>`, 0600 — the proxy's `env_file`, minted once. */
  managementEnv: string;
  /** `{"servers":[{"name","bearer"}],"addresses":true}` — what `net`'s `factory-pod-connections` keeps live. */
  connectMap: string;
  /** The host store's `NAME__<LOGIN>` per connect-capable bearer, 0400 — used while nothing is connected. */
  fallbackDir: string;
  fallback(name: string): string;
}

export interface PodPaths {
  /** As `ContainerPaths.userns`. */
  userns?: "remap";
  dir: string;
  compose: string;
  record: string;
  /** flock(1) file serialising every verb for the pod — on the host AND in `net` (bind-mounted). */
  lock: string;
  netEnv: string;
  routesDir: string;
  egress: PodEgressPaths;
  /** `${hostDir}/egress-slots` — the HOST's ledger of proxy networks: one file per slot, holding the project that has it (pod-state.ts `egressSlotScript`). */
  egressSlots: string;
  /** `${hostDir}/dynamic` — mounted rw in `net`, which only ever writes `<project>.yml` there. */
  dynamicDir: string;
  /** The switch's staging file in the watched directory. */
  routesTmp: string;
  /** The ONE loaded Traefik file for this pod. */
  routes: string;
  member(service: string): PodMemberPaths;
  /** The host's sleep program and this pod's "asleep" mark (sleep.ts); neither is there on a host whose fleet sets no `sync.sleep`. */
  sleep: { script: string; asleep: string };
}

/** The host's folder of the pods' sleep (sleep.ts): the program, its settings, what it knows of each pod, its log. */
export const sleepDir = (spec: HostSpec): string => `${hostDir(spec)}/sleep`;

/**
 * The machine's egress on the host (pod/egress.ts): ONE set per host, written by every provision
 * that has one and never removed by one that has none (another pod's compose file may still name
 * them). `proxy.env` holds the proxy's standard variables, 0600, read by compose for the
 * containers that dial out; `ca.crt` is the copy of the machine's CA, 0644, mounted read-only.
 */
export interface MachineEgressPaths {
  dir: string;
  env: string;
  ca: string;
}

export function machineEgressPaths(spec: HostSpec): MachineEgressPaths {
  const dir = `${hostDir(spec)}/egress-machine`;
  return { dir, env: `${dir}/proxy.env`, ca: `${dir}/ca.crt` };
}

export function podPaths(spec: HostSpec, project: string): PodPaths {
  const base = hostDir(spec);
  const dir = `${base}/containers/${project}`;
  const routesDir = `${dir}/routes`;
  return {
    ...usernsOf(spec),
    dir,
    compose: `${dir}/docker-compose.${project}.yml`,
    record: `${dir}/container.json`,
    lock: `${base}/containers/.${project}.lock`,
    egressSlots: `${base}/egress-slots`,
    netEnv: `${dir}/net.env`,
    routesDir,
    egress: {
      dir: `${dir}/_egress`,
      config: `${dir}/_egress/proxy.yaml`,
      liveDir: `${dir}/_egress/config`,
      live: `${dir}/_egress/config/proxy.yaml`,
      caCert: `${dir}/_egress/ca.crt`,
      caKey: `${dir}/_egress/ca.key`,
      secretsDir: `${dir}/_egress/secrets`,
      secret: (name: string) => `${dir}/_egress/secrets/${name}`,
      managementEnv: `${dir}/_egress/management.env`,
      connectMap: `${dir}/_egress/connect.json`,
      fallbackDir: `${dir}/_egress/fallback`,
      fallback: (name: string) => `${dir}/_egress/fallback/${name}`,
    },
    dynamicDir: `${base}/dynamic`,
    routesTmp: `${base}/dynamic/.${project}.yml.tmp`,
    routes: `${base}/dynamic/${project}.yml`,
    sleep: {
      script: `${sleepDir(spec)}/pod-sleep.sh`,
      asleep: `${sleepDir(spec)}/state/${project}.asleep`,
    },
    member(service: string): PodMemberPaths {
      const mdir = `${dir}/${service}`;
      return {
        dir: mdir,
        manifest: `${mdir}/manifest.json`,
        envFile: `${mdir}/env`,
        composeEnv: `${mdir}/compose.env`,
        redisEnv: `${mdir}/redis.env`,
        s3Env: `${mdir}/s3.env`,
        gitToken: `${mdir}/git-token`,
        routes: `${routesDir}/${service}.yml`,
      };
    },
  };
}

/**
 * The workflow-level mutex key. One CONTAINER is keyed by
 * `container:{host}:{user}:{repo}`; a POD by
 * `container:{host}:{user}` — every verb on a pod touches every member, so
 * two repos of one developer must never run side by side, and
 * `orchestrator-deploy.yml`'s `concurrency.group` already uses the pod key.
 */
export function concurrencyKey(
  host: string,
  user: string,
  repo?: string,
): string {
  return repo === undefined
    ? `container:${host}:${user}`
    : `container:${host}:${user}:${repo}`;
}
