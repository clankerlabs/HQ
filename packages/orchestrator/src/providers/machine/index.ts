import type * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";
import { declareHetznerHost } from "./hetzner.js";
import { HETZNER_SERVER_TYPES } from "./hetzner-sizes.js";
import type { HostCapacity } from "./capacity.js";

export type { HostCapacity, ServerSize } from "./capacity.js";
import { AWS_SSH_USER, declareAwsHost } from "./aws.js";
import { awsPower } from "./aws-power.js";
import type { ServerPower } from "./power.js";
import {
  declareHandedOverHost,
  execAcquire,
  execDoctor,
  execList,
  execRelease,
  execResolve,
} from "./exec.js";
import type { HandOver } from "./hand-over.js";
import {
  terraformAcquire,
  terraformDoctor,
  terraformList,
  terraformRelease,
  terraformResolve,
} from "../terraform.js";
import { assertRuntimeBuilt } from "../../runtime/index.js";
import { declareExistingHost, EXISTING_HOST_BOOTSTRAP } from "./existing.js";
import {
  declareLocalHost,
  LOCAL_ADDRESS,
  localHostCheck,
  localCapacity,
  localHostDir,
  localUser,
} from "./this-machine.js";

/** The host folder on a server the engine owns. */
const SERVER_HOST_DIR = "/opt/factory";

/**
 * THE MACHINE SEAM. Everything the engine needs from "where the host's machine
 * comes from" is one of these members; no other file branches on
 * `spec.machine.provider` (`tests/no-vendor-branches.test.ts`). A new provider
 * is one object here, its own module beside it, and a row in the schema's
 * `machine.provider` enum.
 *
 * `existing` is two objects: a machine the engine does not create is the
 * one it runs on (`transport.provider: local`) or a server it logs in to (`ssh`), and what the engine may do to it differs.
 * `terraform` is two for the same reason: a folder the engine applies, or one it only reads.
 */
export interface MachineProvider {
  readonly id: HostSpec["machine"]["provider"];
  /** The cloud resources of the host program (none for a machine the owner runs). */
  declare(ctx: ProviderContext): { serverIp: pulumi.Output<string> };
  /** The server's address when the SPEC states it (a machine the owner runs); otherwise the stack's `serverIp` output. */
  staticAddress(spec: HostSpec): string | undefined;
  /** What the provider's cloud API authenticates with, as environment for the Pulumi CLI. */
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
   * Something of the owner's hands the machine over (a program, `exec`; a Terraform folder, `terraform`): the
   * engine asks it for the machine and its address before every verb that reaches the machine. Absent where the
   * engine's own stack, or the spec, says where the machine is.
   */
  readonly handOver?: HandOver;
  /** The engine creates this machine (or has a program or a Terraform folder make it), so it mints the root keypair for it; false: the owner supplies the key already on their machine. */
  readonly createsServer: boolean;
  /** The engine owns this host's cloud firewall: it can say whether 22 still answers, and applies a closed firewall in two steps for a first join. */
  readonly ownsFirewall: boolean;
  /** What the size the spec names can hold, when this provider knows it (a spec's own `machine.capacity` wins: schema/host-requirements.ts). */
  capacity(spec: HostSpec): HostCapacity | undefined;
  /** What to say when the capacity is unknown, if this provider has something more useful than the general hint. */
  capacityHint(spec: HostSpec): string | undefined;
  /** The secret references the provider needs, with why (for the preflight report). */
  preflightSecrets(spec: HostSpec): { ref: string | undefined; why: string }[];
  /** The host runs on the machine the engine runs on (its Docker): `host images` builds there. */
  readonly onThisMachine: boolean;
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

const hetzner: MachineProvider = {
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
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: () => undefined,
  createsServer: true,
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
  onThisMachine: false,
  id: "existing",
  declare: (ctx) => declareExistingHost(ctx),
  staticAddress: (spec) => spec.transport.ssh!.address,
  credentialEnv: () => ({}),
  sshUser: (spec) => spec.transport.ssh?.user ?? "root",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: () => EXISTING_HOST_BOOTSTRAP,
  createsServer: false,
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
  onThisMachine: false,
  id: "exec",
  declare: (ctx) => declareHandedOverHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: () => ({}),
  sshUser: (spec) => spec.transport.ssh?.user ?? "root",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  firstBootScript: () => EXISTING_HOST_BOOTSTRAP,
  capacity: () => undefined,
  capacityHint: () => undefined,
  createsServer: true,
  handOver: {
    holder: "the program behind machine.exec",
    whenNone: "`host up` makes it",
    doctor: execDoctor,
    acquire: execAcquire,
    resolve: (ctx) => execResolve(ctx),
    list: execList,
    release: execRelease,
    withoutEnv: (spec) => ({
      ...spec,
      machine: {
        ...spec.machine,
        ...(spec.machine.exec
          ? { exec: { ...spec.machine.exec, env: {} } }
          : {}),
      },
    }),
  },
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

/** What both Terraform machines share (providers/terraform.ts): an address from the folder's state, no resource of the engine's. */
const terraformFolder = {
  onThisMachine: false,
  id: "terraform",
  declare: (ctx) => declareHandedOverHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: () => ({}),
  sshUser: (spec) => spec.transport.ssh?.user ?? "root",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  firstBootScript: () => EXISTING_HOST_BOOTSTRAP,
  capacity: () => undefined,
  capacityHint: () => undefined,
  ownsFirewall: false,
  preflightSecrets: () => [],
  billing: () => ({
    kind: "unknown",
    reason:
      "the Terraform folder (`machine.terraform.folder`) chooses the machine itself, so the engine cannot name what is billed",
  }),
} satisfies Omit<MachineProvider, "createsServer">;

const terraformHandOver: Omit<HandOver, "whenNone"> = {
  holder: "the Terraform folder of machine.terraform.folder",
  doctor: terraformDoctor,
  acquire: terraformAcquire,
  resolve: terraformResolve,
  list: terraformList,
  release: terraformRelease,
  withoutEnv: (spec) => ({
    ...spec,
    terraform: Object.fromEntries(
      Object.entries(spec.terraform).map(([n, f]) => [n, { ...f, env: {} }]),
    ),
  }),
};

/** `machine.provider: terraform` with `apply: true`: `host up` applies the folder, with a key pair HQ mints, and `host down` destroys it. */
const terraformApplied: MachineProvider = {
  ...terraformFolder,
  createsServer: true,
  handOver: { ...terraformHandOver, whenNone: "`host up` makes it" },
};

/** `machine.provider: terraform` as it is by default: HQ reads the address and otherwise treats the server as one the owner already runs. */
const terraformRead: MachineProvider = {
  ...terraformFolder,
  createsServer: false,
  handOver: {
    ...terraformHandOver,
    whenNone: "run `terraform apply` in it first",
  },
};

/** `machine.provider: existing` over `transport.provider: local` — the machine the engine runs on (providers/machine/this-machine.ts). */
const thisMachine: MachineProvider = {
  onThisMachine: true,
  id: "existing",
  declare: (ctx) => declareLocalHost(ctx),
  staticAddress: () => LOCAL_ADDRESS,
  credentialEnv: () => ({}),
  sshUser: (spec) => localUser(spec),
  ownsMachine: false,
  hostDir: (spec) => localHostDir(spec),
  webBind: (spec) => `${LOCAL_ADDRESS}:${spec.transport.local?.port ?? 80}`,
  capacity: () => localCapacity(),
  capacityHint: () => undefined,
  firstBootScript: (spec) => localHostCheck(spec.containerEngine),
  createsServer: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
  billing: () => NOTHING_BILLED,
};

const SERVERS: Record<
  Exclude<HostSpec["machine"]["provider"], "existing" | "terraform">,
  MachineProvider
> = {
  hetzner,
  aws,
  exec,
};

export function machineProvider(spec: HostSpec): MachineProvider {
  assertRuntimeBuilt(spec);
  const id = spec.machine.provider;
  if (id === "terraform")
    return spec.machine.terraform?.apply ? terraformApplied : terraformRead;
  if (id !== "existing") return SERVERS[id];
  const transport = spec.transport.provider;
  switch (transport) {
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
