import * as command from "@pulumi/command";
import * as docker from "@pulumi/docker";
import * as pulumi from "@pulumi/pulumi";
import { FRONT_LABEL, frontNetwork } from "../../container/front-network.ts";
import type {
  EnvValue,
  PodContainer,
  PodModel,
  PodMount,
  PodNetwork,
} from "../../pod/model.ts";
import { JOIN_NETWORK } from "./engine.ts";
import { capabilityNames, pidsLimitCommand } from "./host.ts";
import { ownHosts } from "./own-hosts.ts";

/**
 * THE COMPOSE RUNTIME's PROGRAM: the portable pod model (`pod/model.ts`) as resources of the
 * Docker provider, one stage per pod (`<host>-<pod>`, `stage.ts`). It is the Compose document of
 * `render.ts` said as resources, so the two agree on every name a reader looks for:
 *
 *   - a container is `{project}-{name}-1` (the routes and `container shell` name it so);
 *   - a network is `{project}_{key}`, the front network `{project}-front`, with the label the host's
 *     Traefik finds it by;
 *   - a volume is `{project}_{key}`, so a pod made by an earlier engine keeps its data;
 *   - a container that joins another's namespace runs in `container:<owner>`; one that owns its
 *     namespace is attached to its networks, at a fixed address when the plan reserves one.
 *
 * Secrets by reference: an env value `{ secret: NAME }` and an env file are read from the program's
 * secrets (`secrets[NAME]`, `secrets["file:<path>"]`), never from the input file, and the container's
 * environment is then a secret of the state. The logical name of every resource is its Docker name,
 * so a preview of the stage's removal lists the containers, networks and volumes by name.
 *
 * Volumes are kept when the stage is removed unless the pod says otherwise (`keepVolumes`), the way
 * `teardown.preserveVolumes` kept them with Compose. `only: "volumes"` declares the volumes and nothing
 * else: the teardown applies it (the containers and networks go) and then removes the stage.
 */
export interface PodStageInput {
  host: string;
  model: PodModel;
  keepVolumes: boolean;
  /** The host's Traefik, joined to every network of the pod that is its ingress. */
  traefik?: string | undefined;
  only?: "volumes" | undefined;
  /** A digest of the host files the containers read at start, as a label: a change makes them anew. */
  inputs?: string | undefined;
}

const containerName = (project: string, name: string): string =>
  `${project}-${name}-1`;

const networkName = (
  project: string,
  n: Pick<PodNetwork, "key" | "ingress">,
): string => (n.ingress ? frontNetwork(project) : `${project}_${n.key}`);

const volumeName = (project: string, key: string): string =>
  `${project}_${key}`;

/** Compose's `env_file` grammar, as `renderComposeEnvFile` and `renderNetEnvFile` write it. */
export function parseEnvFile(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1);
    if (value.length >= 2 && value.startsWith("'") && value.endsWith("'"))
      value = value.slice(1, -1);
    else if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value
        .slice(1, -1)
        .replace(/\$\$/g, "$")
        .replace(/\\(["\\])/g, "$1");
    out.push([key, value]);
  }
  return out;
}

/** The container's environment, `NAME=value`, env files first and the container's own values over them. */
export function containerEnv(
  c: Pick<PodContainer, "env" | "envFiles" | "name">,
  secrets: Readonly<Record<string, string>>,
): { envs: string[]; secret: boolean } {
  const merged = new Map<string, string>();
  let secret = false;
  for (const file of c.envFiles) {
    const text = secrets[`file:${file.path}`];
    if (text === undefined)
      throw new Error(
        `the ${c.name} container reads ${file.path}, and the stage was given no contents for it`,
      );
    secret = true;
    for (const [k, v] of parseEnvFile(text)) merged.set(k, v);
  }
  for (const [k, v] of Object.entries(c.env) as [string, EnvValue][]) {
    if (typeof v === "string") merged.set(k, v);
    else {
      const value = secrets[v.secret];
      if (value === undefined)
        throw new Error(
          `the ${c.name} container's ${k} is the secret ${v.secret}, and the stage was given no value for it`,
        );
      secret = true;
      merged.set(k, value);
    }
  }
  return { envs: [...merged].map(([k, v]) => `${k}=${v}`), secret };
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "-");

function mountOf(
  project: string,
  m: PodMount,
  volumes: ReadonlyMap<string, docker.Volume>,
): docker.types.input.ContainerVolume {
  if ("volume" in m.source) {
    const v = volumes.get(m.source.volume);
    if (!v)
      throw new Error(
        `pod ${project}: a mount names the volume \`${m.source.volume}\`, which the pod does not declare`,
      );
    return {
      volumeName: v.name,
      containerPath: m.target,
      ...(m.readOnly ? { readOnly: true } : {}),
    };
  }
  return {
    hostPath: m.source.hostPath,
    containerPath: m.target,
    ...(m.readOnly ? { readOnly: true } : {}),
  };
}

/** The pod's resources. Returns the Docker names of what it declared, by kind. */
export function declarePod(
  input: PodStageInput,
  secrets: Readonly<Record<string, string>>,
): { containers: string[]; networks: string[]; volumes: string[] } {
  const { model } = input;
  const project = model.name;
  const labels = (extra: Record<string, string> = {}) =>
    Object.entries({ "hq.host": input.host, "hq.pod": project, ...extra }).map(
      ([label, value]) => ({ label, value }),
    );

  const volumes = new Map<string, docker.Volume>();
  for (const key of model.volumes) {
    const name = volumeName(project, key);
    volumes.set(
      key,
      new docker.Volume(
        name,
        { name, labels: labels() },
        { retainOnDelete: input.keepVolumes },
      ),
    );
  }
  // The host's volumes the pod shares (a package-manager cache): the stage declares them, and its
  // removal forgets them and leaves them on the machine, whatever `keepVolumes` says.
  for (const v of model.shared ?? []) {
    volumes.set(
      v.key,
      new docker.Volume(
        v.name,
        {
          name: v.name,
          labels: Object.entries(v.labels ?? {}).map(([label, value]) => ({
            label,
            value,
          })),
        },
        { retainOnDelete: true },
      ),
    );
  }
  const declared = {
    containers: [] as string[],
    networks: [] as string[],
    volumes: model.volumes.map((key) => volumeName(project, key)),
  };
  if (input.only === "volumes") return declared;

  const networks = new Map<string, docker.Network>();
  const joins: pulumi.Resource[] = [];
  for (const n of model.networks) {
    const name = networkName(project, n);
    const network = new docker.Network(name, {
      name,
      ...(n.internal ? { internal: true } : {}),
      labels: n.ingress
        ? [...labels(), { label: FRONT_LABEL, value: "1" }]
        : labels(),
      ...(n.addressing
        ? {
            ipamConfigs: [
              {
                subnet: n.addressing.subnet,
                ipRange: n.addressing.ipRange,
                gateway: n.addressing.gateway,
              },
            ],
          }
        : {}),
    });
    networks.set(n.key, network);
    declared.networks.push(name);
    if (n.ingress && input.traefik)
      joins.push(
        new command.local.Command(
          `${name}-traefik`,
          {
            create: `${JOIN_NETWORK} "$NET" "$TRAEFIK" 2>/dev/null || docker inspect -f "{{json .NetworkSettings.Networks}}" "$TRAEFIK" | grep -q "\\"$NET\\""`,
            delete:
              'docker network disconnect -f "$NET" "$TRAEFIK" 2>/dev/null || true',
            environment: { NET: network.name, TRAEFIK: input.traefik },
          },
          { dependsOn: [network] },
        ),
      );
  }

  const images = new Map<string, pulumi.Input<string>>();
  const imageOf = (c: PodContainer): pulumi.Input<string> => {
    // Built on this machine: never pulled. Its id is read at every preview, so a rebuilt image makes the container anew.
    if (c.pull === "never")
      return docker.getRemoteImageOutput({ name: c.image }).id;
    let ref = images.get(c.image);
    if (!ref) {
      // `pull: always`, as Compose's `pull_policy` was: the registry's digest of the reference is read at
      // every preview, so a moving tag that points somewhere new pulls again and makes the containers anew.
      const digest = docker.getRegistryImageOutput({
        name: c.image,
      }).sha256Digest;
      ref = new docker.RemoteImage(`image-${safeName(c.image)}`, {
        name: c.image,
        keepLocally: true,
        pullTriggers: [digest],
      }).imageId;
      images.set(c.image, ref);
    }
    return ref;
  };

  // Who a health dependency waits on: the provider waits for that container's health itself.
  const awaited = new Set(
    model.containers.flatMap((c) =>
      c.dependsOn.filter((d) => d.until === "healthy").map((d) => d.name),
    ),
  );
  const made = new Map<string, docker.Container>();
  for (const c of model.containers) {
    const name = containerName(project, c.name);
    const { envs, secret } = containerEnv(c, secrets);
    const own = c.network.mode === "own" ? c.network : undefined;
    const after = c.dependsOn.map((d) => {
      const r = made.get(d.name);
      if (!r)
        throw new Error(
          `pod ${project}: ${c.name} depends on ${d.name}, which is not declared before it`,
        );
      return r;
    });
    let networkMode: pulumi.Input<string> | undefined;
    if (c.network.mode === "join") {
      const owner = made.get(c.network.owner);
      if (!owner)
        throw new Error(
          `pod ${project}: ${c.name} joins ${c.network.owner}'s namespace, which is not declared before it`,
        );
      // By its id, as Docker reads it back: a new owner is a new namespace, so what joined the old one is made anew.
      networkMode = pulumi.interpolate`container:${owner.id}`;
      after.push(owner);
    }
    const container = new docker.Container(
      name,
      {
        name,
        image: imageOf(c),
        restart: c.oneshot ? "no" : "unless-stopped",
        mustRun: !c.oneshot,
        ...(c.innerDocker ? { runtime: c.innerDocker.runtime } : {}),
        ...(networkMode ? { networkMode } : {}),
        ...(own
          ? {
              networksAdvanced: own.attach.map((a) => {
                const n = networks.get(a.network);
                if (!n)
                  throw new Error(
                    `pod ${project}: ${c.name} is attached to \`${a.network}\`, which the pod does not declare`,
                  );
                return {
                  name: n.name,
                  ...(a.address !== undefined
                    ? { ipv4Address: a.address }
                    : {}),
                };
              }),
              ...(own.dns ? { dns: [...own.dns] } : {}),
              // The machine itself, by Docker's own word for its address (a proxy on its loopback).
              ...(ownHosts(c).length
                ? { hosts: ownHosts(c).map(([host, ip]) => ({ host, ip })) }
                : {}),
            }
          : {}),
        ...(c.user !== undefined ? { user: c.user } : {}),
        ...(c.workdir !== undefined ? { workingDir: c.workdir } : {}),
        ...(c.entrypoint ? { entrypoints: [...c.entrypoint] } : {}),
        ...(c.command ? { command: [...c.command] } : {}),
        envs: secret ? pulumi.secret(envs) : envs,
        ...(c.capabilities
          ? {
              capabilities: {
                ...(c.capabilities.drop.length
                  ? { drops: capabilityNames(c.capabilities.drop) }
                  : {}),
                adds: capabilityNames(c.capabilities.add),
              },
            }
          : {}),
        ...(c.noNewPrivileges
          ? { securityOpts: ["no-new-privileges:true"] }
          : {}),
        ...(c.limits.memoryMib
          ? { memory: c.limits.memoryMib, memorySwap: c.limits.memoryMib }
          : {}),
        ...(c.limits.cpus ? { cpus: String(c.limits.cpus) } : {}),
        ...(c.devices.length
          ? {
              // The permissions Docker reports back for a device given none.
              devices: c.devices.map((d) => ({
                hostPath: d,
                containerPath: d,
                permissions: "rwm",
              })),
            }
          : {}),
        ...(Object.keys(c.sysctls).length ? { sysctls: { ...c.sysctls } } : {}),
        ...(c.tmpfs?.length
          ? {
              tmpfs: Object.fromEntries(
                c.tmpfs.map((t) => {
                  const [path = "", options = ""] = t.split(":");
                  return [path, options];
                }),
              ),
            }
          : {}),
        ...(c.shmMib !== undefined ? { shmSize: c.shmMib } : {}),
        ...(c.ulimits
          ? {
              ulimits: Object.entries(c.ulimits).map(([limit, l]) => ({
                name: limit,
                ...l,
              })),
            }
          : {}),
        ...(c.health
          ? {
              healthcheck: {
                tests: ["CMD-SHELL", c.health.command],
                interval: `${c.health.intervalSeconds}s`,
                retries: c.health.retries,
              },
            }
          : {}),
        ...(c.health && awaited.has(c.name)
          ? {
              wait: true,
              waitTimeout: c.health.intervalSeconds * (c.health.retries + 2),
            }
          : {}),
        volumes: c.mounts.map((m) => mountOf(project, m, volumes)),
        labels: labels({
          "hq.service": c.name,
          ...(input.inputs ? { "hq.inputs-sha256": input.inputs } : {}),
        }),
      },
      {
        dependsOn: [...after, ...(own ? joins : []), ...[...networks.values()]],
      },
    );
    made.set(c.name, container);
    declared.containers.push(name);
    pidsLimitCommand(`${name}-pids`, container, c.limits.pids);
  }
  return declared;
}
