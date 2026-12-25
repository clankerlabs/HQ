import type * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";
import { declareHetznerHost } from "./hetzner.js";
import { HETZNER_SERVER_TYPES } from "./hetzner-sizes.js";
import type { HostCapacity } from "./capacity.js";

export type { HostCapacity, ServerSize } from "./capacity.js";
import { AWS_PROVIDER_KEY, AWS_SSH_USER, declareAwsHost } from "./aws.js";
import { awsPower } from "./aws-power.js";
import type { ServerPower } from "./power.js";
import { declareExecHost } from "./exec.js";
import { assertRuntimeBuilt } from "../../runtime/index.js";
import { declareExistingHost, EXISTING_HOST_BOOTSTRAP } from "./existing.js";
import { declareClusterHost } from "./existing-cluster.js";
import {
  declareLocalHost,
  LOCAL_ADDRESS,
  localHostCheck,
  localCapacity,
  localHostDir,
  localUser,
} from "./this-machine.js";
import { declareKindHost, kindCluster, kindDownloads } from "./kind.js";
import { KIND_NODE_IMAGE } from "./kind-pin.js";

/** The host folder on a server the engine owns. */
const SERVER_HOST_DIR = "/opt/factory";

/**
 * THE MACHINE SEAM. Everything the engine needs from "where the host's machine
 * comes from" is one of these members; no other file branches on
 * `spec.machine.provider` (`tests/no-vendor-branches.test.ts`). A new provider
 * is one object here, its own module beside it, and a row in the schema's
 * `machine.provider` enum.
 *
 * `existing` is three objects: a machine the engine does not create is the
 * one it runs on (`transport.provider: local`), a server it logs in to (`ssh`) or
 * a cluster it reaches over its API (`kube`), and what the engine may do to it differs.
 */
export interface MachineProvider {
  readonly id: HostSpec["machine"]["provider"];
  /** The cloud resources of the host program (none for a machine the owner runs). */
  declare(ctx: ProviderContext): { serverIp: pulumi.Output<string> };
  /** The server's address when the SPEC states it (a machine the owner runs); otherwise the stack's `serverIp` output. */
  staticAddress(spec: HostSpec): string | undefined;
  /** What the provider's cloud API authenticates with, as environment for the infrastructure binary. */
  credentialEnv(
    spec: HostSpec,
    get: (ref: string) => string | undefined,
  ): Record<string, string | undefined>;
  /** The login the runner uses for ssh and the converge. */
  sshUser(spec: HostSpec): string;
  /**
   * The engine owns the machine: it may install packages, write the container engine's settings and
   * restart it, set kernel settings, and prune every unused image. False for a machine someone uses
   * for other things too (this machine): the converge checks instead, and touches only what it made.
   */
  readonly ownsMachine: boolean;
  /** The folder on the host that holds Traefik's config, the route files and the compose files. */
  hostDir(spec: HostSpec): string;
  /**
   * Where Traefik's port 80 is published, when the machine decides it (`127.0.0.1:<port>` on someone's own
   * machine, so nothing answers on its other addresses); undefined: the ingress's own line stands.
   */
  webBind(spec: HostSpec): string | undefined;
  /** A script to run ahead of the converge body when no cloud-init ran on the host (the owner's own machine), else undefined. */
  firstBootScript(spec: HostSpec): string | undefined;
  /**
   * A program of the owner's hands the machine over (`exec`): the engine asks it for the machine and its address
   * before every verb that reaches the machine, `host up` makes it, `host down` gives it back.
   */
  readonly handedOver: boolean;
  /** The engine creates this machine (or a program hands it over, `exec`), so it mints the root keypair for it; false: the owner supplies the key already on their machine. */
  readonly createsServer: boolean;
  /** The engine owns this host's cloud firewall: it can say whether 22 still answers, and applies a closed firewall in two steps for a first join. */
  readonly ownsFirewall: boolean;
  /** The infrastructure provider packages the program initialises for this host (keys of `providerPins`). */
  providerKeys(spec: HostSpec): string[];
  /** What the size the spec names can hold, when this provider knows it (a spec's own `machine.capacity` wins: schema/host-requirements.ts). */
  capacity(spec: HostSpec): HostCapacity | undefined;
  /** What to say when the capacity is unknown, if this provider has something more useful than the general hint. */
  capacityHint(spec: HostSpec): string | undefined;
  /** The secret references the provider needs, with why (for the preflight report). */
  preflightSecrets(spec: HostSpec): { ref: string | undefined; why: string }[];
  /**
   * The cluster this provider makes, and the kubeconfig the engine reaches it with (in the host's
   * folder); undefined for a machine that is not a cluster, or a cluster the engine did not make (its
   * kubeconfig is the environment's).
   */
  cluster(spec: HostSpec): { kubeconfig: string; context: string } | undefined;
  /** The host runs on the machine the engine runs on (its Docker, or a cluster made in it): `host images` builds there. */
  readonly onThisMachine: boolean;
  /** Where an image built on this machine is loaded so the host can run it, when building is not enough (a kind cluster's node). */
  imageLoad(spec: HostSpec): { kind: string; cluster: string } | undefined;
  /** What the provider itself downloads on the machine the engine runs on (`hq egress hosts`). */
  downloads(spec: HostSpec): { url: string; why: string }[];
  /** The images the provider itself pulls (`hq egress hosts`). */
  images(spec: HostSpec): { ref: string; why: string }[];
  /**
   * Everything in the spec the cloud bills this host's machine by (host/cost.ts): the place it runs and
   * the size it names (`<place>/<size>`, the key of `budget.hourlyUsd`), and the disk when the cloud
   * bills it apart from the size (the key of `budget.diskUsdPerGbMonth` is the place); `none` when the
   * engine creates no machine; `unknown` with the reason when it creates one it cannot describe.
   */
  billing(spec: HostSpec): MachineBilling;
  /**
   * The server's power, where a server that stops itself ends its bill and can be started again
   * (host/power.ts, `sync.sleep.stopServer`); absent where a stopped server is still billed, or is not the engine's.
   */
  power?(spec: HostSpec): ServerPower;
}

type MachineBilling =
  | {
      kind: "rate";
      /** Where the machine runs, as the cloud names it (a Hetzner location, an AWS region). */
      place: string;
      /** The machine size, as the cloud names it. */
      size: string;
      /** The disk the cloud bills per GB-month apart from the size, when it does. */
      diskGb?: number;
    }
  | { kind: "none"; reason: string }
  | { kind: "unknown"; reason: string };

const NOTHING_BILLED: MachineBilling = {
  kind: "none",
  reason:
    "the engine creates no machine for this host: what the machine costs is the owner's, outside the engine",
};

/** A provider that fetches nothing and makes no cluster. */
const NO_CLUSTER = {
  cluster: () => undefined,
  imageLoad: () => undefined,
  downloads: () => [],
  images: () => [],
} as const;

const hetzner: MachineProvider = {
  ...NO_CLUSTER,
  onThisMachine: false,
  id: "hetzner",
  declare: (ctx) => declareHetznerHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: (spec, get) =>
    spec.machine.hetzner
      ? { HCLOUD_TOKEN: get(spec.machine.hetzner.tokenFrom) }
      : {},
  sshUser: () => "root",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => ["hcloud"],
  capacity: (spec) => {
    const type = spec.machine.hetzner?.serverType;
    const size = type ? HETZNER_SERVER_TYPES[type] : undefined;
    return size ? { size, label: `\`${type}\`` } : undefined;
  },
  capacityHint: (spec) =>
    spec.machine.hetzner
      ? `hostRequirements cannot be verified: host \`${spec.id}\`'s server type \`${spec.machine.hetzner.serverType}\` is not in the engine's table (providers/machine/hetzner-sizes.ts) — add it, or state \`machine.capacity\``
      : undefined,
  firstBootScript: () => undefined,
  createsServer: true,
  handedOver: false,
  ownsFirewall: true,
  preflightSecrets: (spec) => [
    {
      ref: spec.machine.hetzner?.tokenFrom,
      why: "creates the host server, firewall and SSH key (hcloud provider)",
    },
  ],
  billing: (spec) =>
    spec.machine.hetzner
      ? {
          // The server type's price carries its disk.
          kind: "rate",
          place: spec.machine.hetzner.location,
          size: spec.machine.hetzner.serverType,
        }
      : { kind: "unknown", reason: "the spec has no `machine.hetzner` block" },
};

const aws: MachineProvider = {
  ...NO_CLUSTER,
  onThisMachine: false,
  id: "aws",
  declare: (ctx) => declareAwsHost(ctx),
  power: (spec) => awsPower(spec),
  staticAddress: () => undefined,
  credentialEnv: (spec, get) => {
    const a = spec.machine.aws;
    if (!a) return {};
    return {
      AWS_REGION: a.region,
      AWS_DEFAULT_REGION: a.region,
      // Stored keys when the spec names them; otherwise whatever the
      // environment already provides (a role, a profile) is left alone.
      ...(a.credentialsFrom
        ? {
            AWS_ACCESS_KEY_ID: get(a.credentialsFrom.accessKeyId),
            AWS_SECRET_ACCESS_KEY: get(a.credentialsFrom.secretAccessKey),
          }
        : {}),
    };
  },
  sshUser: () => AWS_SSH_USER,
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => [AWS_PROVIDER_KEY],
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: () => undefined,
  createsServer: true,
  handedOver: false,
  ownsFirewall: true,
  preflightSecrets: (spec) => {
    const c = spec.machine.aws?.credentialsFrom;
    return c
      ? [
          {
            ref: c.accessKeyId,
            why: "creates the instance, its firewall and its address",
          },
          {
            ref: c.secretAccessKey,
            why: "creates the instance, its firewall and its address",
          },
        ]
      : [];
  },
  billing: (spec) =>
    spec.machine.aws
      ? {
          // The root volume is billed per GB-month apart from the instance type.
          kind: "rate",
          place: spec.machine.aws.region,
          size: spec.machine.aws.instanceType,
          diskGb: spec.machine.aws.diskGb,
        }
      : { kind: "unknown", reason: "the spec has no `machine.aws` block" },
};

/** `machine.provider: existing` over `ssh`: a server the owner already runs, on any cloud (providers/machine/existing.ts). */
const existingServer: MachineProvider = {
  ...NO_CLUSTER,
  onThisMachine: false,
  id: "existing",
  declare: (ctx) => declareExistingHost(ctx),
  staticAddress: (spec) => spec.transport.ssh!.address,
  credentialEnv: () => ({}),
  sshUser: (spec) => spec.transport.ssh?.user ?? "root",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => [],
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: () => EXISTING_HOST_BOOTSTRAP,
  createsServer: false,
  handedOver: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
  billing: () => NOTHING_BILLED,
};

/**
 * `machine.provider: existing` over `kube` — a cluster the owner already has (providers/machine/existing-cluster.ts).
 * Nothing is created and nothing sits on a machine, so there is no firewall, no key, no capacity and no bill of
 * the engine's: the cluster is reached with the kubeconfig of the environment, never one the engine writes.
 */
const existingCluster: MachineProvider = {
  ...NO_CLUSTER,
  onThisMachine: false,
  id: "existing",
  declare: (ctx) => declareClusterHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: () => ({}),
  // Nobody logs in: the cluster is reached over its API.
  sshUser: () => "",
  ownsMachine: false,
  hostDir: (spec) => localHostDir(spec),
  webBind: () => undefined,
  providerKeys: () => [],
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: () => undefined,
  createsServer: false,
  handedOver: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
  billing: () => NOTHING_BILLED,
};

/**
 * `machine.provider: exec` — a program of the owner's hands the machine over (providers/machine/exec.ts).
 * The engine logs in to it as it does to a server it was given the address of; the machine's address comes
 * from the program's `acquire` and `resolve`, so none is in the spec. It mints the host's key pair (the
 * program is handed the public half) and creates no cloud resource and no firewall of its own.
 */
const exec: MachineProvider = {
  ...NO_CLUSTER,
  onThisMachine: false,
  id: "exec",
  declare: (ctx) => declareExecHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: () => ({}),
  sshUser: (spec) => spec.transport.ssh?.user ?? "root",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => [],
  firstBootScript: () => EXISTING_HOST_BOOTSTRAP,
  capacity: () => undefined,
  capacityHint: () => undefined,
  createsServer: true,
  handedOver: true,
  ownsFirewall: false,
  preflightSecrets: (spec) =>
    Object.entries(spec.machine.exec?.env ?? {}).map(([name, ref]) => ({
      ref,
      why: `read by the program behind \`machine.exec\` as ${name}`,
    })),
  billing: () => ({
    kind: "unknown",
    reason:
      "the program behind `machine.exec` chooses the machine itself (`machine.exec.settings`), so the engine cannot name what is billed",
  }),
};

/** `machine.provider: existing` over `transport.provider: local` — the machine the engine runs on (providers/machine/this-machine.ts). */
const thisMachine: MachineProvider = {
  ...NO_CLUSTER,
  onThisMachine: true,
  id: "existing",
  declare: (ctx) => declareLocalHost(ctx),
  staticAddress: () => LOCAL_ADDRESS,
  credentialEnv: () => ({}),
  sshUser: (spec) => localUser(spec),
  ownsMachine: false,
  hostDir: (spec) => localHostDir(spec),
  webBind: (spec) => `${LOCAL_ADDRESS}:${spec.transport.local?.port ?? 80}`,
  providerKeys: () => [],
  capacity: () => localCapacity(),
  capacityHint: () => undefined,
  firstBootScript: (spec) => localHostCheck(spec.containerEngine),
  createsServer: false,
  handedOver: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
  billing: () => NOTHING_BILLED,
};

/** `machine.provider: kind` — a kind cluster the engine makes on the machine it runs on (providers/machine/kind.ts). */
const kind: MachineProvider = {
  id: "kind",
  declare: (ctx) => declareKindHost(ctx),
  staticAddress: () => LOCAL_ADDRESS,
  credentialEnv: () => ({}),
  sshUser: (spec) => localUser(spec),
  ownsMachine: false,
  hostDir: (spec) => localHostDir(spec),
  webBind: (spec) => `${LOCAL_ADDRESS}:${kindCluster(spec).port}`,
  providerKeys: () => ["command"],
  capacity: () => localCapacity(),
  capacityHint: () => undefined,
  firstBootScript: () => undefined,
  createsServer: false,
  handedOver: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
  onThisMachine: true,
  cluster: (spec) => {
    const c = kindCluster(spec);
    return { kubeconfig: c.kubeconfig, context: c.context };
  },
  imageLoad: (spec) => {
    const c = kindCluster(spec);
    return { kind: c.binary, cluster: c.name };
  },
  downloads: () => kindDownloads(),
  images: () => [{ ref: KIND_NODE_IMAGE, why: "the kind cluster's node" }],
  billing: () => NOTHING_BILLED,
};

const SERVERS: Record<
  Exclude<HostSpec["machine"]["provider"], "existing">,
  MachineProvider
> = {
  kind,
  hetzner,
  aws,
  exec,
};

export function machineProvider(spec: HostSpec): MachineProvider {
  assertRuntimeBuilt(spec);
  const id = spec.machine.provider;
  if (id !== "existing") return SERVERS[id];
  const transport = spec.transport.provider;
  switch (transport) {
    case "kube":
      return existingCluster;
    case "local":
      return thisMachine;
    case "ssh":
      return existingServer;
    default: {
      // A transport added to the schema is decided here, not treated as an ssh server.
      const unreachable: never = transport;
      throw new Error(
        `host ${spec.id}: no machine for an existing host reached over ${String(unreachable)}`,
      );
    }
  }
}
