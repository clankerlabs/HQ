import * as path from "node:path";
import * as command from "@pulumi/command";
import * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";
import {
  KIND_ASSETS,
  KIND_NODE_IMAGE,
  KIND_VERSION,
  type KindArch,
} from "./kind-pin.js";
import { LOCAL_ADDRESS, localHostDir } from "./this-machine.js";

/**
 * `machine.provider: kind` — the host is a kind cluster the engine makes on the machine it runs on,
 * reached over the cluster's API (`transport.provider: kube`), with pods run by `runtime: kubernetes`.
 * On a laptop, or in a sandbox with Docker, it gives the same pods a cloud cluster gives, and it is the
 * cluster CI runs against.
 *
 * Two resources of the host's own stack, both Command resources run on this machine (kind is a CLI and
 * no provider declares a kind cluster; creating one is kind's own command):
 *
 *   - `kind-<version>`: the kind binary from its release, checked against the pinned SHA-256
 *     (`kind-pin.ts`), kept in the host's folder. Another version is another resource: the new one is
 *     fetched, then the old one removed.
 *   - `<cluster>` (`hq-<host id>`): the cluster, made with the pinned node image when none of that name
 *     exists, its kubeconfig written to the host's folder (never `~/.kube/config`), its web port
 *     published on this machine's loopback alone. A cluster that already runs another node image or
 *     another port is refused with what to do, never made again behind the owner's back: making it
 *     again would drop every pod on it. Removing the stage (`host down`) deletes the cluster.
 *
 * The machine is someone's own, as on the `docker` profile: the engine checks Docker and installs
 * nothing, and writes nothing outside the host's folder but the cluster's containers.
 */

/** The cluster's name, as kind and Docker show it: `hq-<host id>`. */
function kindClusterName(spec: Pick<HostSpec, "id">): string {
  return `hq-${spec.id}`;
}

/** The port on the cluster's node that the host's web answers on (its ingress listens there). */
const KIND_NODE_WEB_PORT = 80;

/** The label kind's own guides use for the node an ingress controller runs on: the one with the web port. */
const KIND_INGRESS_NODE_LABEL = { "ingress-ready": "true" } as const;

export interface KindCluster {
  /** `hq-<id>`. */
  name: string;
  /** The kubeconfig context kind writes: `kind-<name>`. */
  context: string;
  /** The kubeconfig file, in the host's folder. */
  kubeconfig: string;
  /** Where the binary is kept, in the host's folder. */
  binary: string;
  /** The loopback port the host's web answers on. */
  port: number;
  /** The node image, by digest. */
  nodeImage: string;
}

export function kindCluster(
  spec: HostSpec,
  hostDir: string = localHostDir(spec),
): KindCluster {
  const name = kindClusterName(spec);
  return {
    name,
    context: `kind-${name}`,
    kubeconfig: path.join(hostDir, "kubeconfig"),
    binary: path.join(hostDir, "bin", `kind-${KIND_VERSION}`),
    port: spec.machine.kind?.port ?? 80,
    nodeImage: KIND_NODE_IMAGE,
  };
}

/** The cluster a host spec makes on this machine, when it is a kind host (`machine.provider: kind`); else undefined. */
export function kindClusterOf(spec: HostSpec): KindCluster | undefined {
  return spec.machine.provider === "kind" ? kindCluster(spec) : undefined;
}

/** The container Docker runs the cluster's one node in, as kind names it. */
export const kindNodeContainer = (c: Pick<KindCluster, "name">): string =>
  `${c.name}-control-plane`;

/**
 * kind's cluster file. JSON, which is YAML, so nothing renders it twice: one control-plane node labelled
 * for the ingress, its web port published on 127.0.0.1 alone, and the API server on the loopback.
 */
export function kindConfig(c: Pick<KindCluster, "name" | "port">): string {
  return `${JSON.stringify(
    {
      kind: "Cluster",
      apiVersion: "kind.x-k8s.io/v1alpha4",
      name: c.name,
      networking: { apiServerAddress: LOCAL_ADDRESS },
      nodes: [
        {
          role: "control-plane",
          labels: { ...KIND_INGRESS_NODE_LABEL },
          extraPortMappings: [
            {
              containerPort: KIND_NODE_WEB_PORT,
              hostPort: c.port,
              listenAddress: LOCAL_ADDRESS,
              protocol: "TCP",
            },
          ],
        },
      ],
    },
    null,
    2,
  )}\n`;
}

/** The architecture of the machine the engine runs on, as kind names its assets. */
export function kindArch(arch: string = process.arch): KindArch {
  if (arch === "x64") return "amd64";
  if (arch === "arm64") return "arm64";
  throw new Error(
    `kind publishes a binary for amd64 and arm64, and this machine is ${arch}`,
  );
}

/** Fetches the binary, checks it, and puts it in place; nothing is left behind when the check fails. */
export const KIND_BINARY_CREATE = `set -eu
if [ -x "$KIND" ] && echo "$SHA256  $KIND" | sha256sum -c --status; then exit 0; fi
mkdir -p "$(dirname "$KIND")"
curl -fsSL --retry 3 -o "$KIND.next" "$URL"
if ! echo "$SHA256  $KIND.next" | sha256sum -c --status; then
  rm -f "$KIND.next"
  echo "the kind binary from $URL does not have the pinned SHA-256 $SHA256: nothing was installed" >&2
  exit 1
fi
chmod 0755 "$KIND.next"
mv -f "$KIND.next" "$KIND"
`;

export const KIND_BINARY_DELETE = `rm -f "$KIND"`;

/**
 * Makes the cluster when none of its name exists; otherwise checks it is the cluster this spec makes
 * (the node image and the published port) and writes its kubeconfig again.
 */
export const KIND_CLUSTER_CREATE = `set -eu
if ! docker info >/dev/null 2>&1; then
  echo "kind makes its cluster in Docker, and \\\`docker info\\\` fails for $(id -un): start the container engine, and make this user able to use it (the \\\`docker\\\` group)" >&2
  exit 1
fi
cgroup=$(docker info -f '{{.CgroupVersion}}' 2>/dev/null || true)
if [ "$cgroup" != 2 ]; then
  echo "the kind node's kubelet runs only on cgroup v2, and this machine's Docker reports cgroup \${cgroup:-version unknown}: use a machine whose kernel mounts cgroup v2 (the default of every current Linux distribution), or \\\`--profile docker\\\` here" >&2
  exit 1
fi
if "$KIND" get clusters 2>/dev/null | grep -qx "$NAME"; then
  have=$(docker inspect -f '{{.Config.Image}}' "$NAME-control-plane" 2>/dev/null || true)
  port=$(docker port "$NAME-control-plane" ${KIND_NODE_WEB_PORT}/tcp 2>/dev/null | head -n 1 || true)
  if [ "$have" != "$IMAGE" ] || [ "$port" != "$WEB" ]; then
    echo "the kind cluster $NAME runs \${have:-an unknown node image} on \${port:-no web port}, and host $HOST makes it with $IMAGE on $WEB: \\\`hq host down --host $HOST\\\` deletes it, and every pod on it, then \\\`hq host up --host $HOST\\\` makes it again" >&2
    exit 1
  fi
  "$KIND" export kubeconfig --name "$NAME" --kubeconfig "$KUBECONFIG"
  exit 0
fi
mkdir -p "$(dirname "$KUBECONFIG")"
"$KIND" create cluster --name "$NAME" --image "$IMAGE" --kubeconfig "$KUBECONFIG" --wait 5m --config -
`;

export const KIND_CLUSTER_DELETE = `set -eu
"$KIND" delete cluster --name "$NAME" --kubeconfig "$KUBECONFIG"
rm -f "$KUBECONFIG"
`;

/** The logical names the host's stack holds for a kind machine: a preview of `host down` names them. */
export function kindResourceNames(spec: HostSpec): string[] {
  return [`kind-${KIND_VERSION}`, kindClusterName(spec)];
}

/** The binary and the cluster, as resources of the host's stack. */
export function declareKindHost(
  ctx: ProviderContext,
  opts: { hostDir?: string; arch?: string } = {},
): { serverIp: pulumi.Output<string> } {
  const spec = ctx.spec;
  if (spec.machine.provider !== "kind" || spec.transport.provider !== "kube")
    throw new Error(
      "declareKindHost needs `machine.provider: kind` and `transport.provider: kube`",
    );
  const c = kindCluster(spec, opts.hostDir);
  const asset = KIND_ASSETS[kindArch(opts.arch)];
  const [binaryName, clusterName] = kindResourceNames(spec) as [string, string];
  const binary = new command.local.Command(binaryName, {
    create: KIND_BINARY_CREATE,
    delete: KIND_BINARY_DELETE,
    environment: { KIND: c.binary, URL: asset.url, SHA256: asset.sha256 },
  });
  new command.local.Command(
    clusterName,
    {
      create: KIND_CLUSTER_CREATE,
      delete: KIND_CLUSTER_DELETE,
      environment: {
        KIND: c.binary,
        NAME: c.name,
        HOST: spec.id,
        IMAGE: c.nodeImage,
        WEB: `${LOCAL_ADDRESS}:${c.port}`,
        KUBECONFIG: c.kubeconfig,
      },
      stdin: kindConfig(c),
    },
    { dependsOn: [binary] },
  );
  return { serverIp: pulumi.output(LOCAL_ADDRESS) };
}

/** What a kind host fetches: the binary, and the node image. */
export function kindDownloads(arch?: string): { url: string; why: string }[] {
  const archs: KindArch[] = arch
    ? [kindArch(arch)]
    : (Object.keys(KIND_ASSETS) as KindArch[]);
  return archs.map((a) => ({
    url: KIND_ASSETS[a].url,
    why: `the kind binary (${KIND_VERSION}, ${a}) the host's cluster is made with`,
  }));
}
