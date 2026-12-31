import { z } from "zod";
import { labelsUnderZone, unresolvablePlaceholders } from "./template.ts";
import { AccessSchema } from "./access.ts";
import { memberName, POD_WORKSPACE_DIR } from "./fleet.ts";
import type { ResolvedManifest } from "./resolved.ts";
import {
  Cache,
  CACHE_DESCRIPTION,
  cacheEnvNames,
  resolveCache,
  type CacheManager,
} from "./cache.ts";
import { BASE_IMAGE_REF } from "../replica/replica.ts";
import {
  EnvName,
  HostnameTemplate,
  HostRef,
  Port,
  SecretRef,
  Slug,
  UrlPath,
  Zone,
} from "./refs.ts";
import {
  EgressAllowEntry,
  EgressDomain,
  EnvValue,
  GitRef,
  GitRemoteUrl,
  HttpsUrl,
  ImageRef,
  OneLine,
  PathRegexp,
  RelativePath,
  OAuthScope,
} from "./safe.ts";

/**
 * The normalized container configuration produced from a standard
 * `.devcontainer/devcontainer.json` and its `customizations.orchestrator`
 * block. This is an internal engine contract, not a file format. The fleet
 * supplies repository identity, host, and access; the dev-container file
 * supplies container settings. Everything a container needs is declared
 * here and GENERATED from here: the compose
 * `environment:` block, the Traefik routes, the env file, the tmux windows.
 * Nothing is read from the container image at provision time, so the image
 * can be generic (`factory-base`) and the repo-specific part is this file.
 *
 * Key list is the resolved container contract:
 * `version, repo, host, image, access, hostnames, ports, services, resources,
 * env, hooks, agents, features, coordination, sync, teardown`.
 *
 * Refusals that need the HOST spec (zone membership, `ingress: none` +
 * public ports) live in `validate.ts`; this schema only knows the manifest.
 */

/**
 * The Postgres major the `factory-base` image ships (`postgresql-15`). A manifest may say `image-provided` or this exact number; any other
 * number is a request the image cannot honour, and the old entrypoint would
 * have silently started whatever was installed.
 */
export const FACTORY_BASE_POSTGRES_MAJOR = 15;

/**
 * Environment variables the CONTAINER ENGINE sets itself (its
 * `reserved` set). A manifest that declares one of these in `env.*` is
 * fighting the engine for a name, and the loser is whichever wrote second.
 */
export const RESERVED_ENV = [
  "FACTORY_USER",
  "FACTORY_REPO",
  "FACTORY_HOSTNAME",
  "FACTORY_ZONE",
  "GITHUB_USERNAME",
  "SSHID_USERNAME",
  "TAILSCALE_AUTH_KEY",
  // The pod's ONE capability (gateway's `src/broker/capability.ts`): gateway's
  // broker URL, signed per-pod repository list, person, and MAC — buys a
  // GitHub App installation token only for listed repos the person may write,
  // or a short-lived gateway token for the person's agents.
  "FACTORY_BROKER_URL",
  "FACTORY_BROKER_REPOS",
  "FACTORY_BROKER_SUBJECT",
  "FACTORY_BROKER_SECRET",
  "FACTORY_BROKER_EXPIRY",
  // The Cloudflare Access service token that admits a pod to the broker
  // Optional, both or neither, written to
  // broker.env beside the secret (root's) and sent by `factory-brokerd`.
  "FACTORY_BROKER_ACCESS_ID",
  "FACTORY_BROKER_ACCESS_SECRET",
  "GIT_USER_NAME",
  "GIT_USER_EMAIL",
  "REPO_URL",
  // Set by the entrypoint under `coordination:` (the pod's gateway workspace,
  // where its repositories are checked out, the agent label), never by a manifest.
  "GATEWAY_WORKSPACE",
  "GATEWAY_ROOT",
  "FACTORY_GATEWAY_LABEL",
  "FACTORY_REDIS_REST_TOKEN",
  "FACTORY_S3_SECRET_ACCESS_KEY",
  // The pod: a member's role, the mounted pod record and its own
  // sshd port. Set by the engine on every pod member (`net` reads the first
  // two), never by a manifest.
  "FACTORY_POD_ROLE",
  "FACTORY_POD_FILE",
  "FACTORY_SSH_PORT",
] as const;

/** A Postgres database name. */
const DbName = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, "a Postgres database name");

/**
 * `ports[].build` — the STALE BUILD OUTPUT predicate's declaration.
 * A dev server whose bundler child dies keeps its port open and
 * keeps serving the last bundle it built; the port probe sees nothing wrong.
 * Declaring the sources and the output lets `factory-watchdog` notice that
 * the sources moved and the output did not.
 */
export const PortBuild = z
  .object({
    sources: z
      .array(RelativePath)
      .min(1)
      .describe(
        "Globs (relative to the repo, `**` allowed) of the sources the window builds from. Hashed by CONTENT, never by mtime: `factory-auto-sync` fast-forwards every few minutes and rewrites the mtime of byte-identical files, so an mtime rule would fire a needless rebuild on every sync.",
      ),
    output: RelativePath.describe(
      "Glob (relative to the repo) of the build output to compare the sources against. Prefer the SOURCEMAP: a bundler that skips rewriting an output whose bytes did not change leaves `index.js` frozen after a comment-only edit, while `index.js.map` always moves.",
    ),
  })
  .strict();

/**
 * `ports[].auth` — who may reach a PUBLIC port's hostname through the host's
 * ingress. `github` (the default) puts the route behind the same GitHub
 * sign-in as the app: Traefik asks gateway's `/auth/verify` before every
 * request, and a browser without that host's `__Host-cn_pod` cookie is sent to the
 * app to sign in (`packages/orchestrator/host/traefik.gateway.yml`, `container/routes.ts`).
 * `none` leaves the route open — for a webhook or callback target no browser
 * sign-in can precede, and for the port `services.s3.public` names, whose
 * presigned URLs carry their own authorisation (absent `auth`, that port is
 * `none`). Inert on a private port: nothing routes it.
 */
export const PortAuth = z.enum(["github", "none"]);
export const PORT_AUTH_DESCRIPTION =
  "Who may reach this port's public hostname: `github` (default) — the same GitHub sign-in as the app, asked by the host's ingress before every request; `none` — open, for a webhook or callback target that must be reachable without a browser sign-in. The port `services.s3.public` names defaults to `none` (presigned URLs carry their own authorisation).";

const PortSpec = z
  .object({
    port: Port,
    name: Slug.describe(
      "Names the port in `{port:NAME}` templates, in `hostnames.port`, and in the Traefik router.",
    ),
    public: z
      .boolean()
      .default(false)
      .describe(
        "Reachable through ingress at the rendered `hostnames.port` (or `hostnames.default` for the default port).",
      ),
    default: z
      .boolean()
      .default(false)
      .describe(
        "The one port served at `hostnames.default`. Exactly one port must be default.",
      ),
    assumed: z
      .literal(true)
      .optional()
      .describe(
        "The file names no port, so this one was assumed: nothing is known to listen there, and two such members of a pod do not clash.",
      ),
    pathRouted: z
      .boolean()
      .default(false)
      .describe(
        "Served on `hostnames.default` by path instead of on its own hostname (Metro's `/_expo`, `/assets`, `*.bundle`).",
      ),
    pathPrefixes: z
      .array(UrlPath)
      .optional()
      .describe("`PathPrefix` rules for a path-routed port."),
    pathRegexps: z
      .array(PathRegexp)
      .optional()
      .describe(
        "`PathRegexp` rules for a path-routed port (Go regexp syntax).",
      ),
    health: UrlPath.optional().describe(
      "Path probed after provision through the public hostname; `/` when omitted. It must answer HTTP 200 (or, on a gated port, the gate's own redirect to the app's sign-in) or the provision FAILS — a missing listener is never a silent 404.",
    ),
    auth: PortAuth.optional().describe(PORT_AUTH_DESCRIPTION),
    watchdog: z
      .boolean()
      .default(true)
      .describe(
        "`factory-watchdog` watches the Procfile window this port's NAME matches: two consecutive failed connects to the port restart it. Set false to opt the window out of the watchdog entirely (both predicates).",
      ),
    build: PortBuild.optional().describe(
      "Declares this window as a BUILDING one, so `factory-watchdog` also catches a live port serving stale output.",
    ),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (p.pathRouted) {
      if (!p.pathPrefixes?.length && !p.pathRegexps?.length) {
        ctx.addIssue({
          code: "custom",
          path: ["pathRouted"],
          message:
            "a path-routed port needs `pathPrefixes` and/or `pathRegexps`",
        });
      }
      if (p.default) {
        ctx.addIssue({
          code: "custom",
          path: ["default"],
          message:
            "the default port is the catch-all on `hostnames.default`; it cannot also be path-routed",
        });
      }
    } else if (p.pathPrefixes || p.pathRegexps) {
      ctx.addIssue({
        code: "custom",
        path: ["pathPrefixes"],
        message:
          "`pathPrefixes`/`pathRegexps` only apply to a `pathRouted: true` port",
      });
    }
    if (p.build && !p.watchdog) {
      ctx.addIssue({
        code: "custom",
        path: ["build"],
        message:
          "`build` declares what the watchdog compares; `watchdog: false` opts the window out of both predicates, so the two contradict each other",
      });
    }
  });

const Hook = z
  .union([
    z.string().min(1),
    z
      .object({
        run: z
          .string()
          .min(1)
          .describe(
            "Command, run in `repo.path` as `repo.user` with the env file sourced.",
          ),
        name: OneLine.optional(),
        fatal: z
          .boolean()
          .default(true)
          .describe(
            "A failing fatal hook fails the provision. Non-fatal hooks warn. Default fatal: a silently half-provisioned container is the bug the old entrypoint's `|| true` produced.",
          ),
      })
      .strict(),
  ])
  .describe("A hook: a command string (fatal) or `{ run, name?, fatal? }`.");

/** One `env.computed` entry — shared with `customizations.ts`. */
export const EnvComputedEntry = z
  .object({
    script: RelativePath.describe(
      "Script (relative to the repo) run ON THE RUNNER before provision; prints `NAME=value` lines. The fleet entry must grant it (`allow.computed`, docs/fleet.md).",
    ),
    exports: z
      .array(EnvName)
      .min(1)
      .describe("The names the script is allowed to set."),
  })
  .strict();

/** `env.git` — the commit identity; shared with `customizations.ts`. */
export const EnvGit = z
  .object({
    userName: OneLine.optional(),
    userEmail: OneLine.optional(),
  })
  .strict();

/** `env.minted` — shared with `customizations.ts`. */
export const MINTED_DESCRIPTION =
  "Names of secrets that only this repository's own services share with each other (an HMAC key, an internal token, a development master key). The engine makes each one at random, once per container (per pod, for a pod member), and keeps it: nothing is fetched from the host's store for them and no person sets them. A value is worthless anywhere else. Never a credential for another host: that is an `env.secrets` name the egress proxy swaps.";

const Env = z
  .object({
    file: RelativePath.default(".env.local").describe(
      "Path, relative to `repo.path`, of the env file the container writes (mode 0600) and every process sources.",
    ),
    static: z
      .record(EnvName, EnvValue)
      .default({})
      .describe("Literal values, committed."),
    templated: z
      .record(EnvName, EnvValue)
      .default({})
      .describe("Values with `{placeholder}`s, rendered per container."),
    secrets: z
      .array(EnvName)
      .default([])
      .describe(
        "Names fetched from the host's secrets provider. EXACTLY these reach the container — host-provisioning tokens never do.",
      ),
    optionalSecrets: z
      .array(EnvName)
      .default([])
      .describe(
        "Like `secrets`, but a name the provider does not hold is SKIPPED (not in the env file, not swapped by the egress proxy) instead of refusing the provision — for an integration that is wired up later, such as a key for a service added later.",
      ),
    minted: z.array(EnvName).default([]).describe(MINTED_DESCRIPTION),
    computed: z.array(EnvComputedEntry).default([]),
    git: EnvGit.default({}),
  })
  .strict();

/** `services.postgres` — shared with `customizations.ts`; its two checks travel with it. */
export const Postgres = z
  .object({
    version: z
      .union([z.literal("image-provided"), z.int()])
      .default("image-provided")
      .describe(
        `\`image-provided\` (the major the base image ships) or that exact number. Currently ${FACTORY_BASE_POSTGRES_MAJOR}.`,
      ),
    databases: z.array(DbName).min(1).default(["app"]),
    exports: z
      .record(EnvName, DbName)
      .default({})
      .describe(
        "Env NAME → database: each is written as a `postgresql://` URL to the container-local cluster.",
      ),
    port: z
      .int()
      .min(1024)
      .max(65535)
      .optional()
      .describe(
        "The port the cluster listens on (default 5432). The members of a pod share one network namespace, so a pod whose members each run their own Postgres gives each a different port; the exported URLs carry it.",
      ),
  })
  .strict()
  .superRefine((pg, ctx) => {
    if (
      pg.version !== "image-provided" &&
      pg.version !== FACTORY_BASE_POSTGRES_MAJOR
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["version"],
        message: `the base image ships Postgres ${FACTORY_BASE_POSTGRES_MAJOR}; write \`image-provided\` (or ${FACTORY_BASE_POSTGRES_MAJOR}) — ${pg.version} cannot be honoured`,
      });
    }
    for (const [name, db] of Object.entries(pg.exports)) {
      if (!pg.databases.includes(db)) {
        ctx.addIssue({
          code: "custom",
          path: ["exports", name],
          message: `database \`${db}\` is not in services.postgres.databases`,
        });
      }
    }
  });
/**
 * `services.redis` — a Redis INSIDE the container's compose project, the
 * Redis twin of `services.postgres` (a dev container has its own local redis, as it has its own
 * database). Two sidecars that share
 * the app container's network namespace, so the app sees them on LOOPBACK:
 * `redis` (`localhost:6379`, data on the `redis-data` volume) and, when a
 * REST export is named, `redis-rest` — the Upstash-REST-compatible proxy on
 * `localhost:8079` with a bearer token minted per provision. That is the
 * pair an adopter's CI already runs. Each developer has a Redis of their own
 * and never a shared cloud one.
 */
export const Redis = z
  .object({
    exports: z
      .object({
        url: EnvName.optional().describe(
          "Env NAME that receives `redis://localhost:6379` (the TCP endpoint).",
        ),
        restUrl: EnvName.optional().describe(
          "Env NAME that receives `http://localhost:8079` — the Upstash-REST-compatible proxy (rendered only when this or `restToken` is named).",
        ),
        restToken: EnvName.optional().describe(
          "Env NAME that receives the proxy's bearer token, minted per provision.",
        ),
      })
      .strict()
      .default({}),
  })
  .strict();
export const REDIS_DESCRIPTION =
  "A Redis INSIDE the container's compose project (one per developer; never a shared cloud Redis). Loopback: redis://localhost:6379 and, for REST clients, http://localhost:8079.";

/** The port the `services.s3` sidecar listens on inside the container (container/env.ts reuses it). */
export const S3_PORT = 9000;

/** An S3 bucket name: 3–63 chars, lowercase letters, digits and hyphens, no leading or trailing hyphen. */
const BucketName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/,
    "a bucket name is 3–63 lowercase letters, digits or hyphens, starting and ending with a letter or digit",
  );

/**
 * `services.s3` — an S3-compatible object store INSIDE the container's
 * compose project, the storage twin of `services.redis` (shared resources are replaced by local ones:
 * MinIO for R2). One store sidecar
 * on the app container's network namespace, so the app sees it on LOOPBACK
 * at `http://localhost:9000`, data on the `s3-data` volume; a one-shot
 * `s3-init` creates every bucket in `buckets` at each `up`. Which store, and
 * why it is no longer MinIO, is `pod/build.ts` `S3_IMAGE`; what this
 * schema promises is the S3 API, path-style, on loopback :9000.
 * The root secret is minted per provision. Its `exports` are the
 * four names `resources.r2[].exports` takes, so a repo moves from the
 * host's shared bucket to its own by moving the block — the app's env
 * names do not change. A shared bucket made one developer's cleanup
 * everyone's missing uploads.
 *
 * `public` PUBLISHES the store: it names a declared `public: true` port on
 * 9000, and `exports.endpoint` then receives that port's `https://`
 * hostname instead of the loopback URL. A presigned URL is a bearer
 * capability whose origin is the endpoint it was signed for — a browser
 * PUTting an upload or a remote sandbox GETting its inputs cannot reach
 * `localhost:9000`, so an app that hands URLs to anything outside the
 * container publishes; one whose only S3 caller is itself does not.
 */
export const S3 = z
  .object({
    buckets: z
      .array(BucketName)
      .min(1)
      .default(["app"])
      .describe("Buckets created at every `up` (idempotent). Default: `app`."),
    public: Slug.optional().describe(
      "The NAME of a declared `public: true` port on 9000 that publishes the store at its hostname (through the host's ingress). `exports.endpoint` then receives `https://<that hostname>` — the origin every presigned URL carries, reachable by browsers and remote sandboxes. Omit for a store only the container itself talks to.",
    ),
    exports: z
      .object({
        endpoint: EnvName.optional().describe(
          "Env NAME that receives the S3 endpoint (path-style addressing): `http://localhost:9000`, or `https://<hostname>` of the `public` port.",
        ),
        accessKeyId: EnvName.optional().describe(
          "Env NAME that receives the access key id (`factory`).",
        ),
        secretAccessKey: EnvName.optional().describe(
          "Env NAME that receives the secret access key, minted per provision.",
        ),
        buckets: z
          .record(EnvName, BucketName)
          .default({})
          .describe(
            "Env NAME → bucket: each is written as that bucket's name (the bucket must be in `buckets`).",
          ),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((s3, ctx) => {
    const seen = new Set<string>();
    s3.buckets.forEach((b, i) => {
      if (seen.has(b))
        ctx.addIssue({
          code: "custom",
          path: ["buckets", i],
          message: `bucket \`${b}\` is listed twice`,
        });
      seen.add(b);
    });
    for (const [name, bucket] of Object.entries(s3.exports.buckets)) {
      if (!s3.buckets.includes(bucket)) {
        ctx.addIssue({
          code: "custom",
          path: ["exports", "buckets", name],
          message: `bucket \`${bucket}\` is not in services.s3.buckets`,
        });
      }
    }
  });
export const S3_DESCRIPTION =
  "An S3-compatible object store INSIDE the container's compose project (one per developer; never a shared cloud bucket). Loopback: http://localhost:9000, buckets created at every up.";
export const POSTGRES_DESCRIPTION =
  "A Postgres cluster INSIDE the container (one per developer; never a shared cloud database).";
export const SERVICE_PRIMARY_DESCRIPTION =
  "The Procfile entry the default port belongs to (named in the onboarding summary).";

/**
 * A container that runs beside the dev container because the repository's compose file has it
 * (`devcontainer/compose.ts` makes it; nobody writes it by hand).
 */
const Tmpfs = z.array(z.string().regex(/^\/[^\s:]*(?::[a-z0-9=,%]+)?$/));

const SideService = z
  .object({
    /** The name the app finds it under. */
    name: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9_-]*[A-Za-z0-9])?$/),
    image: ImageRef,
    entrypoint: z.array(z.string()).optional(),
    command: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()),
    user: z.string().optional(),
    workdir: z.string().optional(),
    volumes: z.array(
      z
        .object({
          name: Slug,
          target: z.string().regex(/^\/[^\s:]*$/),
          readOnly: z.literal(true).optional(),
        })
        .strict(),
    ),
    tmpfs: Tmpfs.optional(),
    shmMib: z.int().positive().optional(),
    /** What it listens on, as far as the file or its image's name says. */
    ports: z.array(Port),
    memoryMib: z.int().positive(),
    health: z
      .object({
        command: z.string(),
        intervalSeconds: z.int().positive(),
        retries: z.int().positive(),
      })
      .strict()
      .optional(),
    dependsOn: z.array(
      z
        .object({ name: z.string(), until: z.enum(["started", "healthy"]) })
        .strict(),
    ),
    /** Runs to its end once, and is not started again. */
    oneshot: z.literal(true).optional(),
  })
  .strict();
export type SideService = z.output<typeof SideService>;

/**
 * What the dev container itself is given beside its image: the volumes, the folders in memory, the shared
 * memory and the limits its file asks for (`devcontainer/container.ts` makes it).
 */
const ContainerExtras = z
  .object({
    volumes: SideService.shape.volumes.optional(),
    /** `/path`, or `/path:size=64m`. */
    tmpfs: Tmpfs.optional(),
    shmMib: z.int().positive().optional(),
    ulimits: z
      .record(
        z.string().regex(/^[a-z]+$/),
        z.object({ soft: z.int(), hard: z.int() }).strict(),
      )
      .optional(),
  })
  .strict();
export type ContainerExtras = z.output<typeof ContainerExtras>;

const Services = z
  .object({
    compose: z.array(SideService).optional(),
    postgres: Postgres.optional().describe(POSTGRES_DESCRIPTION),
    redis: Redis.optional().describe(REDIS_DESCRIPTION),
    s3: S3.optional().describe(S3_DESCRIPTION),
    procfile: RelativePath.default("Procfile.dev").describe(
      "Procfile whose entries become tmux windows (`factory-start`). `Procfile.dev` may be missing: the repository then has no windows.",
    ),
    primary: Slug.optional().describe(SERVICE_PRIMARY_DESCRIPTION),
    tmuxSession: Slug.default("dev"),
  })
  .strict();

/** `resources` — shared verbatim with `customizations.ts`. */
export const Resources = z
  .object({
    r2: z
      .array(
        z
          .object({
            name: Slug.describe(
              "Bucket name. Host-stack resource, `{ protect: true }`; only `hq resources destroy` deletes it.",
            ),
            exports: z
              .object({
                endpoint: EnvName.optional(),
                accessKeyId: EnvName.optional(),
                secretAccessKey: EnvName.optional(),
                bucket: EnvName.optional(),
              })
              .strict()
              .default({}),
          })
          .strict(),
      )
      .default([]),
    upstash: z
      .array(
        z
          .object({
            name: Slug,
            region: z.string().optional(),
            exports: z
              .object({
                restUrl: EnvName.optional(),
                restToken: EnvName.optional(),
              })
              .strict()
              .default({}),
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

/** `agents` — shared verbatim with `customizations.ts`. */
/**
 * `agents.http[]` — an HTTP MCP server the container's agents get, keyed by
 * a secret the container holds: configured for Claude Code (the
 * shared root's `.mcp.json` in a pod, the repository's otherwise) and Codex
 * (the Antigravity CLI takes no `agents.http` server) exactly when the env var `bearer` names has a value — in the entrypoint's
 * environment or the member's env file, where a pod member's secrets live
 * (`factory_env_value`) — and removed when it does not,
 * so an integration declared with an `env.optionalSecrets` name is wired up
 * by seeding the secret and nothing else. The file carries the header as
 * `${NAME}` (the harness expands it from the process environment); with the
 * egress proxy swapping that secret, even the environment holds only a
 * per-pod proxy token. `repositoryHeader` adds, for Claude Code
 * in a pod, one local-scope entry per repository of the pod — in the agent's
 * own `~/.claude.json`, never a checkout — carrying that header, `owner/name`.
 */
const FORBIDDEN_REPOSITORY_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "host",
  "accept",
  "user-agent",
  "connection",
  "transfer-encoding",
  "upgrade",
  "cookie",
]);

/**
 * `agents.http[].connect` — the server's key is CONNECTED from the app
 * instead of seeded by the host owner: the developer clicks
 * Connect, consents at the issuer, and the gateway (the OAuth client — public,
 * PKCE, no client secret anywhere) exchanges the code and, with `mintUrl`,
 * trades the short-lived bearer for a durable key it stores per developer.
 * NOTHING about OAuth is configured here: the gateway discovers
 * the issuer's endpoints from the server's own `url` (RFC 9728 protected-
 * resource metadata, then RFC 8414 / OIDC issuer metadata), and its client id
 * is a URL it serves itself (an OAuth Client ID Metadata Document), or, at a
 * service that does not read those, one the service gives it as it registers
 * (RFC 7591). The server must support discovery, one of the two, and PKCE S256.
 * At provision the engine reads that developer's connections through the pod
 * broker and the proxy swaps the connected value in the place of the host
 * store's `NAME__<LOGIN>`; the store stays the no-app path. The gateway makes
 * every one of these calls, never the pod, so the hosts need no egress entry.
 * A connected key is a PERSON's key: `bearer` must be a `perDeveloper`
 * secret of this file's egress proxy.
 */
const HttpMcpConnect = z
  .object({
    scopes: z
      .array(OAuthScope)
      .default([])
      .describe(
        "The scopes asked for at the issuer; none by default (the issuer's own default applies).",
      ),
    mintUrl: HttpsUrl.optional().describe(
      "Called by the gateway with the OAuth bearer once, right after the exchange, to obtain the DURABLE credential it stores and the proxy swaps (the server's own key-minting endpoint). Absent, the access token itself is stored and refreshed.",
    ),
    revokeUrl: HttpsUrl.optional().describe(
      "Called by the gateway on Disconnect as `DELETE` with the stored durable credential as the bearer, so the server revokes it (the credential revokes itself). Absent, a minted credential is only forgotten; an OAuth token is revoked at the issuer's own revocation endpoint when it has one.",
    ),
  })
  .strict();

const HttpMcpServer = z
  .object({
    name: z
      .string()
      .regex(
        /^[a-z0-9][a-z0-9-]{0,31}$/,
        "a lowercase slug (`clanker`, `my-tools`)",
      )
      .describe(
        "The server's name in the agents' config (never `gateway` or `preview`, the engine's own).",
      ),
    url: HttpsUrl.describe("The Streamable HTTP MCP endpoint."),
    bearer: EnvName.describe(
      "The env var (an `env.secrets` or `env.optionalSecrets` name) sent as `Authorization: Bearer`; unset = the server is not configured.",
    ),
    repositoryHeader: z
      .string()
      .regex(
        /^[A-Za-z][A-Za-z0-9-]{0,63}$/,
        "an HTTP header name (letters, digits and `-`)",
      )
      .refine(
        (h) => {
          const l = h.toLowerCase();
          return (
            !FORBIDDEN_REPOSITORY_HEADERS.has(l) && !/^(content|mcp)-/.test(l)
          );
        },
        {
          message:
            "a header the transport owns (`authorization`, `host`, `cookie`, `accept`, `content-*`, `mcp-*`, …) cannot carry the repository",
        },
      )
      .optional()
      .describe(
        "Name the header that tells the server which repository an agent is working in (`x-repository`, say). Claude Code, in a pod, then sends `<owner>/<name>` in it (the lowercased GitHub repository the session started in, from the pod record) on this server's calls from every repository of the pod; a session at the shared root `/workspace`, a repository whose URL is not GitHub's, Codex and the Antigravity CLI send none. Advisory — the server decides what to do with it. Opt-in, because the repository's name goes to the server.",
      ),
    connect: HttpMcpConnect.optional().describe(
      "Connect the key from the app with one click (OAuth at the issuer, discovered from `url`; the gateway is a public PKCE client whose client id is a URL it serves, or one it registers for itself, so nobody makes one): the developer's own value reaches the proxy through the pod broker and wins over the host store's `NAME__<LOGIN>`. Needs `bearer` declared `perDeveloper: true` under `egress.proxy.secrets`. `{}` connects with no extra scopes.",
    ),
  })
  .strict();

/** The coding agents a pod can answer with in the chat, in the order the base image documents them. */
const CHAT_HARNESSES = ["claude", "codex", "antigravity"] as const;

export const Agents = z
  .object({
    claude: z
      .object({ mcp: z.array(Slug).default([]) })
      .strict()
      .default({ mcp: [] }),
    http: z
      .array(HttpMcpServer)
      .default([])
      .describe(
        "HTTP MCP servers for the container's agents, each keyed by a secret the container holds (see `HttpMcpServer`).",
      ),
    plugins: z
      .array(
        z
          .string()
          .regex(
            /^[A-Za-z0-9][A-Za-z0-9._@/-]{0,127}$/,
            "a plugin id such as `expo@claude-plugins-official` (letters, digits and `. _ @ / -`)",
          ),
      )
      .default([]),
    codex: z
      .boolean()
      .default(true)
      .describe(
        `Configure Codex on this container like Claude Code: the coordination MCP server, trust for the repo and \`${POD_WORKSPACE_DIR}\`, a workspace-write sandbox. All three coding agents are in the base image; \`false\` leaves Codex unconfigured.`,
      ),
    antigravity: z
      .boolean()
      .default(true)
      .describe(
        "Configure the Antigravity CLI (`agy`) on this container: the coordination MCP server and, in a pod, the preview browser, in the CLI's own user config. Its sign-in stays the developer's own and nothing else about it is set. All three coding agents are in the base image; `false` leaves the Antigravity CLI unconfigured.",
      ),
    chat: z
      .object({
        enabled: z
          .boolean()
          .default(true)
          .describe(
            "Under `coordination:`, this container's agents answer in the app's chat (one `chat` tmux window per coding agent, each running `hq agent run`). `false` leaves them out.",
          ),
        harnesses: z
          .array(z.enum(CHAT_HARNESSES))
          .min(1, "name at least one coding agent, or set `enabled: false`")
          .refine((l) => new Set(l).size === l.length, {
            message: "each coding agent is listed once",
          })
          .optional()
          .describe(
            "The coding agents that answer in the chat, each its own agent in the app, each signed in on its own: `claude` (Claude Code), `codex` (Codex) and `antigravity` (the Antigravity CLI), driven over the Agent Client Protocol with the developer's own login. Default: all three, less the ones `codex: false` and `antigravity: false` leave out; list each once. Claude Code is `<login>.<label>`, Codex `<login>.<label>-codex` and Antigravity `<login>.<label>-agy`. The first works in the pod's checkout; `worktrees` gives each of the others a git worktree of its own.",
          ),
        harness: z
          .enum(CHAT_HARNESSES)
          .optional()
          .describe(
            "One coding agent: the shorthand for `harnesses: [<value>]`. Set one of the two, not both.",
          ),
        listen: z
          .enum(["owner", "workspace"])
          .default("owner")
          .describe(
            "Whose messages every chat agent acts on: `owner` (only yours) or `workspace` (anyone in the workspace: they then use your agent, your files and your connected accounts. A personal plan does not allow that: only for an agent on a key your organization may use for the whole team).",
          ),
        worktrees: z
          .boolean()
          .default(true)
          .describe(
            "With several chat agents: give each agent after the first its own git worktree of every repository of the pod, made when its window starts on the branch `agent/<its label>`, kept when the agent is switched off, so two agents never edit the same files. The first agent keeps the pod's checkout. `false`: every agent works in the pod's checkout. With one agent it changes nothing.",
          ),
      })
      .strict()
      .refine((c) => !(c.harness !== undefined && c.harnesses !== undefined), {
        path: ["harness"],
        message:
          "`harness` and `harnesses` are the same setting: use `harnesses: [..]`, or `harness: ..` for one agent, not both",
      })
      .default({ enabled: true, listen: "owner", worktrees: true })
      .describe("The agents that answer for this container in the app's chat."),
  })
  .strict();

/**
 * `coordination` — shared verbatim with `customizations.ts`.
 *
 * No `space` key: the workspace is named after a repository. The resolved
 * manifest carries `coordination.space` all the same — derived below as the
 * repository's member name (`memberName`, the lowercased repository name, the
 * same one as its `/workspace/<name>` checkout), because the container reads it
 * into `GATEWAY_WORKSPACE` — but no file spells it, so nothing can name a
 * workspace no repository stands behind.
 */
export const Coordination = z
  .object({
    actorLabel: HostnameTemplate.default("{user}").describe(
      "The agent label: the container's agents are `<github login>.<label>` in gateway.",
    ),
  })
  .strict();
export const COORDINATION_DESCRIPTION =
  "Present = the container's agents coordinate through the host's gateway: the MCP server (`factory-gateway mcp`, in a pod the shared root's `.mcp.json`, never a repository's), signed in as the developer through the pod's broker, with no token on disk. The workspace is the repository's member name (its lowercased name), or in a pod the name of the fleet's coordination repository (`pod.default`, else the first enabled entry). Absent = `env | grep -c GATEWAY` is 0.";

/** `sync` — shared verbatim with `customizations.ts`. */
export const Sync = z
  .object({
    branch: GitRef.optional().describe(
      "Branch `factory-sync` fast-forwards. Defaults to `repo.defaultBranch`.",
    ),
    autoSyncSeconds: z
      .int()
      .min(0)
      .default(0)
      .describe("0 disables `factory-auto-sync`."),
    restart: z
      .array(Slug)
      .default([])
      .describe("Procfile windows restarted after a sync."),
  })
  .strict();

/** `teardown` — shared verbatim with `customizations.ts`. */
export const Teardown = z
  .object({
    preserveVolumes: z
      .boolean()
      .default(true)
      .describe(
        "`teardown` keeps volumes (re-provision over them); only `purge` removes them.",
      ),
  })
  .strict();

/**
 * `egress.proxy` — a per-POD egress proxy (the pod holds only proxy tokens), ON BY DEFAULT in a pod: a member that
 * declares no block gets the engine's baseline allow-list (container/egress.ts `EGRESS_BASELINE_ALLOW`), a declared block
 * is on unless it says `enabled: false`. The engine renders an
 * iron-proxy sidecar on the pod's own network, points the pod's DNS at it
 * and installs its CA; every other name resolves to the proxy, which
 * forwards only what `allow` (and the hosts of `secrets`) names and swaps a
 * proxy TOKEN for the real value on its way out. Shared verbatim with
 * `customizations.ts`.
 */
const EgressSecret = z
  .object({
    name: EnvName.describe(
      "An `env.secrets` name. The pod's env file carries a proxy token under it; the real value is held by the proxy alone.",
    ),
    hosts: z
      .array(EgressDomain)
      .min(1)
      .describe(
        "Where the token is swapped for the real value — also allowed through the proxy without being repeated in `allow`.",
      ),
    headers: z
      .array(
        z
          .string()
          .regex(
            /^[A-Za-z][A-Za-z0-9-]{0,63}$/,
            "an HTTP header name (letters, digits and `-`)",
          ),
      )
      .default([])
      .describe(
        "Request headers scanned for the token (`Authorization`). Empty = every header.",
      ),
    require: z
      .boolean()
      .default(true)
      .describe(
        "A request to one of `hosts` that does not carry the token is refused (403) — a compromised workload cannot bring its own credential.",
      ),
    perDeveloper: z
      .boolean()
      .default(false)
      .describe(
        "The real value is the POD OWNER's own: resolved from the host's secret store under `NAME__<LOGIN>` (the GitHub login upper-cased, every character outside A-Z0-9 as `_`; `hq secrets set NAME --developer <login>`), never from the bare `NAME`. Absent from the store: an `env.optionalSecrets` name is dropped from the proxy, an `env.secrets` name refuses the provision.",
      ),
  })
  .strict();
const EgressProxy = z
  .object({
    enabled: z
      .boolean()
      .default(true)
      .describe(
        "On (the default) = the pod's DNS is the proxy and the proxy's CA is in every member's trust store. `false` opts this member out; the pod runs without a proxy only when every member opts out.",
      ),
    image: ImageRef.regex(
      /@sha256:[0-9a-f]{64}$/,
      "an image reference pinned by digest (`name@sha256:…`)",
    )
      .optional()
      .describe(
        "The proxy image, pinned by digest. Default: the iron-proxy release this engine was built against.",
      ),
    allow: z
      .array(EgressAllowEntry)
      .default([])
      .describe(
        "Domains the pod may reach, or named lists of them (`github`, `npm`, `pypi`, `docker`); everything else is refused by the proxy. Union across the pod's members.",
      ),
    secrets: z
      .array(EgressSecret)
      .default([])
      .describe(
        "Secrets the pod holds as proxy TOKENS instead of real values.",
      ),
  })
  .strict();
export const Egress = z.object({ proxy: EgressProxy.optional() }).strict();
export const EGRESS_DESCRIPTION =
  "Per-pod egress proxy (a POD only; a standalone container refuses it). The pod holds proxy tokens; the proxy holds the real secrets and the allow-list is the exfiltration boundary. Absent in a pod member = ON with the engine's baseline allow-list (GitHub, the npm and PyPI registries, the OS package mirrors, Claude Code, Codex and the Antigravity CLI, the host's gateway); declared = exactly its own `allow`; `enabled: false` = this member opts out.";

/** `image.pull` — shared with `customizations.ts`. */
export const ImagePull = z.object({ tokenFrom: SecretRef }).strict();
export const IMAGE_PULL_DESCRIPTION =
  "Registry pull token when `ref` is private.";

/** `hostnames` — shared with `customizations.ts` (there, `default`/`port` carry defaults). */
export const Hostnames = z
  .object({
    zone: Zone.optional().describe(
      "Zone under the host's `dns.zones[]`. Defaults to the host's first zone.",
    ),
    default: HostnameTemplate.describe(
      "Template for the default port's hostname, e.g. `dev-{user}.{zone}` or `{user}-{repo}.{zone}`.",
    ),
    port: HostnameTemplate.describe(
      "Template for every other public port, e.g. `{port}-dev-{user}.{zone}`.",
    ),
    advancedCertificate: z
      .boolean()
      .default(false)
      .describe(
        "Opt in to hostnames deeper than one label under the zone (needs a Cloudflare Advanced Certificate).",
      ),
  })
  .strict();

/**
 * `hooks.env` — the allow-list of RESERVED names a hook may see. The
 * allow-list names what the ENGINE set and the env file does not carry. A
 * non-reserved name is already in the env file (or nowhere at all), so
 * listing it is a misunderstanding worth refusing rather than a silent
 * no-op. Duplicates are refused for the same reason. Shared with
 * `customizations.ts`.
 */
export const HooksEnv = z.array(EnvName).superRefine((env, ctx) => {
  const seen = new Set<string>();
  env.forEach((name, i) => {
    if (!(RESERVED_ENV as readonly string[]).includes(name))
      ctx.addIssue({
        code: "custom",
        path: [i],
        message: `\`${name}\` is not a reserved name — hooks.env lists only what the engine sets (${RESERVED_ENV.join(", ")}); everything under env.* already reaches hooks through the env file`,
      });
    else if (seen.has(name))
      ctx.addIssue({
        code: "custom",
        path: [i],
        message: `\`${name}\` is listed twice in hooks.env`,
      });
    seen.add(name);
  });
});
export const HOOKS_ENV_DESCRIPTION =
  "RESERVED names (see the reserved list) a hook may additionally see, e.g. `FACTORY_BROKER_SECRET`. Hooks run under `sudo -u repo.user` with ONLY the env file; a reserved value is invisible unless listed here. Default: none.";

/**
 * The manifest as WRITTEN: every key a file may spell, defaults filled,
 * every refinement applied. `ContainerConfigSchema` below adds the ONE
 * derived field of the frozen contract.
 */
const ContainerConfigBase = z
  .object({
    version: z.literal(1).describe("Manifest format version."),
    repo: z
      .object({
        name: Slug.describe(
          "Short repo name; `{repo}` in templates and half of the compose project name.",
        ),
        url: GitRemoteUrl.optional().describe(
          "Clone URL. Defaults to the calling repository at provision time.",
        ),
        defaultBranch: GitRef.default("main"),
        path: z
          .string()
          .regex(
            /^\/(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._@+/-]+$/,
            "an absolute path inside the container (letters, digits and `. _ @ + / -`, no `..`)",
          )
          .describe("Where the repo is cloned inside the container."),
        user: z
          .string()
          .regex(/^[a-z_][a-z0-9_-]*$/, "a unix user name")
          .default("developer"),
      })
      .strict(),
    host: z.object({ ref: HostRef }).strict(),
    image: z
      .object({
        base: ImageRef.describe(
          `The factory base image (\`${BASE_IMAGE_REF}\`). The entrypoint is inherited from it.`,
        ),
        ref: ImageRef.optional().describe(
          "The repo's own image built FROM `base`. Absent = run `base` directly.",
        ),
        pull: ImagePull.optional().describe(IMAGE_PULL_DESCRIPTION),
      })
      .strict(),
    // Who may hold a container. The block is shared with the fleet file
    // (`schema/access.ts`), where it now lives per fleet entry — the HOST
    // OWNER grants access, a repo cannot grant itself a host.
    access: AccessSchema.default({ ssh: { keySource: "github-keys" } }),
    hostnames: Hostnames,
    ports: z.array(PortSpec).min(1),
    services: Services.default({
      procfile: "Procfile.dev",
      tmuxSession: "dev",
    }),
    resources: Resources.default({ r2: [], upstash: [] }),
    env: Env.default({
      file: ".env.local",
      static: {},
      templated: {},
      secrets: [],
      optionalSecrets: [],
      minted: [],
      computed: [],
      git: {},
    }),
    hooks: z
      .object({
        postClone: z
          .array(Hook)
          .default([])
          .describe("After the clone, before the env file exists."),
        provision: z
          .array(Hook)
          .default([])
          .describe(
            "After the env file is written, in order. First-run and every re-provision.",
          ),
        sync: z
          .array(Hook)
          .default([])
          .describe("After `factory-sync` fast-forwards `sync.branch`."),
        env: HooksEnv.default([]).describe(HOOKS_ENV_DESCRIPTION),
      })
      .strict()
      .default({ postClone: [], provision: [], sync: [], env: [] }),
    agents: Agents.default({
      claude: { mcp: [] },
      http: [],
      plugins: [],
      codex: true,
      antigravity: true,
      chat: { enabled: true, listen: "owner", worktrees: true },
    }),
    features: z
      .object({
        innerDocker: z
          .boolean()
          .default(false)
          .describe(
            "Run under sysbox-runc when the host has it (a WARNING otherwise, never a failure).",
          ),
        mosh: z.boolean().default(false),
      })
      .strict()
      .default({ innerDocker: false, mosh: false }),
    coordination: Coordination.optional().describe(COORDINATION_DESCRIPTION),
    sync: Sync.default({ autoSyncSeconds: 0, restart: [] }),
    teardown: Teardown.default({ preserveVolumes: true }),
    egress: Egress.optional().describe(EGRESS_DESCRIPTION),
    container: ContainerExtras.optional(),
    cache: Cache.optional().describe(CACHE_DESCRIPTION),
  })
  .strict()
  .superRefine((m, ctx) => {
    // ── ports ────────────────────────────────────────────────────────────
    const names = new Set<string>();
    const numbers = new Set<number>();
    let defaults = 0;
    m.ports.forEach((p, i) => {
      if (names.has(p.name))
        ctx.addIssue({
          code: "custom",
          path: ["ports", i, "name"],
          message: `port name \`${p.name}\` is used twice`,
        });
      if (numbers.has(p.port))
        ctx.addIssue({
          code: "custom",
          path: ["ports", i, "port"],
          message: `port ${p.port} is listed twice`,
        });
      names.add(p.name);
      numbers.add(p.port);
      if (p.default) defaults += 1;
      if (p.health && !p.default)
        ctx.addIssue({
          code: "custom",
          path: ["ports", i, "health"],
          message:
            "`health` is probed on the default hostname; only the default port carries it",
        });
    });
    if (defaults !== 1)
      ctx.addIssue({
        code: "custom",
        path: ["ports"],
        message: `exactly one port must be \`default: true\` (found ${defaults})`,
      });
    const publicNames = new Set(
      m.ports
        .filter((p) => p.public && !p.default && !p.pathRouted)
        .map((p) => p.name),
    );

    // ── hostname templates ───────────────────────────────────────────────
    const portCtx = {
      portNames: names,
      allowBarePort: false,
      allowHostname: false,
    };
    for (const key of ["default", "port"] as const) {
      const t = m.hostnames[key];
      if (!t.endsWith(".{zone}"))
        ctx.addIssue({
          code: "custom",
          path: ["hostnames", key],
          message:
            "hostname templates must end in `.{zone}` so the zone check means something",
        });
      const bad = unresolvablePlaceholders(t, {
        ...portCtx,
        allowBarePort: key === "port",
      });
      if (bad.length)
        ctx.addIssue({
          code: "custom",
          path: ["hostnames", key],
          message: `unknown placeholder(s) ${bad.join(", ")}`,
        });
      if (labelsUnderZone(t) > 1 && !m.hostnames.advancedCertificate) {
        ctx.addIssue({
          code: "custom",
          path: ["hostnames", key],
          message: `\`${t}\` is more than one label under the zone; Universal SSL covers \`*.{zone}\` only — set \`hostnames.advancedCertificate: true\` to opt in`,
        });
      }
    }
    if (!m.hostnames.default.includes("{user}"))
      ctx.addIssue({
        code: "custom",
        path: ["hostnames", "default"],
        message:
          "`hostnames.default` must contain `{user}` — every developer gets their own container",
      });
    // Both templates carry `{user}` so no manifest can render a FIXED name —
    // `{port}.{zone}` with a port called `api` would plan the host's own
    // `api.<zone>` gateway hostname as a container route; the per-user check at plan time catches the rest.
    if (!m.hostnames.port.includes("{user}"))
      ctx.addIssue({
        code: "custom",
        path: ["hostnames", "port"],
        message:
          "`hostnames.port` must contain `{user}` — a port hostname without it is one fixed name every developer's container would claim",
      });
    if (publicNames.size > 0 && !m.hostnames.port.includes("{port}"))
      ctx.addIssue({
        code: "custom",
        path: ["hostnames", "port"],
        message:
          "`hostnames.port` must contain `{port}` when more than one port is public",
      });
    if (m.access.tailscale) {
      const bad = unresolvablePlaceholders(m.access.tailscale.hostname, {
        portNames: names,
        allowBarePort: false,
        allowHostname: false,
      });
      if (bad.length)
        ctx.addIssue({
          code: "custom",
          path: ["access", "tailscale", "hostname"],
          message: `unknown placeholder(s) ${bad.join(", ")}`,
        });
      if (m.access.tailscale.hostname.includes("."))
        ctx.addIssue({
          code: "custom",
          path: ["access", "tailscale", "hostname"],
          message: "a Tailscale device name is a single label",
        });
    }
    if (m.coordination) {
      const bad = unresolvablePlaceholders(m.coordination.actorLabel, {
        portNames: names,
        allowBarePort: false,
        allowHostname: false,
      });
      if (bad.length)
        ctx.addIssue({
          code: "custom",
          path: ["coordination", "actorLabel"],
          message: `unknown placeholder(s) ${bad.join(", ")}`,
        });
    }

    // ── env keyset: static ∪ templated ∪ secrets ∪ computed ∪ resource exports ∪ postgres exports, disjoint, none reserved ──
    const owners = new Map<string, string>();
    const claim = (name: string, owner: string, path: (string | number)[]) => {
      if ((RESERVED_ENV as readonly string[]).includes(name)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `\`${name}\` is set by the container engine itself (reserved) — declaring it here would be overwritten`,
        });
        return;
      }
      const prev = owners.get(name);
      if (prev)
        ctx.addIssue({
          code: "custom",
          path,
          message: `\`${name}\` is already declared in ${prev}`,
        });
      else owners.set(name, owner);
    };
    Object.keys(m.env.static).forEach((n) =>
      claim(n, "env.static", ["env", "static", n]),
    );
    // A cache's names point the manager at its volume (schema/cache.ts): nothing else may set them.
    (Object.keys(m.cache ?? {}) as CacheManager[]).forEach((k) =>
      cacheEnvNames(k).forEach((n) => claim(n, `cache.${k}`, ["cache", k])),
    );
    Object.keys(m.env.templated).forEach((n) =>
      claim(n, "env.templated", ["env", "templated", n]),
    );
    m.env.secrets.forEach((n, i) =>
      claim(n, "env.secrets", ["env", "secrets", i]),
    );
    m.env.optionalSecrets.forEach((n, i) =>
      claim(n, "env.optionalSecrets", ["env", "optionalSecrets", i]),
    );
    m.env.minted.forEach((n, i) =>
      claim(n, "env.minted", ["env", "minted", i]),
    );
    m.env.computed.forEach((c, i) =>
      c.exports.forEach((n, j) =>
        claim(n, `env.computed[${i}]`, ["env", "computed", i, "exports", j]),
      ),
    );
    m.resources.r2.forEach((r, i) =>
      Object.entries(r.exports).forEach(
        ([k, n]) =>
          n &&
          claim(n, `resources.r2[${i}]`, ["resources", "r2", i, "exports", k]),
      ),
    );
    m.resources.upstash.forEach((r, i) =>
      Object.entries(r.exports).forEach(
        ([k, n]) =>
          n &&
          claim(n, `resources.upstash[${i}]`, [
            "resources",
            "upstash",
            i,
            "exports",
            k,
          ]),
      ),
    );
    if (m.services.redis)
      (Object.entries(m.services.redis.exports) as [string, string][]).forEach(
        ([k, n]) =>
          claim(n, "services.redis.exports", [
            "services",
            "redis",
            "exports",
            k,
          ]),
      );
    if (m.services.s3?.public !== undefined) {
      // The published store: a declared public port on 9000, not the default
      // (the apex is the app's), so the route, the DNS name and the R1 check
      // all come from the port machinery and `exports.endpoint` is its origin.
      const label = m.services.s3.public;
      const port = m.ports.find((p) => p.name === label);
      const path = ["services", "s3", "public"];
      if (!port)
        ctx.addIssue({
          code: "custom",
          path,
          message: `\`${label}\` is not a declared port — services.s3.public names the public port (on 9000) that publishes the store`,
        });
      else if (port.port !== S3_PORT)
        ctx.addIssue({
          code: "custom",
          path,
          message: `port \`${label}\` is ${port.port}; the store listens on ${S3_PORT}, so the port that publishes it must be ${S3_PORT}`,
        });
      else if (!port.public)
        ctx.addIssue({
          code: "custom",
          path,
          message: `port \`${label}\` is private — services.s3.public needs \`public: true\` on it (the point is an origin reachable from outside the container)`,
        });
      else if (port.default)
        ctx.addIssue({
          code: "custom",
          path,
          message: `port \`${label}\` is the default port — the apex answers with the app, not the store; publish the store on a non-default port`,
        });
    }
    if (m.services.s3) {
      const { buckets, ...rest } = m.services.s3.exports;
      (Object.entries(rest) as [string, string | undefined][]).forEach(
        ([k, n]) =>
          n &&
          claim(n, "services.s3.exports", ["services", "s3", "exports", k]),
      );
      Object.keys(buckets).forEach((n) =>
        claim(n, "services.s3.exports.buckets", [
          "services",
          "s3",
          "exports",
          "buckets",
          n,
        ]),
      );
    }
    if (m.services.postgres)
      Object.keys(m.services.postgres.exports).forEach((n) =>
        claim(n, "services.postgres.exports", [
          "services",
          "postgres",
          "exports",
          n,
        ]),
      );

    // ── templated values: only known placeholders, only PUBLIC ports ─────
    // A private port has no hostname (no record, no route), so `{port:NAME}`
    // for one would render a name that resolves nowhere.
    const routable = new Set(
      m.ports
        .filter((p) => p.public || p.default || p.pathRouted)
        .map((p) => p.name),
    );
    for (const [name, value] of Object.entries(m.env.templated)) {
      const bad = unresolvablePlaceholders(value, {
        portNames: routable,
        allowBarePort: false,
        allowHostname: true,
      });
      if (bad.length)
        ctx.addIssue({
          code: "custom",
          path: ["env", "templated", name],
          message: `unknown placeholder(s) ${bad.join(", ")} — public ports: ${[...routable].join(", ")}`,
        });
    }

    // ── egress.proxy: the swapped secrets are env.secrets, once each ─────
    const proxy = m.egress?.proxy;
    if (proxy) {
      const seen = new Set<string>();
      proxy.secrets.forEach((s, i) => {
        if (
          !m.env.secrets.includes(s.name) &&
          !m.env.optionalSecrets.includes(s.name)
        )
          ctx.addIssue({
            code: "custom",
            path: ["egress", "proxy", "secrets", i, "name"],
            message: `\`${s.name}\` is not in env.secrets or env.optionalSecrets — the proxy can only swap a secret the pod is given`,
          });
        if (seen.has(s.name))
          ctx.addIssue({
            code: "custom",
            path: ["egress", "proxy", "secrets", i, "name"],
            message: `\`${s.name}\` is listed twice`,
          });
        seen.add(s.name);
      });
    }

    // ── agents.http: each server's bearer is a secret the container holds; names unique, not the engine's own ──
    {
      const seen = new Set<string>();
      m.agents.http.forEach((h, i) => {
        if (
          !m.env.secrets.includes(h.bearer) &&
          !m.env.optionalSecrets.includes(h.bearer)
        )
          ctx.addIssue({
            code: "custom",
            path: ["agents", "http", i, "bearer"],
            message: `\`${h.bearer}\` is not in env.secrets or env.optionalSecrets — the server is keyed by a secret the container holds`,
          });
        if (h.name === "gateway" || h.name === "preview")
          ctx.addIssue({
            code: "custom",
            path: ["agents", "http", i, "name"],
            message: `\`${h.name}\` is the engine's own MCP server name`,
          });
        if (seen.has(h.name))
          ctx.addIssue({
            code: "custom",
            path: ["agents", "http", i, "name"],
            message: `\`${h.name}\` is listed twice`,
          });
        seen.add(h.name);
        // `connect`: a connected key is a PERSON's key, swapped by the proxy
        // for the pod owner alone — so the bearer must be one the proxy
        // reads per developer, or a connection would act as everyone.
        if (h.connect) {
          const p = m.egress?.proxy;
          const sec = p?.enabled
            ? p.secrets.find((s) => s.name === h.bearer)
            : undefined;
          if (!sec?.perDeveloper)
            ctx.addIssue({
              code: "custom",
              path: ["agents", "http", i, "connect"],
              message: `\`connect\` needs \`${h.bearer}\` declared under \`egress.proxy.secrets\` with \`perDeveloper: true\` (the proxy enabled) — a connected key is a person's key, swapped for the pod owner alone`,
            });
        }
      });
    }

    // ── sync.restart names Procfile windows; the manifest cannot read the
    // Procfile, but it can at least refuse a restart list with no sync branch
    // when auto-sync is on.
    if (m.sync.autoSyncSeconds > 0 && m.sync.autoSyncSeconds < 30) {
      ctx.addIssue({
        code: "custom",
        path: ["sync", "autoSyncSeconds"],
        message:
          "auto-sync below 30s is a fetch loop against GitHub's rate limit",
      });
    }
  });

/**
 * The manifest as RESOLVED (`ResolvedManifest`, the frozen contract): the
 * written shape plus its derived fields: `coordination.space` (the
 * repository's member name, `memberName`, never a setting) and
 * `agents.chat.harnesses`, the one list both ways of naming the chat agents
 * (`harnesses`, the `harness` shorthand) resolve to. The JSON
 * Schemas are generated from the INPUT side, so no file can spell it.
 */
export const ContainerConfigSchema = ContainerConfigBase.transform(
  (written): ResolvedManifest => {
    // `cache` as the resolved list (schema/cache.ts); it is the last key, so it is
    // appended where it was written. An empty block is no cache at all.
    const { cache: cacheBlock, ...m } = written;
    const cache = resolveCache(cacheBlock);
    const { coordination, ...rest } = m;
    // The chat agents as one list: `harnesses`, else the one-agent shorthand
    // `harness`, else every agent this container sets up. Spread over `m`, not `rest`: the keys keep
    // their positions, and the serialisation the goldens pin is in producer order.
    const { enabled, harness, harnesses, listen, worktrees } = m.agents.chat;
    const resolved = {
      ...m,
      agents: {
        ...m.agents,
        chat: {
          enabled,
          harnesses:
            harnesses ??
            (harness
              ? [harness]
              : CHAT_HARNESSES.filter(
                  (h) => h === "claude" || m.agents[h] !== false,
                )),
          listen,
          worktrees,
        },
      },
    };
    const out = coordination
      ? {
          ...resolved,
          coordination: {
            space: memberName(m.repo.url ?? m.repo.name),
            actorLabel: coordination.actorLabel,
          },
        }
      : { ...rest, agents: resolved.agents };
    return cache ? { ...out, cache } : out;
  },
);

export type ContainerConfigInput = z.input<typeof ContainerConfigSchema>;
