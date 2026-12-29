import { isIP } from "node:net";
import { z } from "zod";
import {
  GATEWAY_CLUSTER_DEFAULT_PORT,
  GATEWAY_RESERVED_PORTS,
  PEER_ID_PATTERN,
  PEER_KEY_PATTERN,
  appHostname,
  gatewayEntry,
  TOOLS_IMAGE,
  gatewayPeerProblems,
  gatewayToolsProblems,
  hostServesApp,
  peerCeilingProblem,
} from "./gateway-config.js";
import { TailnetGroup } from "./access.js";
import { PROFILES, profilesOf, shapeOf } from "../profiles.js";
import { experimental } from "./experimental.js";
import { EgressAllowEntry, ImageRef, isMachineImage } from "./safe.js";
import { CA_FILE_PATTERN } from "../pod/egress.js";
import {
  TAILNET_DEVICE_PATTERN,
  TAILNET_DOMAIN_PATTERN,
  tailnetGatewayHost,
} from "./tailnet.js";
import {
  EnvName,
  LOOPBACK_ZONE,
  SECRET_REF_PATTERN,
  SSH_ADDRESS_PATTERN,
  SSH_LOGIN_PATTERN,
  SecretRef,
  Slug,
  IMAGE_SIGNER_PATTERN,
  Zone,
  parseImageSigner,
} from "./refs.js";

type SecretRefT = z.infer<typeof SecretRef>;

/** `address/prefix`: an IPv4 or IPv6 address and a prefix length that fits it. */
function isCidr(v: string): boolean {
  const m = /^([^/%]+)\/(\d{1,3})$/.exec(v);
  if (!m) return false;
  const bits = Number(m[2]);
  const kind = isIP(m[1]!);
  return (kind === 4 && bits <= 32) || (kind === 6 && bits <= 128);
}

/**
 * A `gateway:` secret-reference field with a default name, shaped by its row
 * of the ONE gateway declaration table (`gateway-config.ts`).
 */
function gatewayRef(env: string) {
  const row = gatewayEntry(env);
  if (!row.defaultRef)
    throw new Error(`gateway config: \`${env}\` has no default name`);
  const base = SecretRef.default(row.defaultRef as SecretRefT);
  return row.describe ? base.describe(row.describe) : base;
}

/**
 * The HOST SPEC — WHERE a factory runs: accounts, tokens (by name), state.
 * Owned by the host owner, not by the caller repo. It is NON-secret by construction: every credential is a
 * `secret:NAME` reference into the secrets provider named in `secrets`, so
 * the file can live in a public repo, be pasted into a support ticket, or be
 * handed to another repository (`host.ref`) without leaking.
 *
 * Three keys say what the host is: `machine` (what the engine creates:
 * `existing` | `kind` | `hetzner` | `aws` | `exec`), `runtime` (how pods run:
 * `compose` | `kubernetes` | `in-place`) and `transport` (how the engine
 * reaches it: `local` | `ssh` | `kube`). Provider seams and their
 * implementations: Ingress `cloudflare-tunnel` | `direct` | `caddy-direct` |
 * `none`; DNS `cloudflare` | `route53` | `manual` | `custom`; Access
 * `tailscale` | `none`; Secrets `orchestrator` | `factory-secrets` |
 * `aws-secrets-manager`; State `orchestrator` (`file` | `s3` | `r2`). Adding a provider is a union member here plus an implementation
 * under `src/providers/**` — the enum is what makes a typo a
 * validation error instead of a silent no-op provider.
 */

/** Default secret NAMES, matching what docs/first-week.md seeds into the store. */
const DEFAULT_SECRET_NAMES = {
  hetznerToken: "secret:hetznerToken",
  cloudflareApiKey: "secret:cloudflareApiKey",
  tailscaleOAuthClientId: "secret:tailscaleOAuthClientId",
  tailscaleOAuthClientSecret: "secret:tailscaleOAuthClientSecret",
  hostSshPrivateKey: "secret:hostSshPrivateKey",
  hostSshPublicKey: "secret:hostSshPublicKey",
} as const;

/**
 * A provider of the owner's own (`dns.provider: custom`): a module in THEIR
 * repository that declares the resources, run inside the engine's program.
 * The contract is `HostProvider` of the framework package.
 */
const CustomProvider = z
  .object({
    module: z
      .string()
      .min(1)
      .regex(/\.(ts|mts|js|mjs)$/, "a TypeScript or JavaScript file")
      .describe(
        "The module that default-exports your provider, relative to the host spec's own folder (or absolute).",
      ),
    env: z
      .record(
        z.string().regex(/^[A-Z][A-Z0-9_]*$/, "an environment variable name"),
        SecretRef,
      )
      .default({})
      .describe(
        "Environment variables your provider package reads its credential from, each a `secret:NAME` of the host's store. Omit to use what the environment already provides.",
      ),
    settings: z
      .record(z.string(), z.unknown())
      .default({})
      .describe(
        "Anything your module needs (a size, a region): handed to it as `ctx.settings`, never read by the engine. Not a place for a secret.",
      ),
  })
  .strict();

/**
 * A machine a program hands over (`machine.provider: exec`): the program, what it is given and how long it may
 * take. The protocol it speaks is providers/machine/exec.ts.
 */
const ExecProvider = z
  .strictObject({
    command: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        "The program and its arguments, the program first, run with no shell (`[node, ./machines.mjs]`). A path with a `/` that is not absolute starts at the host spec's own folder; a bare name is looked up on `PATH`. It speaks the engine's JSON protocol on standard input and output: `doctor`, `acquire`, `resolve`, `release` and `list`.",
      ),
    env: z
      .record(
        z.string().regex(/^[A-Z][A-Z0-9_]*$/, "an environment variable name"),
        SecretRef,
      )
      .default({})
      .describe(
        "Environment variables the program reads its credential from, each a `secret:NAME` of the host's store. The program is given these and a short list of ordinary ones (`PATH`, `HOME`, the proxy variables), never the engine's own environment.",
      ),
    settings: z
      .record(z.string(), z.unknown())
      .default({})
      .describe(
        "Anything the program needs (a size, a region): handed to it as `config` in every request, never read by the engine. Not a place for a secret.",
      ),
    timeoutSeconds: z
      .int()
      .min(1)
      .max(3600)
      .default(300)
      .describe(
        "How long one call may take before the program is stopped and the call fails. Default 300.",
      ),
  })
  .describe(
    "`machine.provider: exec` only: the program that hands the engine a machine. `acquire` is idempotent on the host id and returns an ssh address; the engine logs in with the host's own key pair, and the rest of the converge is the `ssh` profile's.",
  );

/**
 * THE NAMING CONVENTION of the host spec, held by
 * `test/naming-convention.test.ts`:
 *   - a value in a file or a flag names the MECHANISM, lowercase kebab, in the
 *     standard's own word (`compose`, `kubernetes`, `ssh`, `kube`, `s3`, `r2`,
 *     `file`) or the vendor's name;
 *   - `existing` is a machine or a cluster the engine does not create;
 *   - no value is `local` except the transport (the engine runs on the host);
 *   - prose names the place from the reader's side: "this machine", or the host's id.
 */
export const MACHINE_PROVIDERS = [
  "existing",
  "kind",
  "hetzner",
  "aws",
  "exec",
] as const;
export const RUNTIMES = ["compose", "kubernetes", "in-place"] as const;
export const TRANSPORTS = ["local", "ssh", "kube"] as const;
/** The container engines of the compose runtime (`runtime/compose/engine.ts`). */
const CONTAINER_ENGINES = ["docker", "podman"] as const;
export type ContainerEngineId = (typeof CONTAINER_ENGINES)[number];
export const STATE_BACKENDS = ["file", "ephemeral", "s3", "r2"] as const;
export const ACCESS_PROVIDERS = ["tailscale", "none"] as const;

/** What an old spec's `compute:` says now: the message of the refusal names the new keys. */
export const COMPUTE_REPLACED =
  "`compute` is replaced by three keys: `machine.provider` (what the engine creates: `existing`, `hetzner`, `aws` or `exec`), `runtime` (how pods run: `compose`, `kubernetes` or `in-place`) and `transport.provider` (how the engine reaches the host: `local`, `ssh` or `kube`). `compute.provider: local` is `machine: { provider: existing }`, `runtime: compose`, `transport: { provider: local }`; `existing-host` is `machine: { provider: existing }`, `runtime: compose`, `transport: { provider: ssh, ssh: { address, user } }` (docs/hosts.md)";

const AwsRegion = z
  .string()
  .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "an AWS region such as `eu-west-1`");

const Machine = z
  .strictObject({
    provider: z
      .enum(MACHINE_PROVIDERS, {
        error: (i) =>
          i.input === "existing-host" || i.input === "local"
            ? `\`${String(i.input)}\` is now \`existing\` (a machine the engine does not create); how the engine reaches it is \`transport.provider\` (\`local\` or \`ssh\`)`
            : i.input === "custom"
              ? "`custom` is now `exec`: a program that hands the engine a machine over JSON on standard input and output (docs/hosts.md#a-machine-a-program-hands-over). A module that declares your own server inside the engine's program is gone"
              : `one of ${MACHINE_PROVIDERS.join(", ")}`,
      })
      .describe(
        experimental(
          experimental(
            "What the engine creates. `hetzner` and `aws` create the server; `exec` asks a program of yours for it (any machine a program can hand over); `kind` makes a kind cluster in this machine's Docker (with `runtime: kubernetes` over `transport.provider: kube`); `existing` creates nothing: a server you already run (any cloud), this machine, or a cluster you already have. How the engine reaches it is `transport`.",
            "`existing`",
          ),
          "`exec`",
        ),
      ),
    exec: ExecProvider.optional(),
    kind: z
      .strictObject({
        port: z
          .int()
          .min(1)
          .max(65535)
          .optional()
          .describe(
            "The port on `127.0.0.1` the cluster's web answers on (`http://<pod>.localhost:<port>`). Default 80. Only on this machine's loopback. Fixed when the cluster is made: another port is a new cluster.",
          ),
      })
      .optional()
      .describe(
        "`machine.provider: kind` only. Absent: the defaults. The cluster is `hq-<id>`, made with the kind release and node image this engine pins, its kubeconfig kept in the host's folder.",
      ),
    aws: z
      .strictObject({
        region: AwsRegion.describe("The region the instance runs in."),
        instanceType: z
          .string()
          .regex(
            /^[a-z0-9]+\.[a-z0-9]+$/,
            "an instance type such as `t3.large`",
          )
          .default("t3.large")
          .describe("The EC2 instance type."),
        architecture: z
          .enum(["amd64", "arm64"])
          .default("amd64")
          .describe(
            "The instance type's processor architecture (`arm64` for the vendor's own processors); it picks the default image.",
          ),
        diskGb: z
          .number()
          .int()
          .min(20)
          .max(2000)
          .default(80)
          .describe("The root volume's size in GB (pod volumes live on it)."),
        ami: z
          .string()
          .regex(
            /^(ami-[0-9a-f]{8,17}|ssm:\/[A-Za-z0-9_./-]+)$/,
            "an image id (`ami-…`) or a parameter that holds one (`ssm:/path`)",
          )
          .optional()
          .describe(
            "The machine image: an image id, or `ssm:<parameter>` to read one from a parameter (your own image pipeline's, or a vendor's public one). Default: Ubuntu 24.04, looked up from the vendor's public parameter when the host is created. A running host is never replaced for a newer image.",
          ),
        credentialsFrom: z
          .strictObject({
            accessKeyId: SecretRef,
            secretAccessKey: SecretRef,
          })
          .optional()
          .describe(
            "Stored access keys for the program's AWS calls. Omit to use the credentials the environment already provides (a role, a profile).",
          ),
      })
      .optional(),
    hetzner: z
      .strictObject({
        serverType: Slug.default("cpx32").describe("Hetzner server type."),
        location: Slug.default("hel1").describe(
          "Hetzner location, such as `hel1`, `nbg1`, `fsn1`, `ash`, `hil` or `sin`. Which ones your account may use is Hetzner's to say.",
        ),
        image: z
          .string()
          .default("ubuntu-24.04")
          .describe(
            "Hetzner OS image. The converge script targets Ubuntu 24.04.",
          ),
        tokenFrom: SecretRef.default(DEFAULT_SECRET_NAMES.hetznerToken),
      })
      .optional(),
    firewall: z
      .strictObject({
        ssh: z
          .boolean()
          .optional()
          .describe(
            "Open TCP/22 to the world. Default CLOSED: the converge reaches the host over the tailnet (the runner joins with an ephemeral key for one job). Must be EXPLICITLY true when the host is reached over `ssh` with `access.provider: none`; under `tailscale` it is an escape hatch the docs advise against.",
          ),
        sshFrom: z
          .array(
            z
              .string()
              .refine(
                isCidr,
                "an address range like `203.0.113.0/24` or `2001:db8::/32`",
              ),
          )
          .min(1)
          .optional()
          .describe(
            "Who may open TCP/22 when it is open: these address ranges only (CIDR), in the cloud's firewall and in the host's own table. Default: anyone, with keys as the only gate. Name the range your converge runs from, because a run from anywhere else cannot reach the host.",
          ),
        mosh: z
          .boolean()
          .default(false)
          .describe(
            "Open UDP/60000-61000 to the world for mosh on the PUBLIC address. Default false: mosh over the tailnet (a pod's device, or the host's) needs no rule.",
          ),
        web: z
          .boolean()
          .optional()
          .describe(
            "Open TCP/80 and TCP/443 to the world. Default CLOSED. Must be EXPLICITLY true when `ingress.provider` is `direct` on a host whose firewall the engine owns: the host then serves the web itself.",
          ),
        host: z
          .boolean()
          .optional()
          .describe(
            "Harden the host itself, not only the cloud's firewall in front of it: a firewall table of its own that drops everything inbound but the tailnet's ssh and what the other `firewall` lines open, keeps containers from reaching the host's ssh or using its own tailnet address, and an sshd drop-in (keys only, no forwarding). Applied by `host converge` over the tailnet with a five-minute rollback that is cancelled only once a fresh connection works. Default: on for a server the engine creates and firewalls that is reached over the tailnet, off for `existing`, for `exec` and for `access.provider: none`.",
          ),
      })
      .default({ mosh: false }),
    capacity: z
      .strictObject({
        cpus: z.number().int().positive().describe("Virtual CPUs."),
        memoryGb: z.number().positive().describe("Memory, in GiB."),
        diskGb: z.number().positive().describe("Local disk, in GiB."),
      })
      .optional()
      .describe(
        "What this host can hold, stated by you. Optional, for any machine: a repository's `hostRequirements` are checked against it. Without it the engine uses what it knows about the size the spec names, and says so when it knows nothing.",
      ),
  })
  .superRefine((m, ctx) => {
    for (const vendor of ["aws", "exec"] as const)
      if (m.provider === vendor && !m[vendor])
        ctx.addIssue({
          code: "custom",
          path: [vendor],
          message: `\`machine.provider: ${vendor}\` needs ${vendor === "aws" ? "an `aws` block (region)" : "an `exec` block (the program: `command`)"}`,
        });
    for (const vendor of ["aws", "exec", "hetzner", "kind"] as const)
      if (m.provider !== vendor && m[vendor])
        ctx.addIssue({
          code: "custom",
          path: [vendor],
          message: `\`machine.${vendor}\` belongs to \`machine.provider: ${vendor}\``,
        });
  });

const Runtime = z
  .enum(RUNTIMES, {
    error: () =>
      `one of ${RUNTIMES.join(", ")}: how pods run (\`compose\` on a machine with Docker, \`kubernetes\` on a cluster, \`in-place\` where the sandbox itself is the developer environment)`,
  })
  .describe(
    "How pods run. `compose`: each pod is a Compose project on the host's Docker Engine. `kubernetes`: each pod is a set of objects in a cluster, reached with `transport.provider: kube`. `in-place`: the place the engine runs in is the developer environment itself, for a sandbox with no container runtime (no isolation between repositories, one person). `kubernetes` is not built in this release: the schema takes it so a spec can be written, and every verb that acts refuses it. `in-place` is no profile's host (`hq profiles`), so a spec that says it is refused.",
  );

const ContainerEngine = z
  .enum(CONTAINER_ENGINES, {
    error: () =>
      `one of ${CONTAINER_ENGINES.join(", ")}: the engine that runs the pods' containers on this machine`,
  })
  .describe(
    experimental(
      "The container engine the `compose` runtime runs pods with. `docker`: Docker Engine and its compose plugin. `podman`: Podman, rootful or rootless, with `docker-compose` as its compose provider (`podman-compose` is refused: it names containers differently); for a host that is this machine (`transport.provider: local`), whose engine the engine installs nothing on. It is stated, never guessed: the readiness check (`hq doctor --host <id>`) says when this machine has the other one, and `host up` and `host converge` refuse before creating anything. A rootless engine publishes a port below 1024 (the default web port is 80) only when `net.ipv4.ip_unprivileged_port_start` allows it: move the port with `transport.local.port`. Sysbox (inner Docker) is Docker's and is not available under Podman.",
      "`podman`",
    ),
  );

const Transport = z
  .strictObject({
    provider: z
      .enum(TRANSPORTS, {
        error: () =>
          `one of ${TRANSPORTS.join(", ")}: how the engine reaches the host (\`local\` when it runs on it, \`ssh\` to a server, \`kube\` to a cluster's API)`,
      })
      .describe(
        experimental(
          "How the engine reaches the host. `local`: the engine runs on it (this machine), with no ssh and no key, and changes nothing outside the host's own folder and its containers. `ssh`: a server, logged in to with the key pair under `ssh.keyFrom`. `kube`: a cluster's API over HTTPS, with the kubeconfig the environment provides: a command in a container, its logs and the wait for it go through the API, with no ssh and no `kubectl`. A kubeconfig user that signs in by running a program is refused unless `kube.allowExecPlugins` says it may run. Reaches a cluster with `runtime: kubernetes`, which is not built in this release.",
          "`local`",
        ),
      ),
    ssh: z
      .strictObject({
        address: z
          .string()
          .regex(SSH_ADDRESS_PATTERN, "a host name or an IP address")
          .optional()
          .describe(
            "`machine.provider: existing` only: the server's IP or host name (Ubuntu 24.04). A server the engine creates has the address its stack records.",
          ),
        user: z
          .string()
          .regex(
            SSH_LOGIN_PATTERN,
            "a login name: letters, digits, `_`, `.` and `-`",
          )
          .optional()
          .describe(
            "The login: root, or a user with passwordless sudo. Default root. `existing` and `exec` only: the program is told this login and makes the host's key work for it. On a server the engine creates it knows the login (`root` on `hetzner`, `ubuntu` on `aws`).",
          ),
        keyFrom: z
          .strictObject({
            privateKey: SecretRef.default(
              DEFAULT_SECRET_NAMES.hostSshPrivateKey,
            ),
            publicKey: SecretRef.default(DEFAULT_SECRET_NAMES.hostSshPublicKey),
          })
          .default({
            privateKey: DEFAULT_SECRET_NAMES.hostSshPrivateKey,
            publicKey: DEFAULT_SECRET_NAMES.hostSshPublicKey,
          })
          .describe(
            "The host's login key pair, held in the secrets provider — never a stack output.",
          ),
      })
      .optional()
      .describe(
        "`transport.provider: ssh` only. Absent: the default key names and login.",
      ),
    local: z
      .strictObject({
        runAs: z
          .enum(["self", "root"])
          .default("self")
          .describe(
            "Who the host's scripts run as. `self` (default): the user who runs the verbs, who must be able to use the container engine (a member of the `docker` group). `root`: the host's folder is `/opt/factory`, and hq itself must run as root (its containers, networks and files are made by hq's own process, which no sudo reaches).",
          ),
        port: z
          .int()
          .min(1)
          .max(65535)
          .optional()
          .describe(
            "The port on `127.0.0.1` the host's web answers on (`http://<pod>.localhost:<port>`). Default 80. Only on this machine's loopback, never on another address. Set it when 80 is taken; `ingress.provider: cloudflare-tunnel` dials 80 and keeps it.",
          ),
      })
      .optional()
      .describe(
        "`transport.provider: local` only. Absent: the defaults. Nothing here names an address or a key: there is no network between the engine and this host.",
      ),
    kube: z
      .strictObject({
        context: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The kubeconfig context of the cluster (the file is the standard `KUBECONFIG`, else `~/.kube/config`). Absent: the file's current context.",
          ),
        allowExecPlugins: z
          .boolean()
          .default(false)
          .describe(
            "Let the context's user sign in by running a program (`exec`) or an auth plugin (`auth-provider`), such as `aws eks get-token`. Default `false`: a program the engine would run inside its stage is refused, with the reason.",
          ),
      })
      .optional()
      .describe(
        "`transport.provider: kube` only. Absent: the kubeconfig's current context, and no exec plugin.",
      ),
  })
  .superRefine((t, ctx) => {
    for (const key of ["ssh", "local", "kube"] as const)
      if (t.provider !== key && t[key])
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: `\`transport.${key}\` belongs to \`transport.provider: ${key}\``,
        });
  });

/** The transport's ssh settings, with the defaults a spec that leaves the block out has. */
export function sshSettings(spec: {
  transport: {
    ssh?: { keyFrom: { privateKey: string; publicKey: string } } | undefined;
  };
}): { privateKey: string; publicKey: string } {
  return (
    spec.transport.ssh?.keyFrom ?? {
      privateKey: DEFAULT_SECRET_NAMES.hostSshPrivateKey,
      publicKey: DEFAULT_SECRET_NAMES.hostSshPublicKey,
    }
  );
}

/** A machine whose cloud firewall is not the engine's: one it did not create, or one a program handed over. */
function ownsNoFirewall(provider: string): boolean {
  return provider === "existing" || provider === "exec";
}

/** One refusal of a combination of `machine`, `runtime` and `transport` that makes no sense. */
type ShapeProblem = { path: (string | number)[]; message: string };

/**
 * The combinations the three keys may take, each refusal with its reason:
 *   - `compose` runs on a machine the engine reaches `local`ly or over `ssh`;
 *   - `kubernetes` is a cluster's API, so it is reached over `kube`, and `kube` only reaches a cluster;
 *   - `in-place` is the place the engine runs in, so it is `local`;
 *   - `local` reaches the machine the engine runs on (`existing`), `kube` a cluster you have (`existing`)
 *     or a kind cluster the engine makes on this machine (`kind`, which is only that), and a server the
 *     engine creates is reached over `ssh`;
 *   - `ssh.address` is the address of a server the engine does not create, and the login of a server it
 *     creates is the engine's to know;
 *   - on `kubernetes` the gateway runs on the cluster: a gateway on another host (`gateway.remote`) and a
 *     node of a gateway cluster (`gateway.cluster`) are a machine's.
 */
function hostShapeProblems(h: {
  machine: { provider: string };
  runtime: string;
  gateway?:
    | {
        remote?: boolean | undefined;
        cluster?: unknown;
        tools?: unknown;
      }
    | undefined;
  transport: {
    provider: string;
    ssh?:
      | { address?: string | undefined; user?: string | undefined }
      | undefined;
  };
}): ShapeProblem[] {
  const out: ShapeProblem[] = [];
  const { runtime } = h;
  const transport = h.transport.provider;
  const machine = h.machine.provider;
  if (runtime === "compose" && transport === "kube")
    out.push({
      path: ["transport", "provider"],
      message:
        "`runtime: compose` runs pods on a machine's Docker, and `kube` reaches a cluster's API: use `transport.provider: local` or `ssh`, or `runtime: kubernetes`",
    });
  if (runtime === "kubernetes" && transport !== "kube")
    out.push({
      path: ["transport", "provider"],
      message: `\`runtime: kubernetes\` runs pods through a cluster's API, which only \`transport.provider: kube\` reaches (not \`${transport}\`)`,
    });
  if (runtime === "in-place" && transport !== "local")
    out.push({
      path: ["transport", "provider"],
      message: `\`runtime: in-place\` makes the place the engine runs in the developer environment, so it is reached \`local\`ly: \`${transport}\` would reach another one`,
    });
  if (transport === "local" && machine !== "existing")
    out.push({
      path: ["machine", "provider"],
      message: `\`transport.provider: local\` is the machine the engine runs on, which it does not create: use \`machine.provider: existing\` (not \`${machine}\`)`,
    });
  if (transport === "kube" && machine !== "existing" && machine !== "kind")
    out.push({
      path: ["machine", "provider"],
      message: `\`transport.provider: kube\` reaches a cluster: one you already have (\`machine.provider: existing\`) or a kind cluster the engine makes on this machine (\`kind\`); the engine does not create a cluster on \`${machine}\``,
    });
  if (machine === "kind" && (runtime !== "kubernetes" || transport !== "kube"))
    out.push({
      path: runtime !== "kubernetes" ? ["runtime"] : ["transport", "provider"],
      message:
        "`machine.provider: kind` makes a kind cluster, which runs pods with `runtime: kubernetes` and is reached over its API with `transport.provider: kube`",
    });
  if (runtime === "kubernetes" && h.gateway?.remote)
    out.push({
      path: ["gateway", "remote"],
      message:
        "`gateway.remote` points a host's pods at a gateway that runs on another host, and a cluster's pods reach a gateway as a Service of their own cluster: run the gateway on this cluster (leave `remote` out), or use `runtime: compose`",
    });
  if (runtime === "kubernetes" && h.gateway?.cluster !== undefined)
    out.push({
      path: ["gateway", "cluster"],
      message:
        "`gateway.cluster` makes this host one node of a gateway cluster, which publishes its port on the host's tailnet address and relies on the host's firewall; a cluster has neither: use `runtime: compose` on each node",
    });
  if (runtime === "kubernetes" && h.gateway?.tools !== undefined)
    out.push({
      path: ["gateway", "tools"],
      message:
        "`gateway.tools` is a container of the host's compose runtime: on a cluster, run the tools server yourself and list it in the fleet file's `integrations`",
    });
  const ssh = h.transport.ssh;
  if (transport === "ssh" && machine === "existing" && !ssh?.address)
    out.push({
      path: ["transport", "ssh", "address"],
      message:
        "`machine.provider: existing` over `ssh` needs `transport.ssh.address`: the engine logs in to a server it did not create, so the spec names where it is",
    });
  if (machine !== "existing" && ssh?.address)
    out.push({
      path: ["transport", "ssh", "address"],
      message:
        machine === "exec"
          ? "`machine.provider: exec` takes the address from the program's `acquire` and `resolve`, which say where the machine is now: drop `transport.ssh.address`"
          : `\`machine.provider: ${machine}\` creates the server, and its address is the one the stack records: drop \`transport.ssh.address\``,
    });
  if ((machine === "hetzner" || machine === "aws") && ssh?.user)
    out.push({
      path: ["transport", "ssh", "user"],
      message: `\`machine.provider: ${machine}\` creates the server with its own login: drop \`transport.ssh.user\``,
    });
  return out;
}

/** The Tailscale OAuth client that mints the tagged join keys: the names of its id and secret in the secrets provider. */
const TailscaleOAuth = z
  .object({
    clientId: SecretRef.default(DEFAULT_SECRET_NAMES.tailscaleOAuthClientId),
    clientSecret: SecretRef.default(
      DEFAULT_SECRET_NAMES.tailscaleOAuthClientSecret,
    ),
  })
  .strict()
  .default({
    clientId: DEFAULT_SECRET_NAMES.tailscaleOAuthClientId,
    clientSecret: DEFAULT_SECRET_NAMES.tailscaleOAuthClientSecret,
  });
/** A name a cluster takes for an object (a DNS subdomain). */
const KUBE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;

/**
 * The front door of a host on a cluster, from outside (`ingress.cluster`): whether the cloud gives it an
 * address, and where its certificate comes from. The Gateway terminates TLS with the one certificate Secret
 * the block names: a Secret you made (`kubectl create secret tls`), or one cert-manager keeps when the
 * block names an issuer that cluster already has.
 */
const ClusterFrontDoor = z
  .strictObject({
    loadBalancer: z
      .boolean()
      .default(false)
      .describe(
        "Make the front door's Service a `LoadBalancer`: the cluster's cloud gives it an address (a hostname on some clouds) on ports 80 and, with `tls`, 443. Default false: a Service inside the cluster.",
      ),
    tls: z
      .strictObject({
        secretName: z
          .string()
          .regex(KUBE_NAME, "a Secret's name (lowercase letters, digits, `-`)")
          .default("hq-tls")
          .describe(
            "The `kubernetes.io/tls` Secret, in the host's namespace (`<id>-system`), that the Gateway's HTTPS listener serves. Without `certManager` it is yours to create there: the listener has no certificate until you do, and the engine never writes one.",
          ),
        certManager: z
          .strictObject({
            issuer: z
              .string()
              .regex(KUBE_NAME, "the name of an issuer cert-manager has")
              .describe(
                "An issuer the cluster's cert-manager already holds. The engine declares one Certificate for `*.<zone>` of each of `dns.zones`, kept in `secretName`; a wildcard name needs an issuer that solves DNS-01. The engine installs no cert-manager and creates no issuer.",
              ),
            kind: z
              .enum(["cluster-issuer", "issuer"])
              .default("cluster-issuer")
              .describe(
                "`cluster-issuer` (cert-manager's `ClusterIssuer`, cluster-wide) or `issuer` (an `Issuer` of the host's namespace).",
              ),
          })
          .optional()
          .describe(
            "Let cert-manager keep the certificate. Absent: the Secret is yours.",
          ),
      })
      .optional()
      .describe(
        "Terminate TLS at the Gateway: an HTTPS listener on 443 that serves `secretName`. Absent: the front door answers plain HTTP, and TLS ends before it.",
      ),
  })
  .describe(
    "How the front door of a host on a cluster is reached from outside it.",
  );

const Ingress = z
  .object({
    provider: z
      .enum(["cloudflare-tunnel", "direct", "caddy-direct", "tailnet", "none"])
      .describe(
        experimental(
          experimental(
            "`cloudflare-tunnel` fronts Traefik through a tunnel with edge TLS; `direct` has the host terminate TLS itself (Traefik, certificates from an ACME authority, public ports 80 and 443 you open explicitly); `caddy-direct` is the same with Caddy in front of Traefik, obtaining the certificates on first use of each name; `tailnet` puts the gateway and the app of a host that is this machine on your tailnet, over HTTPS, as one device of their own (no zone, no public port, nothing installed on the machine); `none` means no public ingress at all (Tailscale-only hosts).",
            "`caddy-direct`",
          ),
          "`tailnet`",
        ),
      ),
    tls: z
      .object({
        email: z
          .string()
          .email()
          .describe(
            "The ACME account's contact address (certificate expiry notices).",
          ),
        caServer: z
          .string()
          .url()
          .optional()
          .describe(
            "The ACME directory URL. Default: Let's Encrypt production. Set a staging or test authority's URL to try the setup without issuing real certificates.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "`direct` and `caddy-direct` only: how the host obtains its certificates.",
      ),
    accountId: z
      .string()
      .optional()
      .describe(
        "Cloudflare account id (non-secret). Required for `cloudflare-tunnel`.",
      ),
    tokenFrom: SecretRef.default(
      DEFAULT_SECRET_NAMES.cloudflareApiKey,
    ).describe("Token with Tunnel permissions on the account."),
    tailnet: z
      .object({
        domain: z
          .string()
          .regex(
            TAILNET_DOMAIN_PATTERN,
            "your tailnet's DNS name, such as `tail1234.ts.net` (the admin console's DNS page shows it)",
          )
          .describe(
            "Your tailnet's DNS name (`tail1234.ts.net`). The gateway's device is named `<host id>-gateway` under it, and that name is `gateway.host`. `host up` checks that the tailnet gives the device exactly this name.",
          ),
        device: z
          .string()
          .regex(
            TAILNET_DEVICE_PATTERN,
            "a device name: lowercase letters, digits and dashes, such as `acme-gateway`",
          )
          .optional()
          .describe(
            "The gateway's device name under the tailnet. Default: `<host id>-gateway`. Name it when you want a name that is not tied to the host id. It is `gateway.host`'s first label, and it never equals the host's own device (`<host id>`, `<host id>-<n>`).",
          ),
        tag: z
          .string()
          .regex(
            /^tag:[a-z0-9-]+$/,
            "a Tailscale ACL tag such as `tag:dev-env`",
          )
          .describe(
            "The tag the gateway's device joins with. The tailnet policy must let the OAuth client mint keys for it and say who may reach the device.",
          ),
        oauthFrom: TailscaleOAuth.describe(
          "The Tailscale OAuth client that mints the device's join key (scopes `auth_keys` write and `devices:core` read). The names of its id and secret in the secrets provider.",
        ),
      })
      .strict()
      .optional()
      .describe(
        "`tailnet` only: the tailnet the gateway's device joins. HTTPS certificates must be switched on once in the tailnet's settings (DNS, HTTPS certificates); `host up` checks it and says so.",
      ),
    cluster: ClusterFrontDoor.optional().describe(
      "`runtime: kubernetes` only: how the host's front door (Traefik, the Gateway every pod's routes attach to) is reached from outside the cluster. Absent: it is a Service inside the cluster and nothing more, which is a kind cluster's, or one you put your own load balancer or tunnel in front of.",
    ),
  })
  .strict()
  .superRefine((i, ctx) => {
    if (i.provider === "tailnet" && !i.tailnet)
      ctx.addIssue({
        code: "custom",
        path: ["tailnet"],
        message:
          "`ingress.provider: tailnet` needs `ingress.tailnet` (the tailnet's `domain` and the device's `tag`)",
      });
    if (i.provider !== "tailnet" && i.tailnet)
      ctx.addIssue({
        code: "custom",
        path: ["tailnet"],
        message: "`ingress.tailnet` belongs to `ingress.provider: tailnet`",
      });
    const own = i.provider === "direct" || i.provider === "caddy-direct";
    if (own && !i.tls)
      ctx.addIssue({
        code: "custom",
        path: ["tls"],
        message: `\`ingress.provider: ${i.provider}\` needs \`ingress.tls.email\` (the ACME account contact)`,
      });
    if (!own && i.tls)
      ctx.addIssue({
        code: "custom",
        path: ["tls"],
        message:
          "`ingress.tls` belongs to `ingress.provider: direct` and `caddy-direct`",
      });
    if ((own || i.provider === "tailnet") && i.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["accountId"],
        message: `\`ingress.accountId\` belongs to \`cloudflare-tunnel\`; \`${i.provider}\` has no cloud account`,
      });
    if (i.provider === "cloudflare-tunnel" && !i.accountId) {
      ctx.addIssue({
        code: "custom",
        path: ["accountId"],
        message:
          "`ingress.provider: cloudflare-tunnel` needs `ingress.accountId`",
      });
    }
  });

const Dns = z
  .object({
    provider: z
      .enum(["cloudflare", "route53", "manual", "custom"])
      .default("cloudflare")
      .describe(
        "Where the host's names are written. `cloudflare`: the engine writes tagged records through the API (needs `tokenFrom`). `route53`: the host program keeps ONE wildcard record per zone at the host's address in your hosted zone (needs `route53.hostedZoneId` and `ingress.provider: direct`); nothing is written per name. `custom`: a module of your own declares the records, per host and per developer, with any infrastructure provider package. `manual`: it writes nothing and holds no DNS credential; you create the names yourself, typically one wildcard record per zone, and the engine says which.",
      ),
    zones: z
      .array(Zone)
      .default([])
      .describe(
        "Zones the factory may write records into. Only records tagged `managed-by=factory/<host>` are ever touched. At least one unless `ingress.provider` is `none`, which publishes no name.",
      ),
    tokenFrom: SecretRef.default(
      DEFAULT_SECRET_NAMES.cloudflareApiKey,
    ).describe(
      "`cloudflare`: a token with Zone:DNS edit on the listed zones. Ignored by the other providers.",
    ),
    custom: CustomProvider.extend({
      records: z
        .enum(["wildcard", "per-name"])
        .default("wildcard")
        .describe(
          "`wildcard`: your module's host records cover every name (one wildcard per zone), and nothing is written per developer. `per-name`: each developer's names are records your module declares in that developer's own small program.",
        ),
    })
      .strict()
      .optional(),
    records: z
      .enum(["api", "program"])
      .default("api")
      .describe(
        "`cloudflare` only: how each developer's names are written. `api`: tagged API writes from the runner. `program`: resources of that developer's own small program, applied like the host's (records the `api` way left under those names are removed first).",
      ),
    route53: z
      .object({
        hostedZoneId: z
          .string()
          .regex(
            /^[A-Z0-9]{8,32}$/,
            "a hosted zone id such as `Z0123456789ABCDEFGHIJ` (no `/hostedzone/` prefix)",
          )
          .describe(
            "The hosted zone the wildcard records are written in (an identifier).",
          ),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.provider === "route53" && !d.route53)
      ctx.addIssue({
        code: "custom",
        path: ["route53"],
        message: "`dns.provider: route53` needs `route53.hostedZoneId`",
      });
    if (d.provider !== "cloudflare" && d.records === "program")
      ctx.addIssue({
        code: "custom",
        path: ["records"],
        message:
          "`dns.records` belongs to `dns.provider: cloudflare` (a custom module says `dns.custom.records`)",
      });
    if (d.provider === "custom" && !d.custom)
      ctx.addIssue({
        code: "custom",
        path: ["custom"],
        message: "`dns.provider: custom` needs a `custom` block (module)",
      });
    if (d.provider !== "custom" && d.custom)
      ctx.addIssue({
        code: "custom",
        path: ["custom"],
        message: "`dns.custom` belongs to `dns.provider: custom`",
      });
    if (d.provider !== "route53" && d.route53)
      ctx.addIssue({
        code: "custom",
        path: ["route53"],
        message: "`dns.route53` belongs to `dns.provider: route53`",
      });
    const seen = new Set<string>();
    d.zones.forEach((zone, i) => {
      if (seen.has(zone))
        ctx.addIssue({
          code: "custom",
          path: ["zones", i],
          message: `zone \`${zone}\` listed twice`,
        });
      seen.add(zone);
    });
  });

/** Checks a pod's device gets to show up in the tailnet's device list before `provision` fails. */
const REGISTRATION_ATTEMPTS = 8;
/** The whole wait, summed over every pause between checks, never exceeds this. */
const REGISTRATION_WINDOW_MS = 5 * 60_000;
/** The longest single pause unless the spec asks for more (`registration.maxDelayMs`). */
const REGISTRATION_MAX_DELAY_MS = 30_000;

/**
 * The pause after each check that found nothing: `delayMs`, then twice that,
 * and so on, no pause longer than `maxDelayMs` (default 30 s, or `delayMs`
 * when that is longer). One entry per gap between checks, so there are
 * `attempts - 1` of them. With the defaults (8 checks, 5 s): 5, 10, 20, 30,
 * 30, 30, 30 seconds, 155 s in all.
 */
export function registrationWaits(r: {
  attempts: number;
  delayMs: number;
  maxDelayMs?: number | undefined;
}): number[] {
  const cap = r.maxDelayMs ?? Math.max(REGISTRATION_MAX_DELAY_MS, r.delayMs);
  return Array.from({ length: Math.max(0, r.attempts - 1) }, (_, i) =>
    Math.min(r.delayMs * 2 ** i, cap),
  );
}

const Access = z
  .object({
    provider: z
      .enum(ACCESS_PROVIDERS, {
        error: (i) =>
          i.input === "local" || i.input === "ssh-direct"
            ? `\`access.provider: ${String(i.input)}\` is gone: how the engine reaches the host is \`transport.provider\` (\`${i.input === "local" ? "local" : "ssh"}\`), and \`access.provider: none\` says nobody else reaches its pods over a network`
            : `one of ${ACCESS_PROVIDERS.join(", ")}`,
      })
      .describe(
        "How other people reach the host and its pods. `tailscale`: the host and each pod join your tailnet as devices, and the engine reaches the host over it too. `none` (default): no network of its own; on `transport.provider: local` a pod is opened with `hq container shell`, and on `transport.provider: ssh` the engine logs in on the host's public address and a pod is reached with the ssh line `container provision` prints.",
      ),
    tailscale: z
      .object({
        tag: z
          .string()
          .regex(
            /^tag:[a-z0-9-]+$/,
            "a Tailscale ACL tag such as `tag:dev-env`",
          ),
        oauthFrom: TailscaleOAuth,
        podTag: z
          .string()
          .regex(
            /^tag:[a-z0-9-]+$/,
            "a Tailscale ACL tag such as `tag:dev-pod`",
          )
          .optional()
          .describe(
            "The tag developers' pods join with. Default: `tag`, the host's own. With a tag of their own the tailnet policy can say people reach pods and nothing from the host or a pod reaches anyone (`hq setup tailnet-policy` prints and checks it). A device keeps the tag it joined with until it joins again.",
          ),
        group: TailnetGroup.optional().describe(
          "The tailnet group of this team's people, such as `group:acme-devs`. With several teams on one tailnet each names its own group and the policy lets that group reach that team's pods and no one else's (`hq setup tailnet-policy --against`). Default: every member of the tailnet.",
        ),
        registration: z
          .object({
            attempts: z
              .int()
              .min(1, "must make at least one registration check")
              .max(12, "must not make more than 12 registration checks"),
            delayMs: z
              .int()
              .min(0, "must not use a negative registration delay")
              .max(
                60_000,
                "must not delay registration checks by more than 60 seconds",
              )
              .describe(
                "The wait after the first check that finds nothing. Each wait after it doubles, up to `maxDelayMs`.",
              ),
            maxDelayMs: z
              .int()
              .min(0, "must not use a negative registration delay")
              .max(
                60_000,
                "must not delay registration checks by more than 60 seconds",
              )
              .optional()
              .describe(
                "The longest single wait. Default: 30 000, or `delayMs` when that is longer. Equal to `delayMs`, every wait is the same.",
              ),
          })
          .strict()
          .default({ attempts: REGISTRATION_ATTEMPTS, delayMs: 5_000 })
          .superRefine((registration, ctx) => {
            if (
              registration.maxDelayMs !== undefined &&
              registration.maxDelayMs < registration.delayMs
            ) {
              ctx.addIssue({
                code: "custom",
                path: ["maxDelayMs"],
                message: "must not be shorter than delayMs",
              });
              return;
            }
            const total = registrationWaits(registration).reduce(
              (a, b) => a + b,
              0,
            );
            if (total > REGISTRATION_WINDOW_MS) {
              ctx.addIssue({
                code: "custom",
                path: ["delayMs"],
                message:
                  "the registration retry window must not exceed 5 minutes",
              });
            }
          }),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (a.provider === "tailscale" && !a.tailscale) {
      ctx.addIssue({
        code: "custom",
        path: ["tailscale"],
        message:
          "`access.provider: tailscale` needs an `access.tailscale` block (tag, oauthFrom)",
      });
    }
    if (a.provider !== "tailscale" && a.tailscale)
      ctx.addIssue({
        code: "custom",
        path: ["tailscale"],
        message: "`access.tailscale` belongs to `access.provider: tailscale`",
      });
  });

const Secrets = z
  .object({
    provider: z
      .enum(["orchestrator", "factory-secrets", "aws-secrets-manager"])
      .describe(
        experimental(
          "Where `secret:NAME` references resolve. `orchestrator`: the host's own encrypted secret store, kept beside its state (the reference deployment; CI needs only the state token). `factory-secrets`: a JSON name→value map handed to the workflow as ONE secret. `aws-secrets-manager`: one secret per name in your AWS account's Secrets Manager, read with the runner's own AWS credentials (a role, with `state.orchestrator.oidc`).",
          "`aws-secrets-manager`",
        ),
      ),
    awsSecretsManager: z
      .object({
        region: z
          .string()
          .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "an AWS region such as `eu-west-1`")
          .describe("The region the secrets are kept in."),
        prefix: z
          .string()
          .regex(
            /^[A-Za-z0-9_+=.@-]+(\/[A-Za-z0-9_+=.@-]+)*$/,
            "a path of letters, digits and _+=.@- with no leading or trailing slash",
          )
          .max(256)
          .optional()
          .describe(
            "Each name is the secret `<prefix>/<NAME>`. Default `orchestrator/<host id>`. An IAM policy scoped to `<prefix>/*` is the runner's whole access.",
          ),
        kmsKeyId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The KMS key (id, ARN or alias) a secret `hq secrets set` creates is encrypted with; default the service's own key.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "`secrets.provider: aws-secrets-manager`: where in AWS the secrets are. Required for it, refused otherwise.",
      ),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.provider === "aws-secrets-manager" && !s.awsSecretsManager)
      ctx.addIssue({
        code: "custom",
        path: ["awsSecretsManager"],
        message:
          "`secrets.provider: aws-secrets-manager` needs an `awsSecretsManager` block (region)",
      });
    if (s.provider !== "aws-secrets-manager" && s.awsSecretsManager)
      ctx.addIssue({
        code: "custom",
        path: ["awsSecretsManager"],
        message:
          "`awsSecretsManager` belongs to `secrets.provider: aws-secrets-manager`",
      });
  });

const State = z
  .object({
    provider: z
      .enum(["orchestrator"])
      .describe(
        "Where the host's state lives. `orchestrator`: a bucket in your own Cloudflare account (the reference deployment). State necessarily holds host secrets (SSH key, tunnel token); the control is WHO holds the backend and the decryption key (docs/byoc.md).",
      ),
    orchestrator: z
      .object({
        backend: z
          .enum(STATE_BACKENDS, {
            error: (i) => {
              const was: Record<string, string> = {
                cloudflare: "r2",
                local: "file",
                aws: "s3",
              };
              const now = was[String(i.input)];
              return now
                ? `\`${String(i.input)}\` is now \`${now}\` (the backend is named for where the state lives: \`file\`, \`s3\` or \`r2\`)`
                : `one of ${STATE_BACKENDS.join(", ")}`;
            },
          })
          .default("r2")
          .describe(
            experimental(
              "Where the state lives. `r2`: a bucket in your own Cloudflare account (needs `accountId` and the `REPLICATOR_STATE_TOKEN` the runner passes). `file`: the data folder of the user who runs the verbs, `$XDG_DATA_HOME/hq/state` (needs no account and no token; the state and the encrypted secrets stay on that one machine, so back it up). `ephemeral`: the runtime folder of that user, `$XDG_RUNTIME_DIR/hq/state` (else `<tmp>/hq-<uid>/state`), for a machine that is thrown away with the host on it (a CI runner, an agent's sandbox): the state ends with the machine unless `hq state export` takes it along. `s3`: a bucket in your AWS account in `region`, opened with the ambient AWS credentials (environment, profile or role); no Cloudflare account is involved.",
              "`s3`",
            ),
          ),
        accountId: z
          .string()
          .regex(/^[0-9a-f]{32}$/, "a Cloudflare account id (32 hex digits)")
          .optional()
          .describe(
            "The Cloudflare account that holds the state bucket (`backend: r2`). An identifier, not a credential; the credential is the `REPLICATOR_STATE_TOKEN` the runner passes.",
          ),
        region: z
          .string()
          .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "an AWS region such as `eu-west-1`")
          .optional()
          .describe(
            "`backend: s3`: the region of the state bucket. Required for `s3`, refused otherwise.",
          ),
        oidc: z
          .object({
            roleArn: z
              .string()
              .regex(
                /^arn:aws(-cn|-us-gov)?:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/,
                "an IAM role ARN such as `arn:aws:iam::123456789012:role/orchestrator-state`",
              )
              .describe(
                "The role the runner assumes with its identity token. An identifier, not a credential: the role's trust policy names the repository (and branch or environment) that may assume it, and its permissions are the state bucket's.",
              ),
            audience: z
              .string()
              .min(1)
              .default("sts.amazonaws.com")
              .describe(
                "The `aud` claim of the identity token the runner mints; the role's trust policy must accept it.",
              ),
            sessionName: z
              .string()
              .regex(/^[A-Za-z0-9+=,.@_-]{2,64}$/)
              .optional()
              .describe(
                "The role session's name, which the cloud's audit log shows. Default: `orchestrator-<host id>`.",
              ),
          })
          .strict()
          .optional()
          .describe(
            experimental(
              "`backend: s3` only: open the state with a role the runner assumes through its identity token (GitHub Actions `id-token: write`, or a token file), instead of keys the environment holds. The engine swaps the token for short-lived credentials before it opens the state; the spec, the store and the repository hold no key.",
            ),
          ),
        app: z
          .string()
          .regex(/^[a-z][a-z0-9-]*$/)
          .default("orchestrator-host")
          .describe(
            "The name the state is kept under: `<app>/<host id>`. Never change it after the first deploy: the state and the secrets stored beside it are keyed by it.",
          ),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.provider === "orchestrator" && !s.orchestrator) {
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator"],
        message:
          "`state.provider: orchestrator` needs a `state.orchestrator` block (`accountId` for an `r2` bucket, or `backend: file` or `ephemeral`)",
      });
    }
    const r = s.orchestrator;
    if (r && r.backend === "s3" && !r.region)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "region"],
        message: "`state.orchestrator.backend: s3` needs `region`",
      });
    if (r && r.backend !== "s3" && r.region)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "region"],
        message: "`region` belongs to `state.orchestrator.backend: s3`",
      });
    if (r && r.backend === "s3" && r.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "accountId"],
        message:
          "`state.orchestrator.backend: s3` keeps the state in your AWS account; `accountId` belongs to an `r2` bucket",
      });
    if (r && r.backend !== "s3" && r.oidc)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "oidc"],
        message:
          "`state.orchestrator.oidc` assumes an AWS role: it belongs to `state.orchestrator.backend: s3`",
      });
    if (r && r.backend === "r2" && !r.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "accountId"],
        message: "`state.orchestrator.backend: r2` needs `accountId`",
      });
    if (r && (r.backend === "file" || r.backend === "ephemeral") && r.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "accountId"],
        message: `\`state.orchestrator.backend: ${r.backend}\` keeps the state in a folder; \`accountId\` belongs to an \`r2\` bucket`,
      });
  });

/**
 * One `resources.upstash[]` entry — EXACTLY ONE of two forms (a discriminated
 * shape without a discriminator key: the presence of `existing` IS the
 * discriminator, and the two forms are `.strict()` so a key from the other
 * form is refused rather than ignored):
 *
 *   - `existing` — a database that ALREADY EXISTS and is not the host
 *     stack's to create or destroy. The program declares NO resource for it; the container
 *     engine takes the two REST exports straight from the references (the
 *     token is always a `secret:NAME`; the URL is a `secret:NAME` or the
 *     plain `https://…upstash.io` endpoint, which is not a credential);
 *     `resources destroy` refuses it. This is what lets a host reuse a
 *     database another environment owns without holding an Upstash
 *     management key at all — a host can reuse the one that two other
 *     environments already share (no new credentials).
 *   - the CREATE form (`databaseName`, `primaryRegion`, `credentialsFrom`) —
 *     the host program creates a global database `{ protect: true }` with
 *     the management credential (`UPSTASH_EMAIL` / `UPSTASH_API_KEY`), and
 *     the container engine reads its REST url + token back from the
 *     management API by database name. For adopters who own a management
 *     key and want the factory to own the database.
 */
const UpstashName = Slug.describe(
  "The logical name manifests reference in `resources.upstash[].name`.",
);

/** `https://…` — an Upstash REST endpoint spelled in the clear (it is an address, not a credential). */
const UPSTASH_REST_URL_PATTERN = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/?$/;
/**
 * `secret:NAME` OR the plain endpoint. ONE regex rather than
 * `z.union([SecretRef, url])`: zod 4 forwards a lone non-aborted branch's
 * issues verbatim, and a nested `invalid_union` ABORTS its branch — so a bad
 * url would have surfaced as the OTHER form's `Unrecognized key: "existing"`.
 * A single regex fails softly and the outer union's error function gets to
 * name the field.
 */
const UPSTASH_REST_URL_FROM_PATTERN = new RegExp(
  `^(?:${SECRET_REF_PATTERN.source.slice(1, -1)}|${UPSTASH_REST_URL_PATTERN.source.slice(1, -1)})$`,
);

const UpstashExisting = z
  .object({
    name: UpstashName,
    existing: z
      .object({
        restUrlFrom: z
          .string()
          .regex(
            UPSTASH_REST_URL_FROM_PATTERN,
            "`secret:NAME` or a plain `https://<db>.upstash.io` REST endpoint",
          )
          .describe(
            "The REST endpoint: `secret:NAME` (a name in the secrets provider) or the plain `https://<db>.upstash.io` URL — an address, not a credential.",
          ),
        restTokenFrom: SecretRef.describe(
          "The REST token: always `secret:NAME`, never a value.",
        ),
      })
      .strict()
      .describe(
        "A database you already run. The host stack declares no resource; `resources destroy` refuses it (not ours to destroy).",
      ),
  })
  .strict();

const UpstashCreate = z
  .object({
    name: UpstashName,
    databaseName: Slug.optional().describe(
      "The Upstash database name. Defaults to `{namePrefix}-{name}`. Immutable after create: changing it plans a replace.",
    ),
    primaryRegion: z
      .string()
      .default("us-east-1")
      .describe(
        "Primary region of the global database (legacy `upstashRegion`).",
      ),
    credentialsFrom: z
      .object({
        email: SecretRef.default("secret:upstashEmail"),
        apiKey: SecretRef.default("secret:upstashApiKey"),
      })
      .strict()
      .default({
        email: "secret:upstashEmail",
        apiKey: "secret:upstashApiKey",
      })
      .describe(
        "The Upstash management API credential that creates the database (the provider reads UPSTASH_EMAIL / UPSTASH_API_KEY).",
      ),
  })
  .strict();

const CREATE_FORM_KEYS = ["databaseName", "primaryRegion", "credentialsFrom"];

const UpstashEntry = z.union([UpstashExisting, UpstashCreate], {
  // Both branches are `.strict()`, so an entry that mixes the two forms
  // fails BOTH with an "unrecognized key" — one message per form is noise;
  // say what the rule is instead. Any other failure (a bad ref, a typo in a
  // single-form entry) is reported by the branch the entry evidently meant.
  error: (issue) => {
    const input = issue.input as Record<string, unknown> | undefined;
    const mixed =
      !!input &&
      typeof input === "object" &&
      "existing" in input &&
      CREATE_FORM_KEYS.some((k) => k in input);
    if (mixed)
      return `an upstash entry is EITHER \`existing: { restUrlFrom, restTokenFrom }\` OR the create form (${CREATE_FORM_KEYS.join(", ")}) — never both (found \`existing\` beside ${CREATE_FORM_KEYS.filter((k) => k in input).join(", ")})`;
    const branch =
      input && typeof input === "object" && "existing" in input ? 0 : 1;
    const errors =
      (issue as { errors?: z.core.$ZodIssue[][] }).errors?.[branch] ?? [];
    return errors.length
      ? errors
          .map(
            (e) => (e.path.length ? `${e.path.join(".")}: ` : "") + e.message,
          )
          .join("; ")
      : "an upstash entry is `{ name, existing: { restUrlFrom, restTokenFrom } }` or `{ name, databaseName?, primaryRegion?, credentialsFrom? }`";
  },
});

export type UpstashResource = z.output<typeof UpstashEntry>;
export type UpstashExistingResource = z.output<typeof UpstashExisting>;
export type UpstashCreateResource = z.output<typeof UpstashCreate>;

/** The `existing` form — no stack resource, no management credential, not ours to destroy. */
export function isExistingUpstash(
  db: UpstashResource,
): db is UpstashExistingResource {
  return "existing" in db;
}

/**
 * Shared cloud backends the HOST provides and its containers consume
 * (`resources.r2[]`/`resources.upstash[]` are host-stack resources
 * with `{ protect: true }`). Declared HERE, by the host owner, because they
 * live on the host STACK: a manifest names one by `name` and maps its exports
 * to env vars (`factory.ts` Resources), but cannot create one — a `factory
 * host up` run by the owner has no manifest in hand, and a bucket that only
 * one caller repo's file knows about would be planned for deletion the first
 * time the owner ran `up` without it.
 *
 * `protect: true` and NO delete hook: `hq host down` refuses
 * while these exist; `hq resources destroy --host H --name N` is the
 * only path that empties and deletes one.
 */
const HostResources = z
  .object({
    r2: z
      .array(
        z
          .object({
            name: Slug.describe(
              "The bucket name, exactly as manifests reference it in `resources.r2[].name`.",
            ),
            location: z
              .enum(["WNAM", "ENAM", "WEUR", "EEUR", "APAC", "OC"])
              .default("WNAM")
              .describe("R2 location hint. Immutable after create."),
            credentialsFrom: z
              .object({
                accessKeyId: SecretRef.default("secret:R2_ACCESS_KEY_ID"),
                secretAccessKey: SecretRef.default(
                  "secret:R2_SECRET_ACCESS_KEY",
                ),
              })
              .strict()
              .default({
                accessKeyId: "secret:R2_ACCESS_KEY_ID",
                secretAccessKey: "secret:R2_SECRET_ACCESS_KEY",
              })
              .describe(
                "The S3-API token pair for this bucket (an R2 API token is not a Pulumi resource; it is minted once in the dashboard and held in the secrets provider). Read by containers via `exports` and by `hq resources destroy` to empty the bucket.",
              ),
          })
          .strict(),
      )
      .default([]),
    upstash: z
      .array(UpstashEntry)
      .default([])
      .describe(
        "Redis databases the host provides. Each entry is EITHER `existing` (a database you already run; the host stack declares nothing) OR the create form (the host program creates it; needs the Upstash management credential).",
      ),
  })
  .strict()
  .superRefine((r, ctx) => {
    const seen = new Set<string>();
    for (const [i, b] of r.r2.entries()) {
      if (seen.has(`r2:${b.name}`))
        ctx.addIssue({
          code: "custom",
          path: ["r2", i, "name"],
          message: `r2 bucket \`${b.name}\` listed twice`,
        });
      seen.add(`r2:${b.name}`);
    }
    for (const [i, d] of r.upstash.entries()) {
      if (seen.has(`upstash:${d.name}`))
        ctx.addIssue({
          code: "custom",
          path: ["upstash", i, "name"],
          message: `upstash database \`${d.name}\` listed twice`,
        });
      seen.add(`upstash:${d.name}`);
    }
  });

const GithubLogin = z
  .string()
  .regex(/^[A-Za-z0-9-]{1,39}$/, "a GitHub organisation login");

/** What the server takes as a board's name (`apps/gateway/lib/gate.mjs`): lower-case letters, digits and dashes, at most 63. */
const BoardName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,62}$/,
    "a board name (lower-case letters, digits and dashes, at most 63)",
  );

/** `org/team-slug`: the organisation login and the slug in the team's GitHub address (lower case; a capital is read as lower case). */
const TeamRef = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/,
    "`org/team-slug`: the organisation and the slug in the team's GitHub address",
  );

/** A gateway's name among other gateways (`gateway.identity.id`, a peer's `id`): the shape of an id in the app's `GATEWAYS`. */
const PeerId = z
  .string()
  .regex(
    PEER_ID_PATTERN,
    "a gateway name: lower-case letters, digits and dashes, 1 to 32, starting and ending with a letter or a digit",
  );

/** A peer's public key: `ed25519:` and the 32 raw bytes in base64url (what `hq setup peer` prints). */
const PeerKey = z
  .string()
  .regex(
    PEER_KEY_PATTERN,
    "`ed25519:` and the public key in base64url (43 characters), as the other gateway publishes it",
  );

/**
 * `gateway.identity`: this gateway's name among other gateways, and the key it signs with. The
 * private key is a stored value of the host, never in the spec.
 */
const GatewayIdentity = z
  .object({
    id: PeerId.describe(
      "The name this gateway signs its peer tokens with and the peers pin: the `iss` of every token it sends. Lower-case letters, digits and dashes.",
    ),
    keyFrom: gatewayRef("GATEWAY_IDENTITY_KEY"),
  })
  .strict();

/** `gateway.peers[]`: another gateway this one talks to, pinned by its public key. */
const GatewayPeer = z
  .object({
    id: PeerId.describe(
      "The name the peer signs with (its `gateway.identity.id`). Tokens that name another gateway are refused.",
    ),
    origin: z
      .string()
      .regex(
        /^https:\/\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/,
        "an https origin: `https://host`, lower case, no path",
      )
      .describe(
        "Where the peer's gateway answers (`https://<its gateway.host>`): an https origin, no path.",
      ),
    key: z
      .union([PeerKey, z.array(PeerKey).min(1).max(2)])
      .describe(
        "The peer's public key (`ed25519:<base64url>`), or a list of two while the peer rotates its key: both are accepted, and the `kid` in a token picks.",
      ),
    vouch: z
      .array(TeamRef)
      .max(50)
      .optional()
      .describe(
        "The teams (`org/team-slug`) of YOUR organisations this gateway answers membership questions about, for this peer. Default none: the peer learns of no team of yours.",
      ),
    link: z
      .boolean()
      .optional()
      .describe(
        "`false`: no board is read through this peer by default (its people use a board of yours by signing in to it directly, so the content never passes through the peer's gateway). A `boardPeers` entry may say otherwise. Default true.",
      ),
  })
  .strict();

/** `gateway.boardPeers.<board>[]`: a team of a peer that may use one board. */
const GatewayBoardPeer = z
  .object({
    peer: PeerId.describe("The `id` of a peer declared in `gateway.peers`."),
    team: TeamRef.describe(
      "The team of the PEER's organisation (`org/team-slug`) whose members may use the board. The peer answers whether a person is in it; this gateway's own GitHub App need not be installed there.",
    ),
    can: z
      .string()
      .superRefine((v, ctx) => {
        const problem = peerCeilingProblem(v);
        if (problem !== undefined)
          ctx.addIssue({ code: "custom", message: `\`can\` ${problem}` });
      })
      .optional()
      .describe(
        "The most the peer's people may do on the board, in the board's own form (`*=read,post,react,label`, the default). It is a ceiling over the board's own grants and never includes `manage`.",
      ),
    link: z
      .boolean()
      .optional()
      .describe(
        "`false`: this team uses the board by signing in to this gateway directly, and not through a link from the peer's gateway. Default: the peer's `link`, else true.",
      ),
  })
  .strict();

/**
 * `gateway.cluster`: this host's gateway is a node of a cluster. The bucket is
 * `s3://<bucket>/[prefix/]`; with no prefix the gateway's own public host name is
 * the prefix (`clusterIdentity`).
 */
const GatewayCluster = z
  .object({
    bucket: z
      .string()
      .regex(
        /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](\/[A-Za-z0-9._-]+)*\/?$/,
        "`s3://<bucket>/` or `s3://<bucket>/<prefix>/`",
      )
      .describe(
        "The S3-compatible bucket the nodes share, `s3://<bucket>/[prefix/]`. A bucket may hold many gateways, each under its own prefix; with no prefix the gateway's own public host name (`gateway.host`) is the prefix, so all hosts of one gateway share it.",
      ),
    endpoint: z
      .string()
      .regex(
        /^https?:\/\/[^\s/]+(:\d+)?\/?$/,
        "an address such as `https://<account>.r2.cloudflarestorage.com`",
      )
      .refine(
        (v) => v.startsWith("https://") || isLoopbackUrl(v),
        "must be https (http is for a store on the same machine only)",
      )
      .optional()
      .describe(
        "The https address of an S3-compatible store (R2, MinIO). Unset, the bucket is on AWS itself.",
      ),
    region: z
      .string()
      .regex(/^[a-z0-9-]{2,30}$/, "a region such as `auto` or `eu-west-1`")
      .default("auto")
      .describe("The store's region (default `auto`, what R2 takes)."),
    port: z
      .int()
      .min(1024, "must be 1024 to 65535")
      .max(65535, "must be 1024 to 65535")
      .refine(
        (p) => !GATEWAY_RESERVED_PORTS.includes(p),
        `is a port the gateway already answers on (${GATEWAY_RESERVED_PORTS.join(", ")})`,
      )
      .default(GATEWAY_CLUSTER_DEFAULT_PORT)
      .describe(
        "The cluster port the nodes talk to each other on (default 7000). It is published on this host's tailnet address only: not on the public address and not to any pod.",
      ),
    advertise: z
      .string()
      .regex(
        /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/,
        "a host name or an address, without a port",
      )
      .optional()
      .describe(
        "The name or address the OTHER nodes reach this node on (default: this host's `id`, its name on the tailnet). Set it when the gateway's container cannot resolve that name; use the host's tailnet address.",
      ),
    tunnelOwner: Slug.optional().describe(
      "The `id` of the host of this gateway that owns the tunnel its public name points at; every host of the gateway names the same one. The owner creates the tunnel and the gateway's DNS record, and every host of the gateway (the owner too) runs a client of that tunnel, so the name reaches whichever host is up. Left out, each host keeps the gateway's name on its own tunnel. Needs `ingress.provider: cloudflare-tunnel`, on the same Cloudflare account on every host.",
    ),
    keyFrom: gatewayRef("GATEWAY_CLUSTER_KEY"),
    accessKeyIdFrom: gatewayRef("GATEWAY_CLUSTER_ACCESS_KEY_ID"),
    secretAccessKeyFrom: gatewayRef("GATEWAY_CLUSTER_SECRET_ACCESS_KEY"),
  })
  .strict();

/** `http://127.0.0.1:9000`: an address on this machine, the one place the server takes http. */
function isLoopbackUrl(v: string): boolean {
  try {
    const h = new URL(v).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  } catch {
    return false;
  }
}

/** `gateway.tools`: a tools server beside the gateway, which signs its people in to it. */
const GatewayTools = z
  .object({
    host: z
      .string()
      .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "a fully-qualified hostname")
      .describe(
        "The hostname the tools server answers, under one of `dns.zones`. For example `tools.example.com`.",
      ),
    label: z
      .string()
      .min(1)
      .max(60)
      .regex(/^[^\n\r']+$/, "is one line with no single quote")
      .default("Connectors")
      .describe("What the web app calls it."),
    image: ImageRef.default(TOOLS_IMAGE).describe(
      "The image it runs, with its digest. The default is the release this engine was tried with, so it moves with the engine; name another only to run a mirror of it.",
    ),
    secretFrom: gatewayRef("GATEWAY_TOOLS_SECRET"),
  })
  .strict();

/**
 * `gateway:` — the coordination server as a HOST-STACK SERVICE.
 *
 * `host converge` deploys `packages/orchestrator/host/docker-compose.gateway.yml` +
 * `packages/orchestrator/host/traefik.gateway.yml` only when this block is present; the DNS record
 * for `host` is a `{ protect: true }` host record. gateway
 * (`apps/gateway/` in this repository) is what the pods coordinate through:
 * GitHub sign-in, repository heads, agent presence, the boards, the
 * agents' MCP server, and the pod broker (git credentials per operation).
 *
 * Who may sign in is the FLEET's: push access to one of the repositories the
 * fleet lists (all of them are tracked), read from `factory.yml` at converge time, never repeated
 * here. Everything that IS a secret is a `secret:NAME` reference resolved on
 * the runner and delivered as a 0400 file — never in the compose file, never
 * in cloud-init, never as a stack output. The default names are the ones
 * already seeded in the stack, so no re-seeding is needed.
 */
const Gateway = z
  .object({
    host: z
      .string()
      .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "a fully-qualified hostname")
      .describe(
        "The hostname gateway answers (Traefik `Host()` rule + a protected CNAME to the tunnel). For example `api.example.com`.",
      ),
    image: z
      .string()
      .regex(
        /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/,
        "an image repository without a tag (`registry/namespace/name`)",
      )
      .optional()
      .describe(
        "The gateway image repository, no tag. Default: `<image.namespace>/factory-gateway`. Set it to run a mirror or a fork of the image; a private registry also needs `image.pull`.",
      ),
    imageTag: z
      .string()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, "a docker image tag")
      .describe(
        "Exact release tag of the gateway image (`gateway.image`, default `<image.namespace>/factory-gateway`). Rollback is the previous exact tag.",
      ),
    remote: z
      .boolean()
      .optional()
      .describe(
        experimental(
          "`true`: the gateway runs on ANOTHER host of the fleet (`host` is its public name). This host runs no gateway and publishes no record for it: it only asks that gateway whether a person may open a pod's page, over its public name, and its pods reach the broker the same way. The GitHub App and the broker secret must be the same as that host's (stored in this host's own store); the sign-in client and the connect key are the gateway host's alone. Default `false`. docs/fleet.md, \"Several hosts\".",
        ),
      ),
    app: z
      .object({
        serve: z
          .enum(["host", "external"])
          .default("external")
          .describe(
            "`external` (default): the app is published somewhere else and this host only points people at it. `host`: this host serves the app itself, from the gateway image, at the app's name (`app.<first dns zone>`), with its sign-in calls made to the gateway in-process. `host` needs an image release that carries the app (`gateway.imageTag`); a converge on an older one fails saying so and routes nothing.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "Who serves the web app people sign in to. Absent means `serve: external`, and the host renders exactly what it did before this key existed.",
      ),
    githubOrg: z
      .union([
        GithubLogin,
        z
          .array(GithubLogin)
          .min(1, "name at least one organisation")
          .max(20, "name at most 20 organisations"),
      ])
      .optional()
      .describe(
        "An extra gate: only active members of this organisation, or of any one of the organisations listed, may sign in. The repository gate (push access to a repository of the fleet) always applies.",
      ),
    boardTeams: z
      .record(
        BoardName,
        z.union([
          TeamRef,
          z.array(TeamRef).min(1, "name at least one team").max(20),
        ]),
      )
      .optional()
      .describe(
        "Boards tied to GitHub teams: `board-name: org/team-slug`, or a list of teams for a board that two teams share. Only the members of a board's team use that board (its address, the workspace of the same name, its hooks and the person's agents). It is read from GitHub with the GitHub App, which needs the organisation permission \"Members: read\" on each organisation named. A person still has to pass a sign-in gate.",
      ),
    boardGuests: z
      .record(
        BoardName,
        z.union([GithubLogin, z.array(GithubLogin).min(1).max(50)]),
      )
      .optional()
      .describe(
        "People of another team who use one board of yours: `board-name: login`, or a list of logins. A guest uses that board and nothing else of the gateway (no pods, no workspace, no tokens for other boards), and loses access at the next converge after the entry is removed. Turns GitHub sign-in on, so an admission gate must be set.",
      ),
    defaultManagers: z
      .array(GithubLogin)
      .min(1, "name at least one login")
      .max(50)
      .optional()
      .describe(
        "The logins who manage the gateway: they connect the team's apps (`tools`, which needs one named) and hold its default board. A default board made from now on lets every signed-in person read, post, react and label, and only these logins add, change or revoke its grants (an agent's token never does). With none listed nobody manages it: its grants stay as they were made, so list yourself.",
      ),
    narrowDefaultBoard: z
      .boolean()
      .optional()
      .describe(
        "Narrow a default board that already exists, once (default false). If its starting grant was never edited it becomes the member set (read, post, react, label) and `defaultManagers` get manage; if anyone edited it, nothing changes and the gateway logs why. Turn it off again after the gateway has started once.",
      ),
    identity: GatewayIdentity.optional().describe(
      experimental(
        "This gateway's name and signing key among other gateways (peers): it signs short-lived tokens that name it and the gateway they are for. The private key is a stored value of the host (`secret:gatewayIdentityKey`, minted with `hq secrets rotate GATEWAY_IDENTITY_KEY --yes`), the same on every node of a cluster. Needed when `peers` is set.",
      ),
    ),
    peers: z
      .array(GatewayPeer)
      .min(1, "name at least one peer")
      .max(50)
      .optional()
      .describe(
        experimental(
          "The other gateways this one talks to, each pinned by its public key. A gateway that lists no peer answers no peer; a request signed by a gateway that is not listed here is refused. Needs `identity`.",
        ),
      ),
    boardPeers: z
      .record(BoardName, z.array(GatewayBoardPeer).min(1).max(50))
      .optional()
      .describe(
        experimental(
          "The teams of a peer that may use one board of this gateway: `board-name: [{ peer, team, can?, link? }]`. The peer's people are not members of this gateway: on the board they are `gateway:peer:<peer>:<login>`, under the ceiling `can` (default `*=read,post,react,label`, never `manage`). A person of the peer's team signs in to this gateway as a guest of that board, or reads it through a link from the peer's gateway. Needs `peers`.",
        ),
      ),
    tools: GatewayTools.optional().describe(
      "Runs a tools server beside the gateway: connected accounts, tools and workflows the people of this host share, on the host itself. The gateway is its sign-in, so nobody makes a second account, and a person who loses access here is taken out of it. It takes about 1 GB of memory. Needs a public name (`ingress.provider` `cloudflare-tunnel`, `direct` or `caddy-direct`) and `runtime: compose`. docs/integrations.md.",
    ),
    cluster: GatewayCluster.optional().describe(
      "Makes this host one node of a gateway CLUSTER: several hosts that serve one gateway and keep serving when one of them is down or being updated. Every host of the gateway carries the same `bucket` and key and its own address on your tailnet.",
    ),
    admit: z
      .union([
        z.enum(["any", "all"]),
        z
          .object({
            entries: z
              .array(
                z
                  .string()
                  .regex(
                    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
                    "a fleet repository as `owner/name`",
                  ),
              )
              .default([])
              .describe(
                "Fleet repositories (`owner/name`) whose push access admits a person.",
              ),
            owners: z
              .array(z.string().regex(/^[a-z0-9][a-z0-9-]{0,38}$/))
              .default([])
              .describe(
                "Teams (the fleet's per-entry `owner`): push access to any repository owned by one of them admits a person.",
              ),
          })
          .strict()
          .refine((a) => a.entries.length + a.owners.length > 0, {
            message: "name at least one entry or owner",
          }),
      ])
      .optional()
      .describe(
        "Who the repository gate admits. `any` (default): push access to ANY enabled repository of the fleet. `all`: push access to EVERY enabled repository. `{ entries, owners }`: push access to any repository named, or owned by a named team, and no other repository counts.",
      ),
    tokenTtlDays: z
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe("Lifetime of a person's gateway token, in days (default 30)."),
    accessRecheckSeconds: z
      .int()
      .min(10)
      .max(86400)
      .optional()
      .describe(
        "How often a signed-in person's push access is asked of GitHub again (default 600). Losing push access on GitHub loses gateway within this window.",
      ),
    brokerTokenTtlDays: z
      .int()
      .min(1)
      .max(365)
      .optional()
      .describe(
        "Lifetime of the gateway token a pod gets from the broker, in days (default 7).",
      ),
    brokerEpoch: z
      .int()
      .min(0)
      .max(999_999_999)
      .optional()
      .describe(
        "The broker epoch (default 0): a counter that ends every pod's broker capability when it is raised, without rotating the broker secret. gateway accepts only capabilities minted at its epoch, so raise it here, converge, and re-provision the pods (`hq container provision`) to hand out new ones. Every provision also signs the capability an end date 90 days out, and gateway always checks an end date that is present, at every epoch: one that is wrong or past is refused. A capability with no end date (a pod provisioned by an older engine) is accepted unless `brokerRequireExpiry` is on, so a pod must be provisioned again within 90 days.",
      ),
    brokerRequireExpiry: z
      .boolean()
      .optional()
      .describe(
        "Refuse a broker capability that carries no end date (default false). Independent of `brokerEpoch`. Turn it on once every pod has been provisioned again by an engine that signs an end date, in this order: update the gateway, provision the pods again, then set this. While it is off, a leaked capability can be used without its end date and does not expire.",
      ),
    deviceFlow: z
      .boolean()
      .optional()
      .describe(
        "Whether the gateway runs GitHub's device flow for a client that cannot (default true: the CLI's `hq login` uses it). The two endpoints are open to anyone who can reach the gateway and hand out a code issued under your sign-in app, so a host nobody signs in to from a CLI sets this to false. Admission is checked after GitHub approves either way.",
      ),
    appFrom: z
      .object({
        appId: gatewayRef("GATEWAY_GITHUB_APP_ID"),
        privateKey: gatewayRef("GATEWAY_GITHUB_APP_KEY"),
      })
      .strict()
      .prefault({})
      .describe(
        "The GitHub App gateway acts as: its ONE GitHub credential. It answers the repository gate (`GET /repos/{repo}/collaborators/{login}/permission`) and mints the one-hour, one-repository installation tokens the broker hands pods. The App needs Contents: read and write on every repository a pod pushes, and must be installed on each. `privateKey` is the PEM GitHub issued, multi-line as it is.",
      ),
    brokerSecretFrom: gatewayRef("GATEWAY_BROKER_SECRET"),
    brokerSecretPreviousFrom: gatewayRef("GATEWAY_BROKER_SECRET_PREVIOUS"),
    githubClientIdFrom: gatewayRef("GATEWAY_GITHUB_CLIENT_ID"),
    githubClientSecretFrom: gatewayRef("GATEWAY_GITHUB_CLIENT_SECRET"),
    connectKeyFrom: gatewayRef("GATEWAY_CONNECT_KEY"),
    edgeSecretFrom: gatewayRef("GATEWAY_EDGE_SECRET"),
  })
  .strict();

/**
 * The rules of a host that is the machine the engine runs on (`transport.provider: local`). The engine
 * changes nothing on that machine outside the host's own folder and its containers: it owns no firewall,
 * opens no port and leaves the container engine's settings as the owner has them. So every key that
 * would do one of those is refused here, with the rule in the message, rather than ignored.
 */
type LocalHostProblem = { path: (string | number)[]; message: string };

/**
 * The front door of a host on a cluster is Traefik's Gateway, reached as `ingress.cluster` says, so the
 * ingress providers that front a machine's Traefik (a tunnel, a Traefik or Caddy that terminates TLS on the
 * machine's own ports) have nothing to front; `ingress.cluster` has no meaning on a machine; and a
 * certificate for the zones needs a zone.
 */
function clusterIngressProblems(h: {
  runtime: string;
  machine: { provider: string };
  ingress: {
    provider: string;
    cluster?: { tls?: { certManager?: unknown } | undefined } | undefined;
  };
  dns: { provider: string; zones: readonly string[] };
}): LocalHostProblem[] {
  const out: LocalHostProblem[] = [];
  // A cluster you already have has no address in its spec: it is the front door's load balancer's, which the
  // engine does not yet read back from the Service, so no DNS provider has a record to write. `manual` says
  // which record to make.
  if (
    h.runtime === "kubernetes" &&
    h.machine.provider === "existing" &&
    h.dns.provider !== "manual"
  )
    out.push({
      path: ["dns", "provider"],
      message: `a cluster you already have has no address for \`dns.provider: ${h.dns.provider}\` to write: the front door's load balancer gives it, and the engine does not read it back yet. Use \`manual\` (it names the one wildcard record per zone to make at that address)`,
    });
  if (h.runtime === "kubernetes" && h.ingress.provider !== "none")
    out.push({
      path: ["ingress", "provider"],
      message: `\`runtime: kubernetes\` reaches its front door through the cluster, which \`ingress.provider: ${h.ingress.provider}\` does not front: use \`none\`, and say how the cluster's front door is reached outside it with \`ingress.cluster\``,
    });
  if (h.runtime !== "kubernetes" && h.ingress.cluster)
    out.push({
      path: ["ingress", "cluster"],
      message:
        "`ingress.cluster` is how a cluster's front door is reached, and belongs to `runtime: kubernetes`",
    });
  if (h.ingress.cluster?.tls?.certManager && h.dns.zones.length === 0)
    out.push({
      path: ["ingress", "cluster", "tls", "certManager"],
      message:
        "`certManager` asks for a certificate for `*.<zone>` of each of `dns.zones`, and the host has none",
    });
  return out;
}

const ON_THIS_MACHINE =
  "`transport.provider: local` (this machine) or `machine.provider: kind` (a kind cluster on it)";

/** The host runs on the machine the engine runs on: its own Docker, or a kind cluster the engine makes there. */
function onThisMachine(h: {
  machine: { provider: string };
  transport: { provider: string };
}): boolean {
  return h.transport.provider === "local" || h.machine.provider === "kind";
}

/**
 * The `localhost` zone names this machine's loopback to whoever resolves it, so it belongs to a host that is
 * this machine, alone among its zones, with nothing to write (`manual`) and no ingress that would publish
 * those names to anyone else.
 */
function loopbackZoneProblems(h: {
  machine: { provider: string };
  transport: { provider: string };
  ingress: { provider: string };
  dns: { provider: string; zones: readonly string[] };
}): LocalHostProblem[] {
  if (!h.dns.zones.includes(LOOPBACK_ZONE)) return [];
  const why = `\`${LOOPBACK_ZONE}\` is the loopback of whoever resolves it`;
  const out: LocalHostProblem[] = [];
  if (!onThisMachine(h))
    out.push({
      path: ["dns", "zones"],
      message: `${why}, so only a host that is this machine (${ON_THIS_MACHINE}) can use it`,
    });
  if (h.ingress.provider !== "none" && h.ingress.provider !== "tailnet")
    out.push({
      path: ["ingress", "provider"],
      message: `${why}, and \`${h.ingress.provider}\` would publish its names to other people: use \`none\` or \`tailnet\` (which publishes the gateway and the app, never a name of the zone), or a zone of your own`,
    });
  if (h.dns.provider !== "manual")
    out.push({
      path: ["dns", "provider"],
      message: `${why}, so there is no record to write: use \`dns.provider: manual\``,
    });
  if (h.dns.zones.length > 1)
    out.push({
      path: ["dns", "zones"],
      message: `${why}, so it is the host's only zone`,
    });
  return out;
}

/**
 * An image under `localhost/` exists only on the machine that built it (`hq host images`): a host
 * that names one must be that machine, and there is no registry to hold a pull token for.
 */
function machineImageProblems(h: {
  machine: { provider: string };
  transport: { provider: string };
  image?:
    | {
        namespace?: string | undefined;
        netImage?: string | undefined;
        signedBy?: string | undefined;
        baseRegistry?: string | undefined;
        pull?: unknown;
      }
    | undefined;
  gateway?: { image?: string | undefined } | undefined;
}): LocalHostProblem[] {
  const named: [(string | number)[], string | undefined][] = [
    [["image", "namespace"], h.image?.namespace],
    [["image", "netImage"], h.image?.netImage],
    [["gateway", "image"], h.gateway?.image],
  ];
  const out: LocalHostProblem[] = [];
  let any = false;
  for (const [path, ref] of named) {
    if (ref === undefined || !isMachineImage(ref)) continue;
    any = true;
    if (!onThisMachine(h))
      out.push({
        path,
        message: `\`${ref}\` is an image built on one machine (\`localhost/…\`), and only a host that is that machine can run it: use ${ON_THIS_MACHINE}, or a registry your image pipeline pushes to`,
      });
  }
  if (any && h.image?.pull !== undefined)
    out.push({
      path: ["image", "pull"],
      message:
        "images under `localhost/` are built on this machine and never pulled, so there is no registry to hold a pull token for: remove `image.pull`",
    });
  if (!any && h.image?.baseRegistry !== undefined)
    out.push({
      path: ["image", "baseRegistry"],
      message:
        "`image.baseRegistry` is where `hq host images` pulls the base of a build on this machine, and this host builds none (its images come from a registry): remove it, or name the images under `localhost/`",
    });
  // A registry image runs only with a signature from the pipeline that built it, and only the host's
  // owner can say who signs the image they chose: whichever of the namespace, the net image and the
  // gateway image is a registry's names its registry, and the signer is never assumed for it.
  const registryNamed = named.find(
    ([, ref]) => ref !== undefined && !isMachineImage(ref),
  );
  if (registryNamed !== undefined && h.image?.signedBy === undefined) {
    const [path, ref] = registryNamed;
    out.push({
      path: ["image", "signedBy"],
      message: `\`${path.join(".")}\` names a registry image (${ref}), and a host runs an image from a registry only when its signature says who built it: set \`image.signedBy\` to the GitHub repository and the branch whose \`images.yml\` pushes it (\`acme/hq@main\`)`,
    });
  }
  return out;
}

/**
 * `ingress.provider: tailnet`: the gateway and the app of THIS machine on one tailnet device of their own. The
 * device's name is `ingress.tailnet.device`, else `<host id>-gateway`, and `<name>.<tailnet>` is the gateway's
 * `gateway.host`, so the origins are known before the device exists; the pods keep their `localhost` names on
 * the machine's loopback.
 */
function tailnetHostProblems(h: {
  id: string;
  transport: { provider: string };
  ingress: {
    provider: string;
    tailnet?: { domain: string; device?: string | undefined } | undefined;
  };
  dns: { zones: readonly string[] };
  gateway?:
    | {
        host: string;
        remote?: boolean | undefined;
        cluster?: unknown;
        app?: { serve?: "host" | "external" } | undefined;
      }
    | undefined;
}): LocalHostProblem[] {
  if (h.ingress.provider !== "tailnet") return [];
  const out: LocalHostProblem[] = [];
  const on = "`ingress.provider: tailnet`";
  if (h.transport.provider !== "local")
    out.push({
      path: ["ingress", "provider"],
      message: `${on} puts the gateway of THIS machine on your tailnet (${ON_THIS_MACHINE}); a server joins the tailnet itself, with \`access.provider: tailscale\``,
    });
  if (!h.gateway) {
    out.push({
      path: ["gateway"],
      message: `${on} fronts the gateway and the app, and this host has no \`gateway:\` block: add one (\`gateway.host\` is \`${tailnetGatewayHost(h) ?? "<host id>-gateway.<tailnet>"}\`)`,
    });
    return out;
  }
  if (h.gateway.remote || h.gateway.cluster)
    out.push({
      path: ["gateway", h.gateway.remote ? "remote" : "cluster"],
      message: `${on} fronts the gateway that runs on this machine alone: drop \`gateway.${h.gateway.remote ? "remote" : "cluster"}\``,
    });
  if (!hostServesApp({ gateway: h.gateway }))
    out.push({
      path: ["gateway", "app", "serve"],
      message: `${on} serves the app on its device's second port, so \`gateway.app.serve\` is \`host\``,
    });
  const device = h.ingress.tailnet?.device;
  // The host's own device is `<id>` (or `<id>-<n>` when the name was taken): a gateway device that took
  // either would be pruned with it, or prune it.
  if (
    device !== undefined &&
    (device === h.id ||
      (device.startsWith(`${h.id}-`) &&
        /^\d+$/.test(device.slice(h.id.length + 1))))
  )
    out.push({
      path: ["ingress", "tailnet", "device"],
      message: `${on} names the gateway's device \`${device}\`, which is how the host's own device is named (\`${h.id}\`, \`${h.id}-<n>\`): choose another name`,
    });
  const want = tailnetGatewayHost(h);
  if (want !== undefined && h.gateway.host !== want)
    out.push({
      path: ["gateway", "host"],
      message: `${on} gives the gateway's device the name \`${want}\` (${device !== undefined ? "`ingress.tailnet.device`" : "the host id, `-gateway`"}, your tailnet's name): \`gateway.host\` is \`${h.gateway.host}\``,
    });
  if (!h.dns.zones.includes(LOOPBACK_ZONE))
    out.push({
      path: ["dns", "zones"],
      message: `${on} publishes no name of a zone: the pods of this machine answer under \`${LOOPBACK_ZONE}\`, so \`dns.zones\` is \`[${LOOPBACK_ZONE}]\``,
    });
  return out;
}

function localHostProblems(h: {
  machine: {
    firewall: {
      ssh?: boolean | undefined;
      sshFrom?: readonly string[] | undefined;
      mosh: boolean;
      web?: boolean | undefined;
      host?: boolean | undefined;
    };
  };
  transport: {
    provider: string;
    local?: { port?: number | undefined } | undefined;
  };
  ingress: { provider: string };
  access: { provider: string };
  security?: { userns: string } | undefined;
}): LocalHostProblem[] {
  const out: LocalHostProblem[] = [];
  if (h.transport.provider !== "local") return out;
  const port = h.transport.local?.port;
  if (
    port !== undefined &&
    port !== 80 &&
    h.ingress.provider !== "none" &&
    h.ingress.provider !== "tailnet"
  )
    out.push({
      path: ["transport", "local", "port"],
      message: `\`transport.local.port\` sets where the web answers with \`ingress.provider: none\` or \`tailnet\`; \`${h.ingress.provider}\` reaches this machine on port 80: remove the port, or use \`none\``,
    });
  if (h.access.provider === "tailscale")
    out.push({
      path: ["access", "provider"],
      message: `${ON_THIS_MACHINE} is someone's own machine, and the engine does not join it to a tailnet (that would replace the tailnet identity the machine has): use \`access.provider: none\``,
    });
  if (h.ingress.provider === "direct" || h.ingress.provider === "caddy-direct")
    out.push({
      path: ["ingress", "provider"],
      message: `${ON_THIS_MACHINE} opens no port, and \`${h.ingress.provider}\` serves the web on this machine's TCP/80 and TCP/443: use \`none\`, \`tailnet\` or \`cloudflare-tunnel\`, which need no open port`,
    });
  const fw = h.machine.firewall;
  const opened = [
    fw.ssh === true && "ssh",
    fw.sshFrom && "sshFrom",
    fw.web === true && "web",
    fw.host === true && "host",
    fw.mosh && "mosh",
  ].filter((k): k is string => typeof k === "string");
  for (const key of opened)
    out.push({
      path: ["machine", "firewall", key],
      message: `\`machine.firewall.${key}\` changes a firewall, and on ${ON_THIS_MACHINE} the engine owns none and leaves this machine's own alone: drop it`,
    });
  if (h.security?.userns === "remap")
    out.push({
      path: ["security", "userns"],
      message: `\`security.userns: remap\` rewrites the container engine's settings, and on ${ON_THIS_MACHINE} they are the machine owner's: drop it, or set it in the engine yourself`,
    });
  return out;
}

export const HostSpecSchema = z
  .strictObject(
    {
      id: Slug.describe(
        "Host id. Names the host's stack in the orchestrator's state, the DNS ownership tag (`managed-by=factory/<id>`) and the Tailscale device.",
      ),
      namePrefix: Slug.describe(
        "Prefix for every cloud resource name (`{namePrefix}-key`, `{namePrefix}-firewall`, the server and tunnel are `{namePrefix}` itself). A prefix carries NAMES, never state: a host may keep the prefix of the stack it replaces, so a fresh host answers under the same names.",
      ),
      providers: z
        .record(
          z
            .string()
            .regex(
              /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/,
              "a provider package name (`digitalocean`, `@pulumiverse/scaleway`)",
            ),
          z.string().regex(/^\d+\.\d+\.\d+$/, "an exact version (`4.41.0`)"),
        )
        .default({})
        .describe(
          "The infrastructure provider packages a `dns.provider: custom` module uses, each at an exact version. A bare name is the vendor's package of that name; installed and initialised only for this host. A package the engine itself carries may be listed only at the engine's own version.",
        ),
      machine: Machine.describe(
        "What the engine creates for this host: a server (`hetzner`, `aws`), a machine a program of yours hands over (`exec`), or nothing (`existing`).",
      ),
      runtime: Runtime,
      containerEngine: ContainerEngine.optional(),
      transport: Transport.describe("How the engine reaches the host."),
      ingress: Ingress,
      dns: Dns.prefault({ provider: "manual" }).describe(
        "Where the host's names are written. Absent: `manual` with no zone, which only a host whose ingress publishes no name (`none`) can be.",
      ),
      access: Access.prefault({ provider: "none" }).describe(
        "How other people reach the host and its pods. Absent: `none`.",
      ),
      secrets: Secrets,
      state: State,
      image: z
        .object({
          namespace: z
            .string()
            .regex(
              /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/,
              "a registry and namespace without a trailing slash or a tag (`ghcr.io/acme`)",
            )
            .optional()
            .describe(
              "The registry namespace this host's images come from: the one your own image pipeline pushes to (`ghcr.io/acme`). `gateway.image` defaults to `<namespace>/factory-gateway` and `image.netImage` to `<namespace>/factory-base:<float>`. Absent: this replica's own namespace (`replica.json`), kept as the default for one release; `hq doctor` warns while a host relies on it. `localhost/hq` (for a host on this machine: `transport.provider: local`, or a kind cluster made in it): the images are built on the machine with `hq host images` and never pulled.",
            ),
          netImage: z
            .string()
            .regex(
              /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+:[A-Za-z0-9_][A-Za-z0-9_.-]*$/,
              "an image reference with a tag (`registry/namespace/name:tag`)",
            )
            .optional()
            .describe(
              "The image each pod's `net` service runs. Default: `<image.namespace>/factory-base:<float>`. Set it to a mirror or a fork; it must be the engine's base image (the pod front door, tailnet device and select loop live in it).",
            ),
          signedBy: z
            .string()
            .regex(
              IMAGE_SIGNER_PATTERN,
              "a GitHub repository and the branch its image pipeline runs on (`owner/name@branch`)",
            )
            .refine((s) => parseImageSigner(s) !== undefined, {
              message: "a branch name has no `..` in it",
            })
            .optional()
            .describe(
              "The GitHub repository and the branch (`acme/hq@main`) whose image pipeline (`.github/workflows/images.yml`, rendered by the standard) builds and signs this host's images. The host pulls each image by digest and runs it only when that digest carries a Sigstore keyless signature from that workflow file, in that repository, on that branch (cosign, GitHub's OIDC issuer); an unsigned image, or one signed by any other workflow, repository or branch, is refused. Required when `image.namespace`, `image.netImage` or `gateway.image` names a registry; absent with none of them: this replica's own pipeline, which signs the images of the replica's namespace. Images built on this machine (`localhost/`) are not signed and not checked.",
            ),
          baseRegistry: z
            .string()
            .regex(
              /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)*$/,
              "a registry and path without a trailing slash (`public.ecr.aws/docker/library`)",
            )
            .optional()
            .describe(
              "Where `hq host images` pulls the pinned base image of each build from (`node:22-bookworm-slim` at the digest the Dockerfiles name). Default `docker.io/library`. A mirror that serves the same digests (`mirror.gcr.io/library`, `public.ecr.aws/docker/library`) avoids Docker Hub's pull limit; the digest never changes, so a mirror that serves anything else fails the build.",
            ),
          pull: z
            .object({
              tokenFrom: SecretRef.describe(
                "A registry read token (a GitHub `read:packages` token for ghcr.io). Only if the images your host pulls are private; a host that pulls only public images leaves it unset.",
              ),
            })
            .strict()
            .optional(),
        })
        .strict()
        .optional(),
      egress: z
        .strictObject({
          proxyFrom: EnvName.optional().describe(
            "The NAME of the variable of the engine's environment that holds the proxy every build and pod reaches the internet through (`CORP_PROXY`); the URL itself is never written here, since it may carry a password. Unset at run time is an error: the engine never falls back to a direct connection. Absent: on `transport.provider: local`, `HTTPS_PROXY` (or `https_proxy`) of the engine's own environment; on any other transport, no proxy.",
          ),
          noProxyFrom: EnvName.optional().describe(
            "The NAME of the variable that holds the hosts reached without the proxy (the `NO_PROXY` list). Absent: on `transport.provider: local`, `NO_PROXY` (or `no_proxy`) of the engine's environment.",
          ),
          caFile: z
            .string()
            .regex(
              CA_FILE_PATTERN,
              "an absolute path on the host (`/etc/ssl/certs/corp-ca.pem`)",
            )
            .optional()
            .describe(
              "A certificate authority file on the host that every build and pod trusts beside its own roots: the one a proxy that re-signs TLS signs with. Absent: on `transport.provider: local`, the file `SSL_CERT_FILE` (else `NODE_EXTRA_CA_CERTS`) names in the engine's environment. The engine copies it by path on the host; it never reads, logs or stores its content.",
            ),
          allow: z
            .array(EgressAllowEntry)
            .default([])
            .describe(
              "Domains, or named lists of them (`github`, `npm`, `pypi`, `docker`), that every pod's egress proxy on this host lets through, beside what its members allow.",
            ),
        })
        .optional()
        .describe(
          "The machine's way out to the internet: the proxy and certificate authority every build and pod uses (a company network, an agent's sandbox), and what every pod's proxy allows. Absent: on `transport.provider: local`, the engine passes on the standard variables it runs with (`HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`); elsewhere, none.",
        ),
      pods: z
        .object({
          max: z
            .int()
            .positive()
            .optional()
            .describe(
              "The most pods this host holds. `provision` of a NEW pod past it is refused, before anything is written; a pod that exists is never refused its own `provision`. Absent: no ceiling.",
            ),
          memoryOvercommit: z
            .number()
            .min(1)
            .max(16)
            .optional()
            .describe(
              "How many times the host's memory the pods' memory ceilings may add up to. A ceiling is a limit, not a reservation, so more than 1 is normal (`3` means the ceilings of every pod may total three times the host's memory). `provision` of a NEW pod is refused when its ceilings would pass it. Needs the host's memory to be known (`machine.capacity`, or a server type the engine knows) and `pod.limits.memory` in the fleet. Absent: no check.",
            ),
          minFreeGib: z
            .int()
            .positive()
            .optional()
            .describe(
              "The free space, in GiB, the disk that holds the pods' volumes must have for `provision` of a NEW pod to go ahead; under it the pod is refused before anything is written. `fleet sync` reports the same number and each pod's volume usage. Absent: no floor.",
            ),
        })
        .strict()
        .optional()
        .describe(
          "What this host admits. Optional: without it a host takes pods until it runs out, which is how a small team starts.",
        ),
      budget: z
        .strictObject({
          monthlyUsd: z
            .number()
            .positive()
            .describe(
              "The most this host's machine may cost in a month, in US dollars. `plan host` and every verb that applies the host's program (`host up`, `host converge`, `resources destroy`, and `host down` when it applies before the removal) work out the worst case (the machine running every hour of a month, 730 hours, at the rate in `hourlyUsd` for its place and size, plus its disk where the cloud bills it apart) and refuse a spec above it before anything is opened; `host cost` prints the numbers.",
            ),
          hourlyUsd: z
            .record(
              z
                .string()
                .regex(
                  /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9.-]*$/,
                  "a place and a machine size as the cloud names them, joined by `/` (`hel1/cpx32`, `eu-central-1/t3.large`)",
                ),
              z.number().positive(),
            )
            .default({})
            .describe(
              "What one hour of a machine costs, in US dollars, keyed by the place it runs and its size as the cloud names them (`<hetzner.location>/<hetzner.serverType>`, `<aws.region>/<aws.instanceType>`), as your cloud's price list states it: the server with its address, and on Hetzner its disk. The engine holds no price list of its own, so the place and size the spec names must be here; a change of either without its rate is refused.",
            ),
          diskUsdPerGbMonth: z
            .record(
              z
                .string()
                .regex(
                  /^[a-z0-9][a-z0-9-]*$/,
                  "a place as the cloud names it (`eu-central-1`)",
                ),
              z.number().positive(),
            )
            .default({})
            .describe(
              "What one GB of disk costs in a month, in US dollars, keyed by the place, for a cloud that bills the disk apart from the machine size (AWS: the root volume, `aws.diskGb`, at the gp3 rate of its region). A budget on an AWS host needs the rate for its region; a change of region without it is refused.",
            ),
        })
        .optional()
        .describe(
          "A money ceiling for the machine the engine creates for this host. Optional: without it nothing is checked. A machine the engine does not create (`machine.provider: existing`) takes none.",
        ),
      security: z
        .object({
          userns: z
            .enum(["remap", "off"])
            .default("off")
            .describe(
              "`remap`: the container engine remaps user ids, so root inside a container is an unprivileged user on the host. Only a NEW host is created with it, and the converge refuses to change the setting on a host that already holds containers or volumes: `host down`, then `host up`. `off` (default): the engine runs containers with the host's own ids.",
            ),
        })
        .strict()
        .optional()
        .describe(
          "What this host asks of its container engine. Optional: without it the engine is left as the engine ships it.",
        ),
      gateway: Gateway.optional().describe(
        "Optional gateway coordination server on this host: GitHub sign-in, the agents' MCP server and the pod broker.",
      ),
      git: z
        .object({
          tokenEnv: EnvName.describe(
            "The NAME of the environment variable the engine reads a git token from at each `provision` (a GitHub token that can read, and push to, the fleet's repositories). The platform the engine runs on sets it through its own secret mechanism: an agent sandbox's environment secret, a CI secret. Never a value. The token reaches each pod as a file (`/run/secrets/git-token`), never as an environment value, a line of the compose file or a value in the state store.",
          ),
        })
        .strict()
        .optional()
        .describe(
          "A host that is one person's own machine (`transport.provider: local`) with no gateway (an agent's sandbox, a CI runner): where its pods' git token comes from. Refused on any other host, which can admit many people. A host with a `gateway:` block takes none: its pods get a short-lived token from the gateway's broker for each git operation. Absent with no gateway: pods hold no git credential and clone public repositories only.",
        ),
      resources: HostResources.default({ r2: [], upstash: [] }).describe(
        "Shared backends this host provides on its stack, `{ protect: true }`.",
      ),
    },
    {
      error: (iss) =>
        iss.code === "unrecognized_keys" &&
        (iss as { keys?: string[] }).keys?.includes("compute")
          ? COMPUTE_REPLACED
          : undefined,
    },
  )
  .superRefine((h, ctx) => {
    const shape = hostShapeProblems(h);
    for (const p of shape)
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    // The container engine is the compose runtime's; Podman is for a machine the engine installs nothing on.
    if (h.containerEngine !== undefined && h.runtime !== "compose")
      ctx.addIssue({
        code: "custom",
        path: ["containerEngine"],
        message: `\`containerEngine\` is the engine of \`runtime: compose\`; \`runtime: ${h.runtime}\` has none`,
      });
    if (h.containerEngine === "podman" && h.transport.provider !== "local")
      ctx.addIssue({
        code: "custom",
        path: ["containerEngine"],
        message: `\`containerEngine: podman\` is for a host that is this machine (\`transport.provider: local\`): a server reached over \`${h.transport.provider}\` gets Docker, which the engine installs and sets up there`,
      });
    // A host is one of the profiles (`profiles.ts`): a combination the rules above let through and no
    // profile has is refused too, with the shapes that are.
    if (shape.length === 0 && profilesOf(h).length === 0)
      ctx.addIssue({
        code: "custom",
        path: PROFILES.some((p) => p.runtime === h.runtime)
          ? ["machine", "provider"]
          : ["runtime"],
        message: `\`machine.provider: ${h.machine.provider}\`, \`runtime: ${h.runtime}\`, \`transport.provider: ${h.transport.provider}\` is no profile's host: a host is one of ${PROFILES.map((p) => `${p.id} (${shapeOf(p)})`).join("; ")}`,
      });
    for (const p of clusterIngressProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    // A budget bounds what the engine creates; on a machine it does not create there is nothing to bound.
    if (h.budget && h.machine.provider === "existing")
      ctx.addIssue({
        code: "custom",
        path: ["budget"],
        message:
          "`budget` bounds the cost of the machine the engine creates, and `machine.provider: existing` creates none — remove the `budget` block",
      });
    // `direct` serves the web from the host's own public ports. On a host whose
    // firewall the engine owns the owner writes the line that opens them (rule
    // 13: no public TCP port by default); an existing VM keeps its own firewall.
    const servesWeb =
      h.ingress.provider === "direct" || h.ingress.provider === "caddy-direct";
    if (
      servesWeb &&
      !ownsNoFirewall(h.machine.provider) &&
      h.machine.firewall.web !== true
    )
      ctx.addIssue({
        code: "custom",
        path: ["machine", "firewall", "web"],
        message: `\`ingress.provider: ${h.ingress.provider}\` serves the web on TCP/80 and TCP/443 — set \`machine.firewall.web: true\` explicitly to open them`,
      });
    // An ingress that publishes names writes them into a zone of the host's.
    if (
      h.ingress.provider !== "none" &&
      h.ingress.provider !== "tailnet" &&
      h.dns.zones.length === 0
    )
      ctx.addIssue({
        code: "custom",
        path: ["dns", "zones"],
        message: `\`ingress.provider: ${h.ingress.provider}\` publishes names, so \`dns.zones\` needs at least one zone`,
      });
    // One source of a pod's git credential: the broker's exchange where there is a gateway, the token otherwise.
    if (h.git && h.gateway)
      ctx.addIssue({
        code: "custom",
        path: ["git", "tokenEnv"],
        message:
          "`git.tokenEnv` is for a host with no gateway: this host's pods get a short-lived token from the gateway's broker, so drop `git`",
      });
    // The token is one person's write credential to every fleet repository, so it goes only to the pods of
    // a host that is one person's own machine. A server admits many people, and each must get only what the
    // broker grants them.
    if (h.git && h.transport.provider !== "local")
      ctx.addIssue({
        code: "custom",
        path: ["git", "tokenEnv"],
        message: `\`git.tokenEnv\` hands one token, with push access to every fleet repository, to every pod on the host, so it is only for a host that is one person's own machine (\`transport.provider: local\`): a host reached over \`${h.transport.provider}\` can admit many people, so give it a \`gateway:\` block, whose broker grants each person their own repositories`,
      });
    for (const p of localHostProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    for (const p of tailnetHostProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    for (const p of loopbackZoneProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    for (const p of machineImageProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    if (h.dns.provider !== "custom" && Object.keys(h.providers).length)
      ctx.addIssue({
        code: "custom",
        path: ["providers"],
        message:
          "`providers` lists the packages of a `dns.provider: custom` module, and this host has none",
      });
    // A wildcard A record points at the host's own address, which only an
    // ingress serving from that address answers.
    if (h.dns.provider === "route53" && h.ingress.provider !== "direct")
      ctx.addIssue({
        code: "custom",
        path: ["dns", "provider"],
        message:
          h.ingress.provider === "caddy-direct"
            ? "`dns.provider: route53` publishes a wildcard record, and `caddy-direct` asks for a certificate for any name of the zone that reaches the host, so anyone could make it request certificates for names nobody uses — use `ingress.provider: direct`, or a provider that writes one record per name"
            : "`dns.provider: route53` publishes a wildcard record at the host's address — it needs `ingress.provider: direct`",
      });
    // One child process carries one region: the state bucket's and the instance's.
    if (
      h.machine.provider === "aws" &&
      h.state.orchestrator?.backend === "s3" &&
      h.machine.aws &&
      h.state.orchestrator.region !== h.machine.aws.region
    )
      ctx.addIssue({
        code: "custom",
        path: ["state", "orchestrator", "region"],
        message: `the state bucket's region (${h.state.orchestrator.region}) must be the instance's (${h.machine.aws.region})`,
      });
    // One child process carries one credential set: a role the state opens
    // with is the credential of the host's own AWS calls too, so a stored key
    // beside it would be two answers to one question.
    if (
      h.state.orchestrator?.oidc &&
      h.machine.provider === "aws" &&
      h.machine.aws?.credentialsFrom
    )
      ctx.addIssue({
        code: "custom",
        path: ["machine", "aws", "credentialsFrom"],
        message:
          "`state.orchestrator.oidc` makes the role's session the program's AWS credential — drop `machine.aws.credentialsFrom` (stored keys) or `state.orchestrator.oidc`",
      });
    // Reached over ssh with no private network, the engine logs in on the
    // host's public port 22. Defaulting `firewall.ssh` to true for it would
    // silently open TCP/22 on the public address; the owner has to write the
    // line that does it.
    if (
      h.transport.provider === "ssh" &&
      h.access.provider === "none" &&
      h.machine.firewall.ssh !== true
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["machine", "firewall", "ssh"],
        message:
          "`transport.provider: ssh` with `access.provider: none` logs in on the public address — set `machine.firewall.ssh: true` explicitly to confirm",
      });
    }
    if (h.machine.firewall.sshFrom && h.machine.firewall.ssh !== true)
      ctx.addIssue({
        code: "custom",
        path: ["machine", "firewall", "sshFrom"],
        message:
          "`machine.firewall.sshFrom` narrows an open port 22 — set `machine.firewall.ssh: true` or drop it",
      });
    // A machine the engine did not create has no cloud firewall of ours: a range of who may reach port 22 is
    // held by the host's own table alone, and that is off unless it is asked for.
    if (
      ownsNoFirewall(h.machine.provider) &&
      h.machine.firewall.sshFrom &&
      h.machine.firewall.host !== true
    )
      ctx.addIssue({
        code: "custom",
        path: ["machine", "firewall", "sshFrom"],
        message:
          "`machine.firewall.sshFrom` on `existing` and `exec` is held by the host's own firewall table only, which is off by default — set `machine.firewall.host: true` or drop it",
      });
    // The orchestrator's secrets live in its state bucket, so they need its state.
    if (
      h.secrets.provider === "orchestrator" &&
      h.state.provider !== "orchestrator"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["secrets", "provider"],
        message:
          "`secrets.provider: orchestrator` keeps the secrets beside the state, so it needs `state.provider: orchestrator`",
      });
    }
    // The gateway record lives in one of the host's zones — it is a host
    // record ({ protect: true }, plan BYOC §DNS), so a zone the host cannot
    // write is a record that can never be created.
    if (
      h.gateway &&
      h.ingress.provider !== "tailnet" &&
      !h.dns.zones.some(
        (z) => h.gateway!.host === z || h.gateway!.host.endsWith(`.${z}`),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "host"],
        message: `\`gateway.host\` must be under one of dns.zones [${h.dns.zones.join(", ")}]`,
      });
    }
    if (h.gateway?.remote && h.gateway.cluster) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "cluster"],
        message:
          "`gateway.remote` and `gateway.cluster` cannot be both: a host that runs no gateway is not a node of one — put `gateway.cluster` on the hosts that run the gateway",
      });
    }
    if (
      h.gateway?.cluster?.tunnelOwner !== undefined &&
      h.ingress.provider !== "cloudflare-tunnel"
    )
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "cluster", "tunnelOwner"],
        message:
          "`gateway.cluster.tunnelOwner` needs `ingress.provider: cloudflare-tunnel`: the hosts of a cluster share one tunnel, and only that ingress has one",
      });
    if (h.gateway?.remote && h.gateway.boardTeams) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "boardTeams"],
        message:
          "`gateway.remote` and `gateway.boardTeams` cannot be both: a host that runs no gateway ties no board to a team — put `gateway.boardTeams` on the host that runs the gateway",
      });
    }
    if (h.gateway?.remote && h.gateway.boardGuests) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "boardGuests"],
        message:
          "`gateway.remote` and `gateway.boardGuests` cannot be both: a host that runs no gateway has no board to share — put `gateway.boardGuests` on the host that runs the gateway",
      });
    }
    if (
      h.gateway?.remote &&
      (h.gateway.identity || h.gateway.peers || h.gateway.boardPeers)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "remote"],
        message:
          "`gateway.remote` and `gateway.identity`, `gateway.peers` or `gateway.boardPeers` cannot be both: a host that runs no gateway has no name among other gateways — put them on the host that runs the gateway",
      });
    }
    for (const p of gatewayToolsProblems(h))
      ctx.addIssue({ code: "custom", path: ["gateway", "tools"], message: p });
    for (const p of gatewayPeerProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    // A cluster node is reached by the other nodes over the tailnet, by the host's name on it.
    if (h.gateway?.cluster && h.access.provider !== "tailscale") {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "cluster"],
        message:
          "`gateway.cluster` needs this host on your tailnet (`access.provider: tailscale`): the nodes of a cluster reach each other by their tailnet names, and the cluster port is published nowhere else",
      });
    }
    if (h.gateway?.remote && hostServesApp(h)) {
      ctx.addIssue({
        code: "custom",
        path: ["gateway", "remote"],
        message:
          "`gateway.remote` and `gateway.app.serve: host` cannot be both: a host that runs no gateway serves no app from it",
      });
    }
    // A host that serves the app answers TWO names itself: the gateway's and
    // the app's (`app.<first zone>`, the origin the gateway sends people to).
    // They cannot be one name.
    // (On a tailnet the two are one name on two ports: the origins differ.)
    if (
      h.gateway &&
      hostServesApp(h) &&
      h.dns.zones[0] &&
      h.ingress.provider !== "tailnet"
    ) {
      if (h.gateway.host === appHostname(h)) {
        ctx.addIssue({
          code: "custom",
          path: ["gateway", "host"],
          message: `\`gateway.host\` is \`${h.gateway.host}\`, the name this host serves the app at (\`gateway.app.serve: host\`) — the gateway needs a name of its own, for example \`api.${h.dns.zones[0]}\``,
        });
      }
    }
  });

export type HostSpecInput = z.input<typeof HostSpecSchema>;
export type HostSpec = z.output<typeof HostSpecSchema>;
