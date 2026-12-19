import { posix } from "node:path";
import { EGRESS_MANAGEMENT_PORT } from "../../container/egress.js";
import { POD_AUTH_PATH_PREFIX } from "../../container/routes.js";
import type {
  EnvValue,
  PodContainer,
  PodModel,
  PodMount,
} from "../../pod/model.js";
import {
  AUTH_MIDDLEWARE,
  dnsLabel,
  envSecretName,
  filesSecretName,
  GATEWAY_NAME,
  podLabels,
  podNamespace,
  refSecretName,
  workloadSelector,
} from "./names.js";

/**
 * THE KUBERNETES RUNTIME's RENDERER: the portable pod model (`pod/model.ts`) as Kubernetes objects,
 * plain data the stage's program declares one by one (`program.ts`) and a test checks against the
 * API's own schemas. It decides nothing about what runs; it says what the model holds in the API's
 * terms:
 *
 *   - the pod is one namespace (`<host>-<pod>`), labelled `app.kubernetes.io/*`;
 *   - the containers that share a network namespace are the containers of ONE Pod, a StatefulSet of
 *     one replica named for the container that owns the namespace; a container that owns its own
 *     (an isolated member, the egress proxy, a store) is its own StatefulSet;
 *   - a container another of its Pod waits for is a native sidecar (an init container that keeps
 *     running), with its health as the startup probe when it is waited for healthy, so the members
 *     start after it as `depends_on: service_healthy` had them; a one-shot container is an init
 *     container;
 *   - each named volume is a PersistentVolumeClaim of the namespace; a read-only file or folder the
 *     engine writes is a Secret of its contents (the stage is given them as `file:<path>`, as the
 *     compose program is); a writable host folder is a scratch volume of the Pod (the cluster has no
 *     machine folder to share);
 *   - an env value by reference is a key of the container's `-refs` Secret, an env file is its `-env`
 *     Secret read whole: no value is ever in a Pod spec;
 *   - a memory and CPU ceiling are the container's requests and limits; capabilities, no new
 *     privileges, devices and sysctls are its security context; a health check is a probe;
 *   - inner Docker is the cluster's RuntimeClass for it (`runtimeClass`), and a pod that needs it on
 *     a cluster with none is refused with the reason;
 *   - each routed port is a port of its Pod's Service and an `HTTPRoute` on the host's Gateway, gated
 *     by the forward-auth middleware where the host's routes are gated;
 *   - egress is a default-deny NetworkPolicy and what the model allows: the namespace itself, the
 *     host's front door in, the cluster's DNS for a Pod that resolves through it, and the way out for
 *     a Pod whose container is on a network that is not internal (on Docker, the bridge that reaches
 *     out). With the egress proxy, members resolve through it and only it reaches out.
 *
 * A FIXED ADDRESS of the model (the egress proxy's `.2`, an isolated member's address) is the address
 * of that container's Service: the resolvers that name it, and every file, env file and env value
 * that names it, carry the Service's cluster IP; in the container's own files and env an address with
 * a port (`<addr>:<port>`, a socket it binds) is every address of its Pod (`0.0.0.0:<port>`). The
 * egress network's own range (`FACTORY_EGRESS_SUBNET`) has no counterpart on a cluster: it is the
 * proxy's Service alone (`<ip>/32`), the one place on it a member may reach. Those values are known
 * only once the Service exists, so the renderer takes them through `RenderValues`.
 */

/** A Kubernetes object as plain data. */
export interface KubeObject {
  apiVersion: string;
  kind: string;
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
  };
  [field: string]: unknown;
}

/** A piece of a value: literal text, or the cluster IP of a container's Service. */
export type Part = string | { serviceIp: string };

/**
 * How a value that names a Service's address is made: the program joins outputs of the Services it
 * declared, a test joins placeholders. `T` is whatever stands for such a value.
 */
export interface RenderValues<T> {
  join(parts: Part[]): T | string;
}

export interface KubePodInput {
  /** The host's id: the namespace's prefix and the `part-of` label. */
  host: string;
  model: PodModel;
  /** Secret values by name, and each file's contents as `file:<path>` (env files and read-only mounts). */
  secrets: Readonly<Record<string, string>>;
  /** The host's Gateway (`<host>-system/hq`). */
  gateway: { namespace: string; name?: string | undefined };
  /**
   * Where a gated route asks who may pass (the gateway's `/auth/verify`), and the gateway's Service the
   * sign-in callback goes to. Absent: the host's routes are not gated, as on compose.
   */
  auth?:
    | {
        url: string;
        service: { namespace: string; name: string; port: number };
      }
    | undefined;
  /** The cluster's RuntimeClass for a container that runs Docker inside (sysbox), when it has one. */
  runtimeClass?: string | undefined;
  /** Each claim's requested size. Default `10Gi`. */
  volumeSize?: string | undefined;
  /**
   * The cluster's own ranges (its Pods' and Services' CIDRs), kept out of every way out with the
   * metadata service's addresses. Absent: the metadata service's alone.
   */
  clusterRanges?: readonly string[] | undefined;
}

/** The cloud metadata service (instance credentials on EKS, GKE, AKS): never a way out. */
export const METADATA_RANGES = {
  v4: ["169.254.0.0/16"],
  v6: ["fd00:ec2::254/128", "fe80::/10"],
} as const;

/** One Pod: the container that owns the network namespace and every container that joins it, in model order. */
interface Group {
  owner: PodContainer;
  containers: PodContainer[];
}

/** The model's Pods: one per container that owns its namespace. */
export function podGroups(model: PodModel): Group[] {
  const groups: Group[] = [];
  const byName = new Map<string, Group>();
  for (const c of model.containers) {
    if (c.network.mode === "own") {
      const g = { owner: c, containers: [c] };
      groups.push(g);
      byName.set(c.name, g);
      continue;
    }
    const owner = c.network.owner;
    const g = [...byName.entries()].find(([, x]) =>
      x.containers.some((m) => m.name === owner),
    )?.[1];
    if (!g)
      throw new Error(
        `pod ${model.name}: ${c.name} joins ${owner}'s namespace, which is not declared before it`,
      );
    g.containers.push(c);
  }
  return groups;
}

/** Fixed address → the container that holds it. */
export function fixedAddresses(model: PodModel): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of model.containers)
    if (c.network.mode === "own")
      for (const a of c.network.attach)
        if (a.address !== undefined) out.set(a.address, c.name);
  return out;
}

/**
 * A network's own range → the container that stands for it on a cluster: the egress proxy on it. A
 * range with no proxy on it is refused: nothing on a cluster would carry it.
 */
function subnetHolders(model: PodModel): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of model.networks) {
    if (!n.addressing) continue;
    const proxy = model.containers.find(
      (c) =>
        c.role === "egress" &&
        c.network.mode === "own" &&
        c.network.attach.some(
          (a) => a.network === n.key && a.address !== undefined,
        ),
    );
    if (!proxy)
      throw new Error(
        `pod ${model.name}: the network ${n.key} has its own range (${n.addressing.subnet}) and no egress proxy on it, which a cluster has no counterpart for`,
      );
    out.set(n.addressing.subnet, proxy.name);
  }
  return out;
}

/** The Service of a group is named for its owner; a container's Service is its group's. */
function groupOf(groups: Group[], container: string): Group {
  const g = groups.find((x) => x.containers.some((c) => c.name === container));
  if (!g) throw new Error(`no container ${container} in the pod`);
  return g;
}

const escapeAddress = (a: string): string => a.replace(/\./g, "\\.");

/**
 * A text with every fixed address it names as parts: in the holder's own files, `<addr>:<port>` binds
 * every address of its Pod; anywhere else, the address is its Service's. A range (`a.b.c.d/n`) is its
 * holder's Service alone (`<ip>/32`).
 */
export function addressParts(
  text: string,
  addresses: ReadonlyMap<string, string>,
  self?: string,
): Part[] {
  if (addresses.size === 0) return [text];
  const alternatives = [...addresses.keys()]
    .sort((a, b) => b.length - a.length)
    .map(escapeAddress)
    .join("|");
  const re = new RegExp(`(?<![\\d.])(${alternatives})(?![\\d])(:\\d+)?`, "g");
  const parts: Part[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index;
    if (at > last) parts.push(text.slice(last, at));
    const holder = addresses.get(m[1]!)!;
    if (m[1]!.includes("/")) parts.push({ serviceIp: holder }, "/32");
    else if (holder === self && m[2]) parts.push(`0.0.0.0${m[2]}`);
    else {
      parts.push({ serviceIp: holder });
      if (m[2]) parts.push(m[2]);
    }
    last = at + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  // Adjacent literals as one string.
  return parts.reduce<Part[]>((acc, p) => {
    const prev = acc[acc.length - 1];
    if (typeof p === "string" && typeof prev === "string")
      acc[acc.length - 1] = prev + p;
    else acc.push(p);
    return acc;
  }, []);
}

/** A literal as the API reads it in env, command and args: `$(` written `$$(`, so nothing is expanded. */
const literal = (s: string): string => s.replace(/\$\(/g, "$$$$(");

/** A Secret data key from a path: its name, made safe and unique. */
function keyFor(p: string, taken: Set<string>): string {
  const base = posix.basename(p).replace(/[^-._a-zA-Z0-9]+/g, "-") || "file";
  let key = base;
  for (let i = 2; taken.has(key); i++) key = `${base}-${i}`;
  taken.add(key);
  return key;
}

const capability = (c: string): string => c.replace(/^CAP_/i, "").toUpperCase();

/** Env file contents (`NAME=value` lines, as the engine writes them), in order. */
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

const DNS_PORTS = [
  { name: "dns-udp", port: 53, protocol: "UDP" },
  { name: "dns-tcp", port: 53, protocol: "TCP" },
];

/** The ports a group's Service carries: its routed ports, its members' declared and ssh ports, the proxy's own. */
function servicePorts(
  g: Group,
  routes: PodModel["routes"],
): { name: string; port: number; protocol: string }[] {
  const tcp = new Set<number>();
  for (const c of g.containers) {
    for (const p of c.dev?.ports ?? []) tcp.add(p);
    if (c.dev?.sshPort !== undefined) tcp.add(c.dev.sshPort);
    for (const r of routes) if (r.container === c.name) tcp.add(r.port);
  }
  const out: { name: string; port: number; protocol: string }[] = [];
  if (g.containers.some((c) => c.role === "egress")) {
    out.push(...DNS_PORTS);
    for (const p of [80, 443, EGRESS_MANAGEMENT_PORT]) tcp.add(p);
  }
  for (const p of [...tcp].sort((a, b) => a - b))
    out.push({ name: `p${p}`, port: p, protocol: "TCP" });
  return out;
}

/** A group's Service is a cluster IP when it has ports (a route, an address), else headless (the StatefulSet's governor). */
function serviceOf(
  g: Group,
  model: PodModel,
  namespace: string,
  labels: Record<string, string>,
): KubeObject {
  const ports = servicePorts(g, model.routes);
  const held = [...fixedAddresses(model)].find(([, c]) => c === g.owner.name);
  if (held && ports.length === 0)
    throw new Error(
      `pod ${model.name}: ${g.owner.name} holds ${held[0]}, which another container names, and has no port for its Service to carry`,
    );
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: { name: g.owner.name, namespace, labels },
    spec: {
      selector: workloadSelector(model.name, g.owner.name),
      ...(ports.length
        ? {
            type: "ClusterIP",
            ports: ports.map((p) => ({
              name: p.name,
              port: p.port,
              targetPort: p.port,
              protocol: p.protocol,
            })),
          }
        : { clusterIP: "None" }),
    },
  };
}

/** The Services first: the program declares them before anything that names their addresses. */
export function renderServices(input: KubePodInput): KubeObject[] {
  const { model } = input;
  const namespace = podNamespace(input.host, model.name);
  const labels = podLabels(input.host, model.name);
  return podGroups(model).map((g) => serviceOf(g, model, namespace, labels));
}

interface Volumes {
  /** Pod volumes, by name. */
  pod: Map<string, Record<string, unknown>>;
  /** The container's mounts. */
  mounts: Record<string, unknown>[];
}

/**
 * Every object of the pod but its Services, in the order the program declares them: the namespace,
 * its policies, the claims, the Secrets, the workloads, the routes.
 */
export function renderWorkloads<T>(
  input: KubePodInput,
  values: RenderValues<T>,
): KubeObject[] {
  const { model, secrets } = input;
  const project = model.name;
  const namespace = podNamespace(input.host, project);
  const labels = podLabels(input.host, project);
  const groups = podGroups(model);
  const addresses = new Map([
    ...fixedAddresses(model),
    ...subnetHolders(model),
  ]);
  const text = (s: string, self?: string) =>
    values.join(addressParts(s, addresses, self));
  // An env value of a Pod spec: the same, with `$(` written so the API expands nothing.
  const envText = (s: string, self?: string) =>
    values.join(
      addressParts(s, addresses, self).map((p) =>
        typeof p === "string" ? literal(p) : p,
      ),
    );
  const out: KubeObject[] = [];

  out.push({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: namespace, labels },
  });
  out.push(...networkPolicies(input, namespace, labels, groups));

  for (const key of model.volumes)
    out.push({
      apiVersion: "v1",
      kind: "PersistentVolumeClaim",
      metadata: {
        name: dnsLabel(key, "a volume"),
        namespace,
        labels,
        // Bound when its Pod is scheduled on a cluster whose storage waits for the first consumer.
        annotations: { "pulumi.com/skipAwait": "true" },
      },
      spec: {
        accessModes: ["ReadWriteOnce"],
        resources: { requests: { storage: input.volumeSize ?? "10Gi" } },
      },
    });

  for (const g of groups) {
    const podVolumes = new Map<string, Record<string, unknown>>();
    const specs: {
      c: PodContainer;
      spec: Record<string, unknown>;
    }[] = [];
    for (const c of g.containers) {
      const { secretObjects, env, envFrom } = envOf(
        c,
        secrets,
        namespace,
        labels,
        text,
        envText,
      );
      out.push(...secretObjects);
      const vols = volumesOf(c, model, secrets, namespace, labels, text, out);
      for (const [name, v] of vols.pod) podVolumes.set(name, v);
      specs.push({
        c,
        spec: containerSpec(c, env, envFrom, vols.mounts),
      });
    }
    out.push(statefulSet(input, g, specs, podVolumes, namespace, labels, text));
  }

  if (input.auth && model.routes.some((r) => r.auth === "github")) {
    // The sign-in callback's backend is the gateway's Service in the host's namespace: the Gateway
    // API follows a reference into another namespace only when that namespace grants it.
    out.push({
      apiVersion: "gateway.networking.k8s.io/v1beta1",
      kind: "ReferenceGrant",
      metadata: {
        name: namespace,
        namespace: input.auth.service.namespace,
        labels,
      },
      spec: {
        from: [
          {
            group: "gateway.networking.k8s.io",
            kind: "HTTPRoute",
            namespace,
          },
        ],
        to: [{ group: "", kind: "Service", name: input.auth.service.name }],
      },
    });
    out.push({
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: { name: AUTH_MIDDLEWARE, namespace, labels },
      spec: {
        forwardAuth: {
          address: input.auth.url,
          trustForwardHeader: true,
          authResponseHeaders: ["X-Forwarded-User"],
        },
      },
    });
  }
  for (const r of model.routes) {
    const g = groupOf(groups, r.container);
    const gated = r.auth === "github" && input.auth !== undefined;
    const matches =
      r.match.kind === "paths"
        ? [
            ...r.match.prefixes.map((value) => ({
              path: { type: "PathPrefix", value },
            })),
            ...r.match.regexps.map((value) => ({
              path: { type: "RegularExpression", value },
            })),
          ]
        : [{ path: { type: "PathPrefix", value: "/" } }];
    const rules: Record<string, unknown>[] = [
      {
        matches,
        ...(gated
          ? {
              filters: [
                {
                  type: "ExtensionRef",
                  extensionRef: {
                    group: "traefik.io",
                    kind: "Middleware",
                    name: AUTH_MIDDLEWARE,
                  },
                },
              ],
            }
          : {}),
        backendRefs: [{ name: g.owner.name, port: r.port }],
      },
    ];
    // The sign-in callback of a gated hostname goes to the gateway itself, never through the middleware.
    if (gated && input.auth)
      rules.push({
        matches: [
          { path: { type: "PathPrefix", value: POD_AUTH_PATH_PREFIX } },
        ],
        backendRefs: [
          {
            name: input.auth.service.name,
            namespace: input.auth.service.namespace,
            port: input.auth.service.port,
          },
        ],
      });
    out.push({
      apiVersion: "gateway.networking.k8s.io/v1",
      kind: "HTTPRoute",
      metadata: {
        name: dnsLabel(`${r.container}-${r.name}`, "a route"),
        namespace,
        labels,
      },
      spec: {
        parentRefs: [
          {
            group: "gateway.networking.k8s.io",
            kind: "Gateway",
            name: input.gateway.name ?? GATEWAY_NAME,
            namespace: input.gateway.namespace,
          },
        ],
        hostnames: [r.hostname],
        rules,
      },
    });
  }
  return out;
}

/** Every object of the pod, with the Services' addresses as `values` makes them (a test's whole rendering). */
export function renderPod<T>(
  input: KubePodInput,
  values: RenderValues<T>,
): KubeObject[] {
  const [ns, ...rest] = renderWorkloads(input, values);
  return [ns!, ...renderServices(input), ...rest];
}

function envOf<T>(
  c: PodContainer,
  secrets: Readonly<Record<string, string>>,
  namespace: string,
  labels: Record<string, string>,
  text: (s: string, self?: string) => T | string,
  envText: (s: string, self?: string) => T | string,
): {
  secretObjects: KubeObject[];
  env: Record<string, unknown>[];
  envFrom: Record<string, unknown>[];
} {
  const secretObjects: KubeObject[] = [];
  // An env file's values reach the container as they are (`envFrom` expands nothing).
  const fileValues = new Map<string, T | string>();
  for (const file of c.envFiles) {
    const content = secrets[`file:${file.path}`];
    if (content === undefined)
      throw new Error(
        `the ${c.name} container reads ${file.path}, and the stage was given no contents for it`,
      );
    for (const [k, v] of parseEnvFile(content))
      fileValues.set(k, text(v, c.name));
  }
  const envFrom: Record<string, unknown>[] = [];
  if (c.envFiles.length) {
    secretObjects.push({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: envSecretName(c.name), namespace, labels },
      type: "Opaque",
      stringData: Object.fromEntries(fileValues),
    });
    envFrom.push({ secretRef: { name: envSecretName(c.name) } });
  }
  const refs: Record<string, string> = {};
  const env: Record<string, unknown>[] = [];
  for (const [name, v] of Object.entries(c.env) as [string, EnvValue][]) {
    if (typeof v === "string") {
      env.push({ name, value: envText(v, c.name) });
      continue;
    }
    const value = secrets[v.secret];
    if (value === undefined)
      throw new Error(
        `the ${c.name} container's ${name} is the secret ${v.secret}, and the stage was given no value for it`,
      );
    refs[v.secret] = value;
    env.push({
      name,
      valueFrom: {
        secretKeyRef: { name: refSecretName(c.name), key: v.secret },
      },
    });
  }
  if (Object.keys(refs).length)
    secretObjects.push({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: refSecretName(c.name), namespace, labels },
      type: "Opaque",
      stringData: refs,
    });
  return { secretObjects, env, envFrom };
}

/** A host path as a Pod volume name: stable, a DNS label. */
function hostVolumeName(p: string): string {
  const slug = p
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9]+/gi, "-")
    .toLowerCase()
    .replace(/^-+|-+$/g, "");
  return `host-${slug}`.slice(0, 63).replace(/-+$/, "");
}

function volumesOf<T>(
  c: PodContainer,
  model: PodModel,
  secrets: Readonly<Record<string, string>>,
  namespace: string,
  labels: Record<string, string>,
  text: (s: string, self?: string) => T | string,
  out: KubeObject[],
): Volumes {
  const pod = new Map<string, Record<string, unknown>>();
  const mounts: Record<string, unknown>[] = [];
  const files: Record<string, T | string> = {};
  const taken = new Set<string>();
  const filesSecret = filesSecretName(c.name);
  for (const m of c.mounts) {
    if ("volume" in m.source) {
      const claim = m.source.volume;
      if (!model.volumes.includes(claim))
        throw new Error(
          `pod ${model.name}: a mount names the volume \`${claim}\`, which the pod does not declare`,
        );
      pod.set(claim, {
        name: claim,
        persistentVolumeClaim: { claimName: claim },
      });
      mounts.push({
        name: claim,
        mountPath: m.target,
        ...(m.readOnly ? { readOnly: true } : {}),
      });
      continue;
    }
    const hostPath = m.source.hostPath;
    if (!m.readOnly) {
      // A writable host folder: the Pod's own scratch volume, shared by its containers under one name.
      const name = hostVolumeName(hostPath);
      pod.set(name, { name, emptyDir: {} });
      mounts.push({ name, mountPath: m.target });
      continue;
    }
    mounts.push(
      ...readOnlyFiles(
        m,
        hostPath,
        secrets,
        files,
        taken,
        c,
        text,
        filesSecret,
      ),
    );
  }
  if (Object.keys(files).length || mounts.some((x) => x.name === filesSecret)) {
    pod.set(filesSecret, {
      name: filesSecret,
      secret: { secretName: filesSecret },
    });
    out.push({
      apiVersion: "v1",
      kind: "Secret",
      metadata: { name: filesSecret, namespace, labels },
      type: "Opaque",
      stringData: files,
    });
  }
  // Devices: the host's character device, at the same path.
  for (const d of c.devices) {
    const name = hostVolumeName(d).replace(/^host-/, "dev-");
    pod.set(name, { name, hostPath: { path: d, type: "CharDevice" } });
    mounts.push({ name, mountPath: d });
  }
  return { pod, mounts };
}

/** A read-only host file or folder: keys of the container's files Secret, its contents as the stage was given them. */
function readOnlyFiles<T>(
  m: PodMount,
  hostPath: string,
  secrets: Readonly<Record<string, string>>,
  files: Record<string, T | string>,
  taken: Set<string>,
  c: PodContainer,
  text: (s: string, self?: string) => T | string,
  filesSecret: string,
): Record<string, unknown>[] {
  const exact = secrets[`file:${hostPath}`];
  if (exact !== undefined) {
    const key = keyFor(hostPath, taken);
    files[key] = text(exact, c.name);
    return [
      { name: filesSecret, mountPath: m.target, subPath: key, readOnly: true },
    ];
  }
  const prefix = `file:${hostPath.replace(/\/+$/, "")}/`;
  const inside = Object.keys(secrets)
    .filter((k) => k.startsWith(prefix))
    .sort();
  if (inside.length === 0 && posix.extname(hostPath) !== "")
    throw new Error(
      `the ${c.name} container reads ${hostPath}, and the stage was given no contents for it`,
    );
  // A folder: each file under it, at its path below the mount.
  return inside.map((k) => {
    const rel = k.slice(prefix.length);
    const key = keyFor(rel, taken);
    files[key] = text(secrets[k]!, c.name);
    return {
      name: filesSecret,
      mountPath: posix.join(m.target, rel),
      subPath: key,
      readOnly: true,
    };
  });
}

function probe(
  h: NonNullable<PodContainer["health"]>,
): Record<string, unknown> {
  return {
    exec: { command: ["sh", "-c", h.command] },
    periodSeconds: h.intervalSeconds,
    failureThreshold: h.retries,
  };
}

function containerSpec(
  c: PodContainer,
  env: Record<string, unknown>[],
  envFrom: Record<string, unknown>[],
  mounts: Record<string, unknown>[],
): Record<string, unknown> {
  const resources: Record<string, string> = {};
  if (c.limits.memoryMib) resources.memory = `${c.limits.memoryMib}Mi`;
  if (c.limits.cpus) resources.cpu = String(c.limits.cpus);
  return {
    name: dnsLabel(c.name, "a container"),
    image: c.image,
    imagePullPolicy:
      c.pull === "always"
        ? "Always"
        : c.pull === "never"
          ? "Never"
          : "IfNotPresent",
    ...(c.entrypoint ? { command: c.entrypoint.map(literal) } : {}),
    ...(c.command ? { args: c.command.map(literal) } : {}),
    ...(env.length ? { env } : {}),
    ...(envFrom.length ? { envFrom } : {}),
    ...(Object.keys(resources).length
      ? { resources: { requests: resources, limits: resources } }
      : {}),
    securityContext: {
      ...(c.noNewPrivileges ? { allowPrivilegeEscalation: false } : {}),
      ...(c.capabilities
        ? {
            capabilities: {
              ...(c.capabilities.drop.length
                ? { drop: c.capabilities.drop.map(capability) }
                : {}),
              ...(c.capabilities.add.length
                ? { add: c.capabilities.add.map(capability) }
                : {}),
            },
          }
        : {}),
    },
    ...(c.health && !c.oneshot ? { readinessProbe: probe(c.health) } : {}),
    ...(mounts.length ? { volumeMounts: mounts } : {}),
  };
}

function statefulSet<T>(
  input: KubePodInput,
  g: Group,
  specs: { c: PodContainer; spec: Record<string, unknown> }[],
  podVolumes: Map<string, Record<string, unknown>>,
  namespace: string,
  labels: Record<string, string>,
  text: (s: string, self?: string) => T | string,
): KubeObject {
  const { model } = input;
  const names = new Set(g.containers.map((c) => c.name));
  // Who a container of this Pod waits for, and how: a native sidecar starts first.
  const awaited = new Map<string, "started" | "healthy">();
  for (const c of g.containers)
    for (const d of c.dependsOn)
      if (names.has(d.name) && awaited.get(d.name) !== "healthy")
        awaited.set(d.name, d.until);
  const init: Record<string, unknown>[] = [];
  const main: Record<string, unknown>[] = [];
  for (const { c, spec } of specs) {
    if (c.oneshot) init.push(spec);
    else if (awaited.has(c.name)) {
      const how = awaited.get(c.name)!;
      const { readinessProbe, ...rest } = spec;
      init.push({
        ...rest,
        restartPolicy: "Always",
        ...(how === "healthy" && c.health
          ? { startupProbe: probe(c.health), readinessProbe }
          : readinessProbe
            ? { readinessProbe }
            : {}),
      });
    } else main.push(spec);
  }
  if (main.length === 0)
    throw new Error(
      `pod ${model.name}: the Pod of ${g.owner.name} has no container that keeps running`,
    );

  const needsDocker = g.containers.filter((c) => c.dev?.innerDocker);
  if (needsDocker.length && !input.runtimeClass)
    throw new Error(
      `pod ${model.name}: ${needsDocker.map((c) => c.name).join(", ")} ${needsDocker.length === 1 ? "runs" : "run"} Docker inside its container (\`features.innerDocker\`), and the cluster has no RuntimeClass for it: install sysbox on the nodes and its RuntimeClass, or turn inner Docker off in the dev-container file`,
    );

  const sysctls = Object.entries(
    Object.assign({}, ...g.containers.map((c) => c.sysctls)) as Record<
      string,
      string
    >,
  )
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, value }));
  const own = g.owner.network.mode === "own" ? g.owner.network : undefined;
  const selector = workloadSelector(model.name, g.owner.name);
  const podLabelsAll = {
    ...labels,
    ...selector,
    "app.kubernetes.io/component": g.owner.role,
  };
  return {
    apiVersion: "apps/v1",
    kind: "StatefulSet",
    metadata: { name: g.owner.name, namespace, labels: podLabelsAll },
    spec: {
      replicas: 1,
      serviceName: g.owner.name,
      selector: { matchLabels: selector },
      template: {
        metadata: { labels: podLabelsAll },
        spec: {
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          ...(needsDocker.length
            ? { runtimeClassName: input.runtimeClass }
            : {}),
          ...(own?.dns
            ? {
                dnsPolicy: "None",
                dnsConfig: { nameservers: own.dns.map((a) => text(a)) },
              }
            : {}),
          ...(sysctls.length ? { securityContext: { sysctls } } : {}),
          ...(init.length ? { initContainers: init } : {}),
          containers: main,
          ...(podVolumes.size ? { volumes: [...podVolumes.values()] } : {}),
        },
      },
    },
  };
}

/**
 * The namespace's policies: deny everything, then allow what the model says. Each Pod is named by its
 * owner (`app.kubernetes.io/name`).
 */
function networkPolicies(
  input: KubePodInput,
  namespace: string,
  labels: Record<string, string>,
  groups: Group[],
): KubeObject[] {
  const { model } = input;
  const policy = (name: string, spec: Record<string, unknown>): KubeObject => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name, namespace, labels },
    spec,
  });
  const select = (owners: string[]) => ({
    matchExpressions: [
      { key: "app.kubernetes.io/name", operator: "In", values: owners },
    ],
  });
  const out = [
    policy("default-deny", {
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
    }),
    policy("within-pod", {
      podSelector: {},
      policyTypes: ["Ingress", "Egress"],
      ingress: [{ from: [{ podSelector: {} }] }],
      egress: [{ to: [{ podSelector: {} }] }],
    }),
  ];
  const routed = [
    ...new Set(
      model.routes.map((r) => groupOf(groups, r.container).owner.name),
    ),
  ];
  if (routed.length)
    out.push(
      policy("from-front-door", {
        podSelector: select(routed),
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: [
              {
                namespaceSelector: {
                  matchLabels: {
                    "kubernetes.io/metadata.name": input.gateway.namespace,
                  },
                },
              },
            ],
          },
        ],
      }),
    );
  if (input.auth)
    // The broker's credential call and the sign-in's: every Pod of the namespace may reach the host's
    // gateway Service, its port alone, whatever `way-out` leaves out (the cluster's own ranges).
    out.push(
      policy("to-gateway", {
        podSelector: {},
        policyTypes: ["Egress"],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: {
                    "kubernetes.io/metadata.name": input.auth.service.namespace,
                  },
                },
                podSelector: {
                  matchLabels: {
                    "app.kubernetes.io/name": input.auth.service.name,
                  },
                },
              },
            ],
            ports: [{ protocol: "TCP", port: input.auth.service.port }],
          },
        ],
      }),
    );
  const clusterDns = groups
    .filter((g) => g.owner.network.mode === "own" && !g.owner.network.dns)
    .map((g) => g.owner.name);
  if (clusterDns.length)
    out.push(
      policy("cluster-dns", {
        podSelector: select(clusterDns),
        policyTypes: ["Egress"],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
                },
                podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
              },
            ],
            ports: [
              { protocol: "UDP", port: 53 },
              { protocol: "TCP", port: 53 },
            ],
          },
        ],
      }),
    );
  const internal = new Set(
    model.networks.filter((n) => n.internal).map((n) => n.key),
  );
  const out_ = groups
    .filter(
      (g) =>
        g.owner.network.mode === "own" &&
        g.owner.network.attach.some((a) => !internal.has(a.network)),
    )
    .map((g) => g.owner.name);
  if (out_.length) {
    // Never the metadata service, nor the cluster's own Pods and Services: the way out is out.
    const ranges = input.clusterRanges ?? [];
    const v6 = (r: string) => r.includes(":");
    const except4 = [...METADATA_RANGES.v4, ...ranges.filter((r) => !v6(r))];
    const except6 = [...METADATA_RANGES.v6, ...ranges.filter(v6)];
    out.push(
      policy("way-out", {
        podSelector: select(out_),
        policyTypes: ["Egress"],
        egress: [
          {
            to: [
              { ipBlock: { cidr: "0.0.0.0/0", except: except4 } },
              { ipBlock: { cidr: "::/0", except: except6 } },
            ],
          },
        ],
      }),
    );
  }
  return out;
}

/** A test's values: a Service's address is `serviceIps[container]`. */
export function fixedValues(
  serviceIps: Readonly<Record<string, string>>,
): RenderValues<string> {
  return {
    join: (parts) =>
      parts
        .map((p) => {
          if (typeof p === "string") return p;
          const ip = serviceIps[p.serviceIp];
          if (ip === undefined)
            throw new Error(`no address given for ${p.serviceIp}'s Service`);
          return ip;
        })
        .join(""),
  };
}

/** The Secrets a workload's Pod reads (env files, references, files), sorted: what its template follows. */
export function secretsOfWorkload(o: KubeObject): string[] {
  const spec = (
    o.spec as {
      template: {
        spec: {
          containers?: Record<string, unknown>[];
          initContainers?: Record<string, unknown>[];
          volumes?: Record<string, unknown>[];
        };
      };
    }
  ).template.spec;
  const names = new Set<string>();
  for (const c of [
    ...(spec.initContainers ?? []),
    ...(spec.containers ?? []),
  ]) {
    for (const f of (c.envFrom ?? []) as { secretRef?: { name: string } }[])
      if (f.secretRef) names.add(f.secretRef.name);
    for (const e of (c.env ?? []) as {
      valueFrom?: { secretKeyRef?: { name: string } };
    }[])
      if (e.valueFrom?.secretKeyRef) names.add(e.valueFrom.secretKeyRef.name);
  }
  for (const v of (spec.volumes ?? []) as { secret?: { secretName: string } }[])
    if (v.secret) names.add(v.secret.secretName);
  return [...names].sort();
}
