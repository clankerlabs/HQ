import type * as pulumi from "@pulumi/pulumi";
import type { HostSpec } from "../../schema/host.js";
import type { ProviderContext } from "../context.js";
import { declareHetznerHost } from "./hetzner.js";
import { HETZNER_SERVER_TYPES } from "./hetzner-sizes.js";
import type { HostCapacity } from "./capacity.js";

export type { HostCapacity, ServerSize } from "./capacity.js";
import { AWS_PROVIDER_KEY, AWS_SSH_USER, declareAwsHost } from "./aws.js";
import {
  customEnv,
  customSecretRefs,
  declareCustomCompute,
} from "../custom.js";
import {
  declareExistingHost,
  EXISTING_HOST_BOOTSTRAP,
} from "./existing-host.js";
import {
  declareLocalHost,
  LOCAL_ADDRESS,
  LOCAL_HOST_CHECK,
  localCapacity,
  localHostDir,
  localUser,
} from "./local.js";

/** The host folder on a server the engine owns. */
const SERVER_HOST_DIR = "/opt/factory";

/**
 * THE COMPUTE SEAM. Everything the engine needs from "where the host's VM
 * comes from" is one of these members; no other file branches on
 * `spec.compute.provider` (`tests/no-vendor-branches.test.ts`). A new provider
 * is one object here, its own module beside it, and a row in the schema's
 * `compute.provider` enum.
 */
export interface ComputeProvider {
  readonly id: HostSpec["compute"]["provider"];
  /** The cloud resources of the host program (none for a VM the owner runs). */
  declare(ctx: ProviderContext): { serverIp: pulumi.Output<string> };
  /** The server's address when the SPEC states it (a VM the owner runs); otherwise the stack's `serverIp` output. */
  staticAddress(spec: HostSpec): string | undefined;
  /** What the provider's cloud API authenticates with, as environment for the infrastructure binary. */
  credentialEnv(
    spec: HostSpec,
    get: (ref: string) => string | undefined,
  ): Record<string, string | undefined>;
  /** The login the runner uses for ssh and the converge. */
  sshUser(spec: HostSpec): string;
  /**
   * How the engine reaches the host: `ssh` to a server, or `local` when the host is the machine the
   * engine runs on (host/local-runner.ts: no key pair, no host key, no network).
   */
  readonly transport: "ssh" | "local";
  /**
   * The engine owns the machine: it may install packages, write the container engine's settings and
   * restart it, set kernel settings, and prune every unused image. False for a machine someone uses
   * for other things too (`local`): the converge checks instead, and touches only what it made.
   */
  readonly ownsMachine: boolean;
  /** The folder on the host that holds Traefik's config, the route files and the compose files. */
  hostDir(spec: HostSpec): string;
  /**
   * Where Traefik's port 80 is published, when the machine decides it (`127.0.0.1:<port>` on someone's own
   * machine, so nothing answers on its other addresses); undefined: the ingress's own line stands.
   */
  webBind(spec: HostSpec): string | undefined;
  /** A script to run ahead of the converge body when no cloud-init ran on the host (the owner's own VM), else undefined. */
  readonly firstBootScript: string | undefined;
  /** The engine creates this VM, so it mints the root keypair for it; false: the owner supplies the key already on their VM. */
  readonly createsServer: boolean;
  /** The engine owns this host's cloud firewall: it can say whether 22 still answers, and applies a closed firewall in two steps for a first join. */
  readonly ownsFirewall: boolean;
  /** The infrastructure provider packages the program initialises for this host (keys of `providerPins`). */
  providerKeys(spec: HostSpec): string[];
  /** What the size the spec names can hold, when this provider knows it (a spec's own `compute.capacity` wins: schema/host-requirements.ts). */
  capacity(spec: HostSpec): HostCapacity | undefined;
  /** What to say when the capacity is unknown, if this provider has something more useful than the general hint. */
  capacityHint(spec: HostSpec): string | undefined;
  /** The secret references the provider needs, with why (for the preflight report). */
  preflightSecrets(spec: HostSpec): { ref: string | undefined; why: string }[];
}

const hetzner: ComputeProvider = {
  id: "hetzner",
  declare: (ctx) => declareHetznerHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: (spec, get) =>
    spec.compute.hetzner
      ? { HCLOUD_TOKEN: get(spec.compute.hetzner.tokenFrom) }
      : {},
  sshUser: () => "root",
  transport: "ssh",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => ["hcloud"],
  capacity: (spec) => {
    const type = spec.compute.hetzner?.serverType;
    const size = type ? HETZNER_SERVER_TYPES[type] : undefined;
    return size ? { size, label: `\`${type}\`` } : undefined;
  },
  capacityHint: (spec) =>
    spec.compute.hetzner
      ? `hostRequirements cannot be verified: host \`${spec.id}\`'s server type \`${spec.compute.hetzner.serverType}\` is not in the engine's table (providers/compute/hetzner-sizes.ts) — add it, or state \`compute.capacity\``
      : undefined,
  firstBootScript: undefined,
  createsServer: true,
  ownsFirewall: true,
  preflightSecrets: (spec) => [
    {
      ref: spec.compute.hetzner?.tokenFrom,
      why: "creates the host server, firewall and SSH key (hcloud provider)",
    },
  ],
};

const aws: ComputeProvider = {
  id: "aws",
  declare: (ctx) => declareAwsHost(ctx),
  staticAddress: () => undefined,
  credentialEnv: (spec, get) => {
    const a = spec.compute.aws;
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
  transport: "ssh",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => [AWS_PROVIDER_KEY],
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: undefined,
  createsServer: true,
  ownsFirewall: true,
  preflightSecrets: (spec) => {
    const c = spec.compute.aws?.credentialsFrom;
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
};

const existingHost: ComputeProvider = {
  id: "existing-host",
  declare: (ctx) => declareExistingHost(ctx),
  staticAddress: (spec) => spec.compute.existingHost!.address,
  credentialEnv: () => ({}),
  sshUser: (spec) => spec.compute.existingHost!.sshUser,
  transport: "ssh",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: () => [],
  capacity: () => undefined,
  capacityHint: () => undefined,
  firstBootScript: EXISTING_HOST_BOOTSTRAP,
  createsServer: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
};

/** `compute.provider: custom` — the owner's own module declares the server (providers/custom.ts). */
const custom: ComputeProvider = {
  id: "custom",
  declare: (ctx) => declareCustomCompute(ctx),
  staticAddress: () => undefined,
  credentialEnv: (spec, get) => customEnv(spec.compute.custom?.env ?? {}, get),
  sshUser: (spec) => spec.compute.custom?.sshUser ?? "root",
  transport: "ssh",
  ownsMachine: true,
  hostDir: () => SERVER_HOST_DIR,
  webBind: () => undefined,
  providerKeys: (spec) => Object.keys(spec.providers),
  firstBootScript: undefined,
  capacity: () => undefined,
  capacityHint: () => undefined,
  createsServer: true,
  ownsFirewall: true,
  preflightSecrets: (spec) =>
    customSecretRefs(
      spec.compute.custom?.env ?? {},
      "creates the server through your own provider module",
    ),
};

/** `compute.provider: local` — the machine the engine runs on (providers/compute/local.ts). */
const local: ComputeProvider = {
  id: "local",
  declare: (ctx) => declareLocalHost(ctx),
  staticAddress: () => LOCAL_ADDRESS,
  credentialEnv: () => ({}),
  sshUser: (spec) => localUser(spec),
  transport: "local",
  ownsMachine: false,
  hostDir: (spec) => localHostDir(spec),
  webBind: (spec) => `${LOCAL_ADDRESS}:${spec.compute.local?.port ?? 80}`,
  providerKeys: () => [],
  capacity: () => localCapacity(),
  capacityHint: () => undefined,
  firstBootScript: LOCAL_HOST_CHECK,
  createsServer: false,
  ownsFirewall: false,
  preflightSecrets: () => [],
};

const PROVIDERS: Record<HostSpec["compute"]["provider"], ComputeProvider> = {
  hetzner,
  aws,
  "existing-host": existingHost,
  custom,
  local,
};

export function computeProvider(spec: HostSpec): ComputeProvider {
  return PROVIDERS[spec.compute.provider];
}
