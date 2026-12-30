import type { ContainerExtras, SideService } from "./container-config.js";
import type { ResolvedCache } from "./cache.js";

/**
 * `ResolvedManifest` — the ONE shape everything downstream of validation
 * consumes: the container engine (`container/**`), `plan.ts`, the
 * `FACTORY_MANIFEST` JSON the image's entrypoint reads,
 * and the goldens. It is the normalized devcontainer.json reader output,
 * with defaults filled and every refinement passed, so the repo's config
 * can evolve without changing what the container receives.
 *
 * This internal contract is written out by hand and tested against the
 * normalized reader output and golden payloads. Changing a
 * field here is a contract change for the image — bump the golden
 * deliberately (`UPDATE_GOLDEN=1`), never as a side effect.
 *
 * Key ORDER matters: the golden is `JSON.stringify(manifest, null, 2)` and
 * zod emits object keys in schema-definition order, so the top-level order
 * below (`RESOLVED_MANIFEST_KEYS`) is the order every producer must use.
 * Optional keys are ABSENT when unset, never `null`.
 */

/** A hook as the entrypoint reads it: a command string (fatal), or the named form with `fatal` always filled. */
type ResolvedHook =
  | string
  | {
      /** Command, run in `repo.path` as `repo.user` with the env file sourced. */
      run: string;
      name?: string | undefined;
      /** A failing fatal hook fails the provision; a non-fatal one warns. */
      fatal: boolean;
    };

export interface ResolvedPort {
  port: number;
  /** Names the port in `{port:NAME}`, `hostnames.port` and the Traefik router. */
  name: string;
  /** Reachable through ingress. */
  public: boolean;
  /** The one port served at `hostnames.default`. Exactly one is true. */
  default: boolean;
  /** The file names no port: this one was assumed, and two such members of a pod do not clash. */
  assumed?: true | undefined;
  /** Served on `hostnames.default` by path rather than on its own hostname. */
  pathRouted: boolean;
  pathPrefixes?: string[] | undefined;
  pathRegexps?: string[] | undefined;
  /** Path probed after provision through the public hostname (default port only). */
  health?: string | undefined;
  /**
   * Who may reach the port's public hostname, when declared: `github` (the
   * sign-in gate) or `none` (open). Absent = `github`, except the port
   * `services.s3.public` names, which is `none` (`container/routes.ts` `portAuth`).
   */
  auth?: "github" | "none" | undefined;
  /** `factory-watchdog` watches the Procfile window this port's name matches. */
  watchdog: boolean;
  /** Sources/output globs the watchdog's stale-build-output predicate compares. */
  build?:
    | {
        sources: string[];
        output: string;
      }
    | undefined;
}

interface ResolvedPostgres {
  /** `image-provided` or the exact major the base image ships. */
  version: "image-provided" | number;
  databases: string[];
  /** Env NAME → database, each written as a `postgresql://` URL. */
  exports: Record<string, string>;
  /** The cluster's port; absent = 5432. */
  port?: number;
}

/** `services.redis`: a container-local Redis, loopback, per developer. */
interface ResolvedRedis {
  exports: {
    /** Receives `redis://localhost:6379`. */
    url?: string | undefined;
    /** Receives `http://localhost:8079` (the Upstash-REST-compatible proxy). */
    restUrl?: string | undefined;
    /** Receives the proxy's bearer token, minted per provision. */
    restToken?: string | undefined;
  };
}

/** `services.s3`: a container-local S3-compatible object store, loopback, per developer. */
interface ResolvedS3 {
  /** Created at every `up`, idempotently. */
  buckets: string[];
  /** The declared public port (on 9000) that publishes the store; `exports.endpoint` is then its `https://` hostname. */
  public?: string | undefined;
  exports: {
    /** Receives `http://localhost:9000`, or `https://<hostname>` of the `public` port. */
    endpoint?: string | undefined;
    /** Receives the access key id (`factory`). */
    accessKeyId?: string | undefined;
    /** Receives the secret access key, minted per provision. */
    secretAccessKey?: string | undefined;
    /** Env NAME → bucket name. */
    buckets: Record<string, string>;
  };
}

export interface ResolvedManifest {
  /** Always 1: the resolved shape's own version, independent of what the repo committed. */
  version: 1;
  repo: {
    name: string;
    /** Clone URL; absent = the calling repository at provision time. */
    url?: string | undefined;
    defaultBranch: string;
    /** Absolute path of the clone inside the container. */
    path: string;
    /** The unix user the clone, the hooks and every window run as. */
    user: string;
  };
  host: {
    /** A `host.ref` (a path or a repository reference) (`hostref.ts`). */
    ref: string;
  };
  image: {
    /** The factory base image the entrypoint is inherited from. */
    base: string;
    /** The repo's own image built FROM `base`; absent = run `base` directly. */
    ref?: string | undefined;
    /** Registry pull token when `ref` is private. */
    pull?: { tokenFrom: string } | undefined;
  };
  access: {
    github?:
      | {
          org?: string | undefined;
          users?: string[] | undefined;
        }
      | undefined;
    ssh: {
      keySource: "github-keys" | "sshid" | "list";
      users?:
        | Record<
            string,
            {
              sshid?: string | undefined;
              keys?: string[] | undefined;
            }
          >
        | undefined;
    };
    tailscale?:
      | {
          /** RENDERED for the user by the time it reaches a container (`lifecycle.ts resolvedManifestFor`). */
          hostname: string;
        }
      | undefined;
  };
  hostnames: {
    zone?: string | undefined;
    default: string;
    port: string;
    advancedCertificate: boolean;
  };
  ports: ResolvedPort[];
  services: {
    /** The other containers of the repository's own compose file. */
    compose?: SideService[] | undefined;
    postgres?: ResolvedPostgres | undefined;
    redis?: ResolvedRedis | undefined;
    s3?: ResolvedS3 | undefined;
    /** Procfile whose entries become tmux windows (`factory-start`). */
    procfile: string;
    /** The Procfile entry the default port belongs to. */
    primary?: string | undefined;
    tmuxSession: string;
  };
  resources: {
    r2: {
      name: string;
      exports: {
        endpoint?: string | undefined;
        accessKeyId?: string | undefined;
        secretAccessKey?: string | undefined;
        bucket?: string | undefined;
      };
    }[];
    upstash: {
      name: string;
      region?: string | undefined;
      exports: {
        restUrl?: string | undefined;
        restToken?: string | undefined;
      };
    }[];
  };
  env: {
    /** Path, relative to `repo.path`, of the env file every process sources. */
    file: string;
    static: Record<string, string>;
    templated: Record<string, string>;
    /** Names fetched from the host's secrets provider — exactly these reach the container. */
    secrets: string[];
    /** Names fetched when the provider holds them, skipped otherwise (an integration wired up later). */
    optionalSecrets: string[];
    /** Names the engine makes at random, once per container, and keeps; nothing else holds them. */
    minted: string[];
    computed: {
      /** Run ON THE RUNNER before provision; prints `NAME=value` lines. */
      script: string;
      exports: string[];
    }[];
    git: {
      userName?: string | undefined;
      userEmail?: string | undefined;
    };
  };
  hooks: {
    postClone: ResolvedHook[];
    provision: ResolvedHook[];
    sync: ResolvedHook[];
    /** RESERVED names a hook may additionally see (`sudo --preserve-env`). */
    env: string[];
  };
  agents: {
    claude: { mcp: string[] };
    /** HTTP MCP servers keyed by a secret the container holds (`agents.http`). */
    http: {
      name: string;
      url: string;
      bearer: string;
      /** Claude Code in a pod also sends `<owner>/<name>` in this header on this server's calls from each repository's checkout (a per-repository local-scope entry; the shared root's sends none). */
      repositoryHeader?: string | undefined;
      /** The key is CONNECTED from the app (OAuth at the issuer through the gateway) rather than seeded; `bearer` is a `perDeveloper` proxy secret. */
      connect?:
        | {
            /** The scopes asked for at the issuer (the endpoints are discovered from `url`). */
            scopes: string[];
            /** Trades the OAuth bearer for the durable credential the proxy swaps; absent = the access token is stored. */
            mintUrl?: string | undefined;
            /** `DELETE`d with the durable credential as the bearer on Disconnect; absent = the credential is only forgotten. */
            revokeUrl?: string | undefined;
          }
        | undefined;
    }[];
    plugins: string[];
    codex: boolean;
    antigravity: boolean;
    chat: {
      enabled: boolean;
      harnesses: ("claude" | "codex" | "antigravity")[];
      listen: "owner" | "workspace";
      worktrees: boolean;
    };
  };
  features: {
    innerDocker: boolean;
    mosh: boolean;
  };
  coordination?:
    | {
        space: string;
        /** RENDERED for the user by the time it reaches a container. */
        actorLabel: string;
      }
    | undefined;
  sync: {
    branch?: string | undefined;
    autoSyncSeconds: number;
    restart: string[];
  };
  teardown: {
    preserveVolumes: boolean;
  };
  /** Per-pod egress proxy; absent = no proxy. */
  egress?:
    | {
        proxy?:
          | {
              enabled: boolean;
              /** Digest-pinned; absent = the engine's own pin. */
              image?: string | undefined;
              allow: string[];
              secrets: {
                name: string;
                hosts: string[];
                headers: string[];
                require: boolean;
                /** The value is the pod owner's own (`NAME__<LOGIN>` in the store), never the shared `NAME`. */
                perDeveloper: boolean;
              }[];
            }
          | undefined;
      }
    | undefined;
  /** The volumes, folders in memory and limits the dev-container file gives its own container; absent = none. */
  container?: ContainerExtras | undefined;
  /**
   * Package-manager caches on volumes of the host (schema/cache.ts); absent = none. A pod
   * member only: the entrypoint makes each `path` the repository user's before any hook.
   */
  cache?: ResolvedCache[] | undefined;
}

/** The top-level keys, in the order every producer emits them. */
/**
 * The serialisation the container engine writes to `manifest.json` and the
 * goldens pin: two-space indent, trailing newline, keys in producer order.
 * ONE function so the golden, `lifecycle.ts` and any future producer cannot
 * disagree on whitespace.
 */
export function resolvedManifestText(manifest: ResolvedManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
