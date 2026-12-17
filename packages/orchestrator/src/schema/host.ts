import { isIP } from "node:net";
import { z } from "zod";
import {
  GATEWAY_CLUSTER_DEFAULT_PORT,
  GATEWAY_RESERVED_PORTS,
  PEER_ID_PATTERN,
  PEER_KEY_PATTERN,
  appHostname,
  gatewayEntry,
  gatewayPeerProblems,
  hostServesApp,
  peerCeilingProblem,
} from "./gateway-config.js";
import { TailnetGroup } from "./access.js";
import { experimental } from "./experimental.js";
import { isMachineImage } from "./safe.js";
import {
  LOOPBACK_ZONE,
  SECRET_REF_PATTERN,
  SSH_ADDRESS_PATTERN,
  SSH_LOGIN_PATTERN,
  SecretRef,
  Slug,
  Zone,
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
 * Provider seams and their v1 implementations:
 * Compute `hetzner` | `existing-host`; Ingress `cloudflare-tunnel` (or
 * `none`); DNS `cloudflare`; Access `tailscale` | `ssh-direct`; Secrets
 * `orchestrator` | `factory-secrets` | `aws-secrets-manager`; State `orchestrator`. Adding a provider is a union member here plus an implementation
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
 * A provider of the owner's own (`provider: custom`): a module in THEIR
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

const Compute = z
  .object({
    provider: z
      .enum(["hetzner", "aws", "existing-host", "custom", "local"])
      .describe(
        experimental(
          experimental(
            "Compute provider. `hetzner` and `aws` create the VM; `existing-host` converges a VM you already run (any cloud); `custom` runs a module of your own that creates it on any cloud with an infrastructure provider package; `local` is the machine the engine runs on, reached with no ssh and changed only inside the host's own folder and its containers.",
            "`existing-host`",
          ),
          "`local`",
        ),
      ),
    custom: CustomProvider.extend({
      sshUser: z
        .string()
        .regex(
          SSH_LOGIN_PATTERN,
          "a login name: letters, digits, `_`, `.` and `-`",
        )
        .default("root")
        .describe(
          "The login your image gives: root, or a user with passwordless sudo.",
        ),
    })
      .strict()
      .optional(),
    aws: z
      .object({
        region: z
          .string()
          .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "an AWS region such as `eu-west-1`")
          .describe("The region the instance runs in."),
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
          .object({
            accessKeyId: SecretRef,
            secretAccessKey: SecretRef,
          })
          .strict()
          .optional()
          .describe(
            "Stored access keys for the program's AWS calls. Omit to use the credentials the environment already provides (a role, a profile).",
          ),
      })
      .strict()
      .optional(),
    hetzner: z
      .object({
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
      .strict()
      .optional(),
    local: z
      .object({
        runAs: z
          .enum(["self", "root"])
          .default("self")
          .describe(
            "Who the host's scripts run as. `self` (default): the user who runs the verbs, who must be able to use the container engine (a member of the `docker` group). `root`: through `sudo -n`, so sudo must not ask for a password.",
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
      .strict()
      .optional()
      .describe(
        "`local` only. Absent: the defaults. Nothing here names an address or a key: there is no network between the engine and this host.",
      ),
    existingHost: z
      .object({
        address: z
          .string()
          .regex(SSH_ADDRESS_PATTERN, "a host name or an IP address")
          .describe(
            "IP or hostname of the VM to converge (Ubuntu 24.04, root SSH).",
          ),
        sshUser: z
          .string()
          .regex(
            SSH_LOGIN_PATTERN,
            "a login name: letters, digits, `_`, `.` and `-`",
          )
          .default("root"),
      })
      .strict()
      .optional(),
    sshKeyFrom: z
      .object({
        privateKey: SecretRef.default(DEFAULT_SECRET_NAMES.hostSshPrivateKey),
        publicKey: SecretRef.default(DEFAULT_SECRET_NAMES.hostSshPublicKey),
      })
      .strict()
      .default({
        privateKey: DEFAULT_SECRET_NAMES.hostSshPrivateKey,
        publicKey: DEFAULT_SECRET_NAMES.hostSshPublicKey,
      })
      .describe(
        "The host root keypair, held in the secrets provider — never a stack output.",
      ),
    firewall: z
      .object({
        ssh: z
          .boolean()
          .optional()
          .describe(
            "Open TCP/22 to the world. Default CLOSED: the converge reaches the host over the tailnet (the runner joins with an ephemeral key for one job). Must be EXPLICITLY true when `access.provider` is `ssh-direct`; under `tailscale` it is an escape hatch the docs advise against.",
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
            "Harden the host itself, not only the cloud's firewall in front of it: a firewall table of its own that drops everything inbound but the tailnet's ssh and what the other `firewall` lines open, keeps containers from reaching the host's ssh or using its own tailnet address, and an sshd drop-in (keys only, no forwarding). Applied by `host converge` over the tailnet with a five-minute rollback that is cancelled only once a fresh connection works. Default: on for a host the engine firewalls that is reached over the tailnet, off for `existing-host` and `ssh-direct`.",
          ),
      })
      .strict()
      .default({ mosh: false }),
    capacity: z
      .object({
        cpus: z.number().int().positive().describe("Virtual CPUs."),
        memoryGb: z.number().positive().describe("Memory, in GiB."),
        diskGb: z.number().positive().describe("Local disk, in GiB."),
      })
      .strict()
      .optional()
      .describe(
        "What this host can hold, stated by you. Optional, for any provider: a repository's `hostRequirements` are checked against it. Without it the engine uses what it knows about the size the spec names, and says so when it knows nothing.",
      ),
  })
  .strict()
  .superRefine((c, ctx) => {
    if (c.provider === "aws" && !c.aws) {
      ctx.addIssue({
        code: "custom",
        path: ["aws"],
        message: "`compute.provider: aws` needs an `aws` block (region)",
      });
    }
    if (c.provider === "custom" && !c.custom) {
      ctx.addIssue({
        code: "custom",
        path: ["custom"],
        message: "`compute.provider: custom` needs a `custom` block (module)",
      });
    }
    if (c.provider !== "custom" && c.custom) {
      ctx.addIssue({
        code: "custom",
        path: ["custom"],
        message: "`compute.custom` belongs to `compute.provider: custom`",
      });
    }
    if (c.provider !== "local" && c.local)
      ctx.addIssue({
        code: "custom",
        path: ["local"],
        message: "`compute.local` belongs to `compute.provider: local`",
      });
    if (c.provider === "existing-host" && !c.existingHost) {
      ctx.addIssue({
        code: "custom",
        path: ["existingHost"],
        message:
          "`compute.provider: existing-host` needs an `existingHost` block (address, sshUser)",
      });
    }
  });

const Ingress = z
  .object({
    provider: z
      .enum(["cloudflare-tunnel", "direct", "caddy-direct", "none"])
      .describe(
        experimental(
          "`cloudflare-tunnel` fronts Traefik through a tunnel with edge TLS; `direct` has the host terminate TLS itself (Traefik, certificates from an ACME authority, public ports 80 and 443 you open explicitly); `caddy-direct` is the same with Caddy in front of Traefik, obtaining the certificates on first use of each name; `none` means no public ingress at all (Tailscale-only hosts).",
          "`caddy-direct`",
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
  })
  .strict()
  .superRefine((i, ctx) => {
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
    if (own && i.accountId)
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
      .enum(["tailscale", "ssh-direct", "local"])
      .describe(
        experimental(
          "How developers reach their containers. `tailscale` joins each container to a tailnet; `ssh-direct` exposes sshd on the host's public address; `local` is the owner at the machine itself (`compute.provider: local`), who opens a pod's shell through the engine, with no network path at all.",
          "`local`",
        ),
      ),
    tailscale: z
      .object({
        tag: z
          .string()
          .regex(
            /^tag:[a-z0-9-]+$/,
            "a Tailscale ACL tag such as `tag:dev-env`",
          ),
        oauthFrom: z
          .object({
            clientId: SecretRef.default(
              DEFAULT_SECRET_NAMES.tailscaleOAuthClientId,
            ),
            clientSecret: SecretRef.default(
              DEFAULT_SECRET_NAMES.tailscaleOAuthClientSecret,
            ),
          })
          .strict()
          .default({
            clientId: DEFAULT_SECRET_NAMES.tailscaleOAuthClientId,
            clientSecret: DEFAULT_SECRET_NAMES.tailscaleOAuthClientSecret,
          }),
        podTag: z
          .string()
          .regex(
            /^tag:[a-z0-9-]+$/,
            "a Tailscale ACL tag such as `tag:dev-pod`",
          )
          .optional()
          .describe(
            "The tag developers' pods join with. Default: `tag`, the host's own. With a tag of their own the tailnet policy can say people reach pods and nothing from the host or a pod reaches anyone (`orchestrator setup tailnet-policy` prints and checks it). A device keeps the tag it joined with until it joins again.",
          ),
        group: TailnetGroup.optional().describe(
          "The tailnet group of this team's people, such as `group:acme-devs`. With several teams on one tailnet each names its own group and the policy lets that group reach that team's pods and no one else's (`orchestrator setup tailnet-policy --against`). Default: every member of the tailnet.",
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
            "The KMS key (id, ARN or alias) a secret `orchestrator secrets set` creates is encrypted with; default the service's own key.",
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
          .enum(["cloudflare", "local", "aws"])
          .default("cloudflare")
          .describe(
            experimental(
              "Where the state lives. `cloudflare`: a bucket in your own Cloudflare account (needs `accountId` and the `REPLICATOR_STATE_TOKEN` the runner passes). `local`: the config folder of the user who runs the verbs (needs no account and no token; the state and the encrypted secrets stay on that one machine, so back it up). `aws`: a bucket in your AWS account in `region`, opened with the ambient AWS credentials (environment, profile or role); no Cloudflare account is involved.",
              "`aws`",
            ),
          ),
        accountId: z
          .string()
          .regex(/^[0-9a-f]{32}$/, "a Cloudflare account id (32 hex digits)")
          .optional()
          .describe(
            "The Cloudflare account that holds the state bucket (`backend: cloudflare`). An identifier, not a credential; the credential is the `REPLICATOR_STATE_TOKEN` the runner passes.",
          ),
        region: z
          .string()
          .regex(/^[a-z]{2}(-[a-z]+)+-\d$/, "an AWS region such as `eu-west-1`")
          .optional()
          .describe(
            "`backend: aws`: the region of the state bucket. Required for `aws`, refused otherwise.",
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
              "`backend: aws` only: open the state with a role the runner assumes through its identity token (GitHub Actions `id-token: write`, or a token file), instead of keys the environment holds. The engine swaps the token for short-lived credentials before it opens the state; the spec, the store and the repository hold no key.",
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
          "`state.provider: orchestrator` needs a `state.orchestrator` block (`accountId` for a Cloudflare bucket, or `backend: local`)",
      });
    }
    const r = s.orchestrator;
    if (r && r.backend === "aws" && !r.region)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "region"],
        message: "`state.orchestrator.backend: aws` needs `region`",
      });
    if (r && r.backend !== "aws" && r.region)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "region"],
        message: "`region` belongs to `state.orchestrator.backend: aws`",
      });
    if (r && r.backend === "aws" && r.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "accountId"],
        message:
          "`state.orchestrator.backend: aws` keeps the state in your AWS account; `accountId` belongs to a Cloudflare bucket",
      });
    if (r && r.backend !== "aws" && r.oidc)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "oidc"],
        message:
          "`state.orchestrator.oidc` assumes an AWS role: it belongs to `state.orchestrator.backend: aws`",
      });
    if (r && r.backend === "cloudflare" && !r.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "accountId"],
        message: "`state.orchestrator.backend: cloudflare` needs `accountId`",
      });
    if (r && r.backend === "local" && r.accountId)
      ctx.addIssue({
        code: "custom",
        path: ["orchestrator", "accountId"],
        message:
          "`state.orchestrator.backend: local` keeps the state in a folder; `accountId` belongs to a Cloudflare bucket",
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
 * `protect: true` and NO delete hook: `orchestrator host down` refuses
 * while these exist; `orchestrator resources destroy --host H --name N` is the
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
                "The S3-API token pair for this bucket (an R2 API token is not a Pulumi resource; it is minted once in the dashboard and held in the secrets provider). Read by containers via `exports` and by `orchestrator resources destroy` to empty the bucket.",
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
    identity: GatewayIdentity.optional().describe(
      experimental(
        "This gateway's name and signing key among other gateways (peers): it signs short-lived tokens that name it and the gateway they are for. The private key is a stored value of the host (`secret:gatewayIdentityKey`, minted with `orchestrator secrets rotate GATEWAY_IDENTITY_KEY --yes`), the same on every node of a cluster. Needed when `peers` is set.",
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
        "The broker epoch (default 0): a counter that ends every pod's broker capability when it is raised, without rotating the broker secret. gateway accepts only capabilities minted at its epoch, so raise it here, converge, and re-provision the pods (`orchestrator container provision`) to hand out new ones. Every provision also signs the capability an end date 90 days out, and gateway always checks an end date that is present, at every epoch: one that is wrong or past is refused. A capability with no end date (a pod provisioned by an older engine) is accepted unless `brokerRequireExpiry` is on, so a pod must be provisioned again within 90 days.",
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
        "Whether the gateway runs GitHub's device flow for a client that cannot (default true: the CLI's `coordinator login` uses it). The two endpoints are open to anyone who can reach the gateway and hand out a code issued under your sign-in app, so a host nobody signs in to from a CLI sets this to false. Admission is checked after GitHub approves either way.",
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
  })
  .strict();

/**
 * The rules of a host that is the machine the engine runs on (`compute.provider: local`), and of
 * `access.provider: local`, which only such a host can have. The engine changes nothing on that
 * machine outside the host's own folder and its containers: it owns no firewall, opens no port and
 * leaves the container engine's settings as the owner has them. So every key that would do one of
 * those is refused here, with the rule in the message, rather than ignored.
 */
type LocalHostProblem = { path: (string | number)[]; message: string };

/**
 * The `localhost` zone names this machine's loopback to whoever resolves it, so it belongs to a host that is
 * this machine, alone among its zones, with nothing to write (`manual`) and no ingress that would publish
 * those names to anyone else.
 */
function loopbackZoneProblems(h: {
  compute: { provider: string };
  ingress: { provider: string };
  dns: { provider: string; zones: readonly string[] };
}): LocalHostProblem[] {
  if (!h.dns.zones.includes(LOOPBACK_ZONE)) return [];
  const why = `\`${LOOPBACK_ZONE}\` is the loopback of whoever resolves it`;
  const out: LocalHostProblem[] = [];
  if (h.compute.provider !== "local")
    out.push({
      path: ["dns", "zones"],
      message: `${why}, so only a host that is this machine (\`compute.provider: local\`) can use it`,
    });
  if (h.ingress.provider !== "none")
    out.push({
      path: ["ingress", "provider"],
      message: `${why}, and \`${h.ingress.provider}\` would publish its names to other people: use \`none\`, or a zone of your own`,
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
  compute: { provider: string };
  image?:
    | {
        namespace?: string | undefined;
        netImage?: string | undefined;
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
    if (h.compute.provider !== "local")
      out.push({
        path,
        message: `\`${ref}\` is an image built on one machine (\`localhost/…\`), and only a host that is that machine can run it: use \`compute.provider: local\`, or a registry your image pipeline pushes to`,
      });
  }
  if (any && h.image?.pull !== undefined)
    out.push({
      path: ["image", "pull"],
      message:
        "images under `localhost/` are built on this machine and never pulled, so there is no registry to hold a pull token for: remove `image.pull`",
    });
  return out;
}

function localHostProblems(h: {
  compute: {
    provider: string;
    local?: { port?: number | undefined } | undefined;
    firewall: {
      ssh?: boolean | undefined;
      sshFrom?: readonly string[] | undefined;
      mosh: boolean;
      web?: boolean | undefined;
      host?: boolean | undefined;
    };
  };
  ingress: { provider: string };
  access: { provider: string };
  security?: { userns: string } | undefined;
}): LocalHostProblem[] {
  const out: LocalHostProblem[] = [];
  const local = h.compute.provider === "local";
  if (h.access.provider === "local" && !local)
    out.push({
      path: ["access", "provider"],
      message:
        "`access.provider: local` is the owner at the machine itself, so it needs `compute.provider: local`",
    });
  if (!local) return out;
  if (h.access.provider === "ssh-direct")
    out.push({
      path: ["access", "provider"],
      message:
        "`compute.provider: local` opens no port, and `ssh-direct` needs a public one: use `local` (the owner, at the machine) or `tailscale` (people on other devices)",
    });
  const port = h.compute.local?.port;
  if (port !== undefined && port !== 80 && h.ingress.provider !== "none")
    out.push({
      path: ["compute", "local", "port"],
      message: `\`compute.local.port\` sets where the web answers with \`ingress.provider: none\`; \`${h.ingress.provider}\` reaches this machine on port 80: remove the port, or use \`none\``,
    });
  if (h.access.provider === "tailscale")
    out.push({
      path: ["access", "provider"],
      message:
        "`compute.provider: local` is someone's own machine, and the engine does not join it to a tailnet (that would replace the tailnet identity the machine has): use `access.provider: local`",
    });
  if (h.ingress.provider === "direct" || h.ingress.provider === "caddy-direct")
    out.push({
      path: ["ingress", "provider"],
      message: `\`compute.provider: local\` opens no port, and \`${h.ingress.provider}\` serves the web on this machine's TCP/80 and TCP/443: use \`none\`, or \`cloudflare-tunnel\`, which needs no open port`,
    });
  const fw = h.compute.firewall;
  const opened = [
    fw.ssh === true && "ssh",
    fw.sshFrom && "sshFrom",
    fw.web === true && "web",
    fw.host === true && "host",
    fw.mosh && "mosh",
  ].filter((k): k is string => typeof k === "string");
  for (const key of opened)
    out.push({
      path: ["compute", "firewall", key],
      message: `\`compute.firewall.${key}\` changes a firewall, and on \`compute.provider: local\` the engine owns none and leaves this machine's own alone: drop it`,
    });
  if (h.security?.userns === "remap")
    out.push({
      path: ["security", "userns"],
      message:
        "`security.userns: remap` rewrites the container engine's settings, and on `compute.provider: local` they are the machine owner's: drop it, or set it in the engine yourself",
    });
  return out;
}

export const HostSpecSchema = z
  .object({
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
        "The infrastructure provider packages a `custom` provider module uses, each at an exact version. A bare name is the vendor's package of that name; installed and initialised only for this host. A package the engine itself carries may be listed only at the engine's own version.",
      ),
    compute: Compute,
    ingress: Ingress,
    dns: Dns.prefault({ provider: "manual" }).describe(
      "Where the host's names are written. Absent: `manual` with no zone, which only a host whose ingress publishes no name (`none`) can be.",
    ),
    access: Access,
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
            "The registry namespace this host's images come from: the one your own image pipeline pushes to (`ghcr.io/acme`). `gateway.image` defaults to `<namespace>/factory-gateway` and `image.netImage` to `<namespace>/factory-base:<float>`. Absent: this replica's own namespace (`replica.json`), kept as the default for one release; `orchestrator doctor` warns while a host relies on it. `localhost/hq` (for a host that is this machine, `compute.provider: local`): the images are built on the machine with `hq host images` and never pulled.",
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
            "How many times the host's memory the pods' memory ceilings may add up to. A ceiling is a limit, not a reservation, so more than 1 is normal (`3` means the ceilings of every pod may total three times the host's memory). `provision` of a NEW pod is refused when its ceilings would pass it. Needs the host's memory to be known (`compute.capacity`, or a server type the engine knows) and `pod.limits.memory` in the fleet. Absent: no check.",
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
    resources: HostResources.default({ r2: [], upstash: [] }).describe(
      "Shared backends this host provides on its stack, `{ protect: true }`.",
    ),
  })
  .strict()
  .superRefine((h, ctx) => {
    // `direct` serves the web from the host's own public ports. On a host whose
    // firewall the engine owns the owner writes the line that opens them (rule
    // 13: no public TCP port by default); an existing VM keeps its own firewall.
    const servesWeb =
      h.ingress.provider === "direct" || h.ingress.provider === "caddy-direct";
    if (
      servesWeb &&
      h.compute.provider !== "existing-host" &&
      h.compute.firewall.web !== true
    )
      ctx.addIssue({
        code: "custom",
        path: ["compute", "firewall", "web"],
        message: `\`ingress.provider: ${h.ingress.provider}\` serves the web on TCP/80 and TCP/443 — set \`compute.firewall.web: true\` explicitly to open them`,
      });
    // An ingress that publishes names writes them into a zone of the host's.
    if (h.ingress.provider !== "none" && h.dns.zones.length === 0)
      ctx.addIssue({
        code: "custom",
        path: ["dns", "zones"],
        message: `\`ingress.provider: ${h.ingress.provider}\` publishes names, so \`dns.zones\` needs at least one zone`,
      });
    for (const p of localHostProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    for (const p of loopbackZoneProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    for (const p of machineImageProblems(h))
      ctx.addIssue({ code: "custom", path: p.path, message: p.message });
    const usesCustom =
      h.compute.provider === "custom" || h.dns.provider === "custom";
    if (!usesCustom && Object.keys(h.providers).length)
      ctx.addIssue({
        code: "custom",
        path: ["providers"],
        message:
          "`providers` lists the packages of a `custom` provider module, and this host has none",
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
      h.compute.provider === "aws" &&
      h.state.orchestrator?.backend === "aws" &&
      h.compute.aws &&
      h.state.orchestrator.region !== h.compute.aws.region
    )
      ctx.addIssue({
        code: "custom",
        path: ["state", "orchestrator", "region"],
        message: `the state bucket's region (${h.state.orchestrator.region}) must be the instance's (${h.compute.aws.region})`,
      });
    // One child process carries one credential set: a role the state opens
    // with is the credential of the host's own AWS calls too, so a stored key
    // beside it would be two answers to one question.
    if (
      h.state.orchestrator?.oidc &&
      h.compute.provider === "aws" &&
      h.compute.aws?.credentialsFrom
    )
      ctx.addIssue({
        code: "custom",
        path: ["compute", "aws", "credentialsFrom"],
        message:
          "`state.orchestrator.oidc` makes the role's session the program's AWS credential — drop `compute.aws.credentialsFrom` (stored keys) or `state.orchestrator.oidc`",
      });
    // `ssh-direct` without an explicit firewall opening is refused.
    // Defaulting `firewall.ssh` to true for ssh-direct would
    // silently open TCP/22 on the public address; the owner has to write the
    // line that does it.
    if (h.access.provider === "ssh-direct" && h.compute.firewall.ssh !== true) {
      ctx.addIssue({
        code: "custom",
        path: ["compute", "firewall", "ssh"],
        message:
          "`access.provider: ssh-direct` exposes sshd on the public address — set `compute.firewall.ssh: true` explicitly to confirm",
      });
    }
    if (h.compute.firewall.sshFrom && h.compute.firewall.ssh !== true)
      ctx.addIssue({
        code: "custom",
        path: ["compute", "firewall", "sshFrom"],
        message:
          "`compute.firewall.sshFrom` narrows an open port 22 — set `compute.firewall.ssh: true` or drop it",
      });
    // An existing host has no cloud firewall of ours: a range of who may reach port 22 is held by the host's own
    // table alone, and that is off unless it is asked for.
    if (
      h.compute.provider === "existing-host" &&
      h.compute.firewall.sshFrom &&
      h.compute.firewall.host !== true
    )
      ctx.addIssue({
        code: "custom",
        path: ["compute", "firewall", "sshFrom"],
        message:
          "`compute.firewall.sshFrom` on `existing-host` is held by the host's own firewall table only, which is off by default — set `compute.firewall.host: true` or drop it",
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
    // `existing-host` means no Hetzner token, and a `hetzner` block on it is
    // a spec that thinks it is something else.
    if (h.compute.provider === "existing-host" && h.compute.hetzner) {
      ctx.addIssue({
        code: "custom",
        path: ["compute", "hetzner"],
        message:
          "`compute.hetzner` is meaningless with `provider: existing-host`",
      });
    }
    // The gateway record lives in one of the host's zones — it is a host
    // record ({ protect: true }, plan BYOC §DNS), so a zone the host cannot
    // write is a record that can never be created.
    if (
      h.gateway &&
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
    if (h.gateway && hostServesApp(h) && h.dns.zones[0]) {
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
