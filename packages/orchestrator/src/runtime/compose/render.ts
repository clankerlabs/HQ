import { ownHosts } from "./own-hosts.ts";
import * as yaml from "yaml";
import {
  FRONT_LABEL,
  FRONT_NETWORK,
  frontNetwork,
} from "../../container/front-network.ts";
import type {
  ContainerNetwork,
  EnvValue,
  PodContainer,
  PodModel,
  PodMount,
  PodNetwork,
} from "../../pod/model.ts";
import {
  SINGLE_CONTAINER_SERVICE,
  s3Containers,
  s3RootCredentialEnv,
} from "../../pod/build.ts";

/**
 * THE COMPOSE RUNTIME's renderer: the portable pod model (`pod/model.ts`) as a Compose
 * document, `docker-compose.<project>.yml`, written to the host by `provision` and consumed by
 * every later verb. It decides nothing about what runs; it says what the model holds in the
 * Compose spec's terms:
 *
 *   - a container that joins another's namespace is `network_mode: service:<owner>`; one that
 *     owns its namespace lists its networks (a map when an address is fixed, else a list);
 *   - the machine's name (`machineName`, how a proxy on the machine's loopback is reached) is
 *     `extra_hosts: ["<name>:host-gateway"]`, Docker's own address of the machine;
 *   - a secret by reference is `${NAME:-}`, which compose interpolates from the 0600
 *     `--env-file` of the provision, so no credential is ever written into this YAML; a
 *     literal `$` is written `$$`, which compose turns back into one `$`;
 *   - an env file is `env_file` (its path: compose reads every name in it), a mount is
 *     `<volume or host path>:<target>[:ro]`, a memory ceiling is a byte size (`byteSize`);
 *   - the front network carries the label the host's Traefik joins by and the fixed name the
 *     host converge connects it by.
 *
 * Routes are not labels at all: they are the Traefik file-provider document `routes.ts`
 * renders from the same model's routes (the host's Docker provider is disabled).
 *
 * THE CONTRACT (`examples.test.ts`): the compose PROJECT is the model's name, the single
 * container's service is `app` (so the container is `{project}-app-1`, the name the routes
 * target), and volumes are declared but never given a name or a driver option: compose
 * derives `{project}_{key}`, which is the name the legacy file produced. The one exception is
 * a shared volume of the host (`model.shared`, a cache): by its own name, with its labels.
 */

/** `{project}-app-1`: the single container compose creates for the project. */
export function containerName(project: string): string {
  return `${project}-${SINGLE_CONTAINER_SERVICE}-1`;
}

/** A literal as compose reads it: every `$` doubled, so nothing is interpolated from the engine's own environment. */
const literal = (s: string): string => s.replace(/\$/g, "$$$$");

function envValue(v: EnvValue): string {
  return typeof v === "string" ? literal(v) : `\${${v.secret}:-}`;
}

function environment(env: Record<string, EnvValue>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).map(([k, v]) => [k, envValue(v)]),
  );
}

/** MiB in Compose's byte-size syntax, in the largest unit that is exact (3072 is `3g`, 256 is `256m`). */
export function byteSize(mib: number): string {
  if (!Number.isInteger(mib) || mib <= 0)
    throw new Error(`compose: not a memory size in MiB: ${mib}`);
  return mib % 1024 === 0 ? `${mib / 1024}g` : `${mib}m`;
}

function mount(m: PodMount): string {
  const source = "volume" in m.source ? m.source.volume : m.source.hostPath;
  return `${source}:${m.target}${m.readOnly ? ":ro" : ""}`;
}

/** `networks:` of a container that owns its namespace: a map when any attachment has a fixed address. */
function networks(
  network: Extract<ContainerNetwork, { mode: "own" }>,
): unknown {
  if (!network.attach.some((a) => a.address !== undefined))
    return network.attach.map((a) => a.network);
  return Object.fromEntries(
    network.attach.map((a) => [
      a.network,
      a.address !== undefined ? { ipv4_address: a.address } : {},
    ]),
  );
}

/** The compose keys of one container, each present only when the model has something to say. */
function keys(c: PodContainer) {
  const own = c.network.mode === "own" ? c.network : undefined;
  if (ownHosts(c).length && !own)
    throw new Error(
      `compose: \`${c.name}\` joins another container's namespace, whose resolver it shares: the machine's name belongs on that one`,
    );
  return {
    image: { image: c.image },
    pull: c.pull ? { pull_policy: c.pull } : {},
    restart: c.oneshot ? {} : { restart: "unless-stopped" },
    runtime: c.innerDocker ? { runtime: c.innerDocker.runtime } : {},
    networkMode:
      c.network.mode === "join"
        ? { network_mode: `service:${c.network.owner}` }
        : {},
    networks: own ? { networks: networks(own) } : {},
    dns: own?.dns ? { dns: [...own.dns] } : {},
    extraHosts: ownHosts(c).length
      ? { extra_hosts: ownHosts(c).map(([name, at]) => `${name}:${at}`) }
      : {},
    user: c.user !== undefined ? { user: c.user } : {},
    workdir: c.workdir !== undefined ? { working_dir: c.workdir } : {},
    dependsOnMap: c.dependsOn.length
      ? {
          depends_on: Object.fromEntries(
            c.dependsOn.map((d) => [
              d.name,
              {
                condition:
                  d.until === "healthy" ? "service_healthy" : "service_started",
              },
            ]),
          ),
        }
      : {},
    dependsOnList: c.dependsOn.length
      ? { depends_on: c.dependsOn.map((d) => d.name) }
      : {},
    entrypoint: c.entrypoint ? { entrypoint: c.entrypoint.map(literal) } : {},
    command: c.command ? { command: c.command.map(literal) } : {},
    environment: Object.keys(c.env).length
      ? { environment: environment(c.env) }
      : {},
    envFile: c.envFiles.length
      ? { env_file: c.envFiles.map((f) => f.path) }
      : {},
    caps: c.capabilities
      ? {
          ...(c.capabilities.drop.length
            ? { cap_drop: [...c.capabilities.drop] }
            : {}),
          cap_add: [...c.capabilities.add],
        }
      : {},
    securityOpt: c.noNewPrivileges
      ? { security_opt: ["no-new-privileges:true"] }
      : {},
    limits: {
      pids_limit: c.limits.pids,
      ...(c.limits.memoryMib !== undefined
        ? {
            mem_limit: byteSize(c.limits.memoryMib),
            memswap_limit: byteSize(c.limits.memoryMib),
          }
        : {}),
      ...(c.limits.cpus ? { cpus: c.limits.cpus } : {}),
    },
    devices: c.devices.length
      ? { devices: c.devices.map((d) => `${d}:${d}`) }
      : {},
    sysctls: Object.keys(c.sysctls).length ? { sysctls: { ...c.sysctls } } : {},
    healthcheck: c.health
      ? {
          healthcheck: {
            test: ["CMD-SHELL", literal(c.health.command)],
            interval: `${c.health.intervalSeconds}s`,
            retries: c.health.retries,
          },
        }
      : {},
    volumes: {
      ...(c.mounts.length ? { volumes: c.mounts.map(mount) } : {}),
      ...(c.tmpfs?.length ? { tmpfs: [...c.tmpfs] } : {}),
      ...(c.shmMib !== undefined ? { shm_size: byteSize(c.shmMib) } : {}),
      ...(c.ulimits ? { ulimits: { ...c.ulimits } } : {}),
    },
  };
}

/**
 * One service. The key order is fixed per kind of container, so a document reads the same
 * on every provision: a namespace owner (`app`, `net`) states its environment before its
 * networks; a member states where it runs first; a sidecar states its image and namespace,
 * then what it runs, then its hardening.
 */
function service(c: PodContainer): Record<string, unknown> {
  const k = keys(c);
  switch (c.role) {
    case "app":
    case "net":
      return {
        ...k.image,
        ...k.pull,
        ...k.restart,
        ...k.runtime,
        ...k.environment,
        ...k.envFile,
        ...k.caps,
        ...k.securityOpt,
        ...k.limits,
        ...k.devices,
        ...k.networks,
        ...k.dns,
        ...k.extraHosts,
        ...k.dependsOnMap,
        ...k.sysctls,
        ...k.healthcheck,
        ...k.volumes,
      };
    case "member":
      return {
        ...k.image,
        ...k.pull,
        ...k.restart,
        ...k.runtime,
        ...k.networks,
        ...k.dns,
        ...k.extraHosts,
        ...k.networkMode,
        ...k.dependsOnMap,
        ...k.environment,
        ...k.envFile,
        ...k.caps,
        ...k.securityOpt,
        ...k.limits,
        ...k.devices,
        ...k.sysctls,
        ...k.healthcheck,
        ...k.volumes,
      };
    case "service":
      return {
        ...k.image,
        ...k.pull,
        ...k.restart,
        ...k.networkMode,
        ...k.dependsOnMap,
        ...k.user,
        ...k.workdir,
        ...k.entrypoint,
        ...k.command,
        ...k.environment,
        ...k.healthcheck,
        ...k.volumes,
        ...k.caps,
        ...k.securityOpt,
        ...k.limits,
      };
    case "cache":
    case "cache-rest":
    case "store":
    case "store-init":
    case "egress":
      // A sidecar says nothing of these; one that had them would lose them here, so refuse.
      if (
        c.innerDocker ||
        c.devices.length ||
        Object.keys(c.sysctls).length ||
        c.health ||
        c.dependsOn.some((d) => d.until !== "started")
      )
        throw new Error(
          `compose: the ${c.role} container \`${c.name}\` carries a runtime, a device, a sysctl, a health check or a health dependency, which a sidecar is never rendered with`,
        );
      return {
        ...k.image,
        ...k.pull,
        ...k.restart,
        ...k.networkMode,
        ...k.dependsOnList,
        ...k.entrypoint,
        ...k.command,
        ...k.environment,
        ...k.envFile,
        ...k.networks,
        ...k.extraHosts,
        ...k.volumes,
        ...k.caps,
        ...k.securityOpt,
        ...k.limits,
      };
    default: {
      // A role added to the pod model is decided here before it renders as anything.
      const unreachable: never = c.role;
      throw new Error(
        `compose: no rendering for the container role ${String(unreachable)}`,
      );
    }
  }
}

function network(project: string, n: PodNetwork): Record<string, unknown> {
  return {
    // The front network is connected to the host's Traefik BY NAME (the provision, and again
    // every host converge), so its name is fixed rather than derived by compose.
    ...(n.key === FRONT_NETWORK ? { name: frontNetwork(project) } : {}),
    ...(n.internal ? { internal: true } : {}),
    ...(n.ingress ? { labels: { [FRONT_LABEL]: "1" } } : {}),
    ...(n.addressing
      ? {
          ipam: {
            config: [
              {
                subnet: n.addressing.subnet,
                ip_range: n.addressing.ipRange,
                gateway: n.addressing.gateway,
              },
            ],
          },
        }
      : {}),
  };
}

/** The model as a Compose document (an object; `renderCompose` is its text). */
export function composeDocument(model: PodModel): Record<string, unknown> {
  return {
    name: model.name,
    services: Object.fromEntries(
      model.containers.map((c) => [c.name, service(c)]),
    ),
    networks: Object.fromEntries(
      model.networks.map((n) => [n.key, network(model.name, n)]),
    ),
    volumes: Object.fromEntries([
      ...model.volumes.map((v) => [v, {}]),
      // A host volume the pod shares with others: compose makes it when it is absent, by its own
      // name and with its labels (a declaration, no script), and joins it when another pod made it.
      // `down -v` removes a volume only when no container uses it, so a pod's purge leaves it to
      // the others; the next pod makes it again, and `container cache prune` removes the unused.
      ...(model.shared ?? []).map((v) => [
        v.key,
        { name: v.name, ...(v.labels ? { labels: v.labels } : {}) },
      ]),
    ]),
  };
}

export function renderCompose(model: PodModel): string {
  const header =
    model.kind === "pod"
      ? [
          `# docker-compose.${model.name}.yml — GENERATED by the orchestrator container engine for ${model.user}'s pod (${model.containers
            .filter((c) => c.role === "member")
            .map((c) => c.name)
            .join(", ")}).`,
          "# Source of truth: the host's fleet file and each repo's dev-container file. Do not hand-edit; re-run `orchestrator container provision` or `fleet-sync`.",
          "",
        ]
      : [
          `# docker-compose.${model.name}.yml — GENERATED by the orchestrator container engine for ${model.user}.`,
          "# Source of truth: the repo's .devcontainer/devcontainer.json. Do not hand-edit; re-run `orchestrator container provision`.",
          "",
        ];
  return (
    header.join("\n") + yaml.stringify(composeDocument(model), { lineWidth: 0 })
  );
}

/**
 * The two `services.s3` compose services of a single container, keyed `s3` / `s3-init`, joined
 * to `netService`'s namespace, the root secret by reference to `${FACTORY_S3_SECRET_ACCESS_KEY}`.
 *
 * For the CI smoke (`.github/workflows/ci.yml`, "Object store"), which boots THESE services
 * rather than a hand-written copy of them: a substitution like this one is exactly what passes
 * a unit test and fails in a real pod.
 */
export function s3SmokeServices(c: {
  netService: string;
  volume: string;
  buckets: readonly string[];
  secret: string;
}): Record<string, unknown> {
  return Object.fromEntries(
    s3Containers({
      prefix: "",
      owner: c.netService,
      volume: c.volume,
      buckets: c.buckets,
      credentials: { env: s3RootCredentialEnv({ secret: c.secret }) },
    }).map((s) => [s.name, service(s)]),
  );
}
