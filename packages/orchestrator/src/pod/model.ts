import type { ResolvedManifest } from "../schema/resolved.ts";
import type { EgressPlan } from "../container/egress.ts";

/**
 * THE PORTABLE POD MODEL: what a pod is, with no runtime in it.
 *
 * `build.ts` makes one from the pod plan and every member's resolved dev-container file; each
 * runtime renders it in its own terms. Today that is one renderer, `runtime/compose/render.ts`
 * (the Compose spec, for Docker). Nothing under
 * `src/pod/` imports a runtime, a runtime client or a serialiser
 * (`tests/pod-model-boundary.test.ts`), so the model cannot grow a Compose key by accident.
 *
 * The concepts, and how a runtime reads each:
 *
 *   - containers: one per process tree. A container either OWNS a network namespace
 *     (`network.mode: own`) or JOINS another's (`join`). A pod's `net` owns the namespace every shared member joins.
 *   - networks: the pod's own networks. `ingress` means the host's front door (Traefik) is
 *     attached to it; `internal` means nothing on it reaches beyond it.
 *   - volumes: named, persistent; `mounts` reference them by key, or a file the engine wrote
 *     on the host (`hostPath`), always by path, never by content.
 *   - shared volumes: a volume of the HOST that outlives every pod and is shared by several
 *     (a member's package-manager cache, keyed by repository, architecture and lockfile): the
 *     engine creates it by its name before the pod starts, a runtime mounts it by that name and
 *     never creates or removes it with the pod; only `container cache prune` removes one.
 *   - secrets by reference: an env value is a literal or `{ secret: NAME }`, a name the
 *     runtime resolves from the provision's secret environment; `envFiles` are 0600 files the
 *     engine writes, each with the NAMES it holds, so a runtime that cannot mount a host file
 *     makes a secret of those names instead. A credential FILE (the git token of a host with no
 *     gateway) is a mount marked `secret`, by path. A value never enters the model.
 *   - routes: hostname, port and who may reach it, per member.
 *   - egress: the proxy plan (allowlist, swapped secrets, addresses), or none.
 *   - the machine's egress (`pod/egress.ts`): the proxy and CA the engine runs with reach
 *     the containers that dial out themselves, as an env file of the standard variables, the
 *     CA mounted read-only, and `machineName` when the proxy is on the machine's loopback.
 *   - limits: processes, memory in MiB (also the swap ceiling) and CPUs; numbers, so each
 *     runtime writes them in its own units.
 *   - the inner-Docker need and what answers it: `dev.innerDocker` says the repository asks
 *     for a Docker daemon inside its container; `innerDocker.runtime` is the sandboxing
 *     runtime the host was probed to have (`sysbox-runc`), never assumed. A need with no
 *     runtime runs without the inner daemon on Docker; a runtime with no such class refuses it.
 */

/** An environment value: a literal, or a reference to a secret the runtime holds by that name. */
export type EnvValue = string | { secret: string };

/** A 0600 file of `NAME=value` lines the engine writes on the host; its contents become environment. */
export interface PodEnvFile {
  path: string;
  /** Every name the file holds: what a runtime that cannot mount the file makes a secret of. */
  names: string[];
}

export interface PodMount {
  /** A named volume of the pod (`PodModel.volumes`), or a file or directory the engine wrote on the host. */
  source: { volume: string } | { hostPath: string };
  /** Where it appears inside the container. */
  target: string;
  readOnly?: true | undefined;
  /**
   * The file holds a credential (a 0600 file the engine wrote, by path, never its content): a runtime
   * that cannot mount a host file makes a secret of it, and none ever copies it into its own rendering.
   */
  secret?: true | undefined;
}

interface NetworkAttachment {
  /** A `PodNetwork.key`. */
  network: string;
  /** A fixed address on that network, when the pod's plan reserves one. */
  address?: string | undefined;
}

/** Whose network namespace a container runs in. */
export type ContainerNetwork =
  | { mode: "join"; owner: string }
  | {
      mode: "own";
      attach: NetworkAttachment[];
      /** Resolvers, when they are not the runtime's own (the egress proxy). */
      dns?: string[] | undefined;
    };

/**
 * What a container is in the pod:
 *   - `app`: a single container's one service (it owns its namespace);
 *   - `net`: a pod's namespace owner (the tailnet device, the front door, the select loop);
 *   - `member`: a repository's dev environment in a pod;
 *   - `cache`, `cache-rest`, `store`, `store-init`: a member's `services.redis` / `services.s3`;
 *   - `service`: another container of a repository's own compose file;
 *   - `egress`: the pod's egress proxy.
 */
type ContainerRole =
  | "app"
  | "net"
  | "member"
  | "cache"
  | "cache-rest"
  | "store"
  | "store-init"
  | "service"
  | "egress";

export interface PodLimits {
  pids: number;
  /** In MiB; also the swap ceiling. */
  memoryMib?: number | undefined;
  cpus?: number | undefined;
}

interface PodHealth {
  /** A shell command; healthy when it exits 0. */
  command: string;
  intervalSeconds: number;
  retries: number;
}

/** What a dev container is, beyond how it runs: who works in it, where, and what it runs. */
export interface DevFacts {
  /** `owner/name`, for a pod member. */
  slug?: string | undefined;
  user: string;
  workdir: string;
  /** Every port the repository declares (routed or not). */
  ports: number[];
  /** A pod member's own sshd port in the shared namespace. */
  sshPort?: number | undefined;
  hooks: ResolvedManifest["hooks"];
  /** Postgres runs inside the dev container itself, on its own volume. */
  postgres: boolean;
  /**
   * The repository asks for a Docker daemon inside its container (`features.innerDocker`),
   * whether or not anything answers it: `PodContainer.innerDocker` is what does.
   */
  innerDocker: boolean;
}

export interface PodContainer {
  name: string;
  role: ContainerRole;
  image: string;
  /** `always` for a registry image, `never` for one built on this machine; absent = the runtime's default. */
  pull?: "always" | "never" | undefined;
  /** Runs once to completion at each start, never restarted. */
  oneshot?: true | undefined;
  /** The sandboxing runtime that answers `dev.innerDocker`, when the host has one. */
  innerDocker?: { runtime: string } | undefined;
  /** Replaces the image's entrypoint (literal argv: no runtime interpolation). */
  entrypoint?: string[] | undefined;
  /** Arguments to the entrypoint (literal argv). */
  command?: string[] | undefined;
  env: Record<string, EnvValue>;
  /** Secrets by reference: files the engine writes, with the names each holds. */
  envFiles: PodEnvFile[];
  network: ContainerNetwork;
  dependsOn: { name: string; until: "started" | "healthy" }[];
  /** Absent = the runtime's default set (the inner-Docker exception). */
  capabilities?: { drop: string[]; add: string[] } | undefined;
  noNewPrivileges: boolean;
  limits: PodLimits;
  /**
   * A name that resolves, in the container, to the machine the runtime runs on (pod/egress.ts
   * `MACHINE_HOST_NAME`): how a proxy on the machine's loopback is reached. A container that
   * joins another's namespace shares that one's resolver, so only a namespace owner has it.
   */
  machineName?: string | undefined;
  /** Names that resolve to loopback in the container's namespace: the compose services that joined it. Only an owner has them. */
  loopbackNames?: string[] | undefined;
  /** Runs as this user, in this folder, in place of the image's own. */
  user?: string | undefined;
  workdir?: string | undefined;
  /** Host devices passed through (`/dev/net/tun`). */
  devices: string[];
  sysctls: Record<string, string>;
  health?: PodHealth | undefined;
  mounts: PodMount[];
  /** Folders in memory: `/path`, or `/path:size=64m`. */
  tmpfs?: string[] | undefined;
  /** The size of `/dev/shm`; absent = the runtime's default. */
  shmMib?: number | undefined;
  ulimits?: Record<string, { soft: number; hard: number }> | undefined;
  /** For `app` and `member`. */
  dev?: DevFacts | undefined;
}

export interface PodNetwork {
  key: string;
  /** The host's front door is attached to it (it routes to what sits there). */
  ingress: boolean;
  /** Nothing on it reaches beyond it. */
  internal: boolean;
  addressing?: { subnet: string; ipRange: string; gateway: string } | undefined;
}

/** Who may reach a route: behind the gateway's sign-in, or anyone. */
export type RouteAuth = "github" | "none";

export interface PodRoute {
  /** The dev container whose port it is (`PodContainer.name`). */
  container: string;
  /** The port's declared name. */
  name: string;
  port: number;
  hostname: string;
  /**
   * `apex`: the hostname itself; `paths`: some paths of the apex (the prefixes and regexps);
   * `port`: the port's own hostname.
   */
  match:
    | { kind: "apex" }
    | { kind: "paths"; prefixes: string[]; regexps: string[] }
    | { kind: "port" };
  auth: RouteAuth;
}

/** A volume of the host shared beyond the pod (`PodModel.shared`). */
export interface PodSharedVolume {
  /** What `mounts` reference it by. */
  key: string;
  /** The volume's name on the host, the same in every pod that mounts it. */
  name: string;
  /** The labels it is made with: what it is for, in the clear (`docker volume ls`, the prune's selector). */
  labels?: Record<string, string> | undefined;
}

export interface PodModel {
  /** A single container, or a pod of members around one namespace owner. */
  kind: "container" | "pod";
  /** The project: every runtime name derives from it. */
  name: string;
  /** The developer it belongs to. */
  user: string;
  /** In start order: a namespace owner before what joins it. */
  containers: PodContainer[];
  networks: PodNetwork[];
  /** Named volumes, in declaration order. */
  volumes: string[];
  /** Volumes of the host the pod mounts but does not own (absent = none). */
  shared?: PodSharedVolume[] | undefined;
  routes: PodRoute[];
  egress?: EgressPlan | undefined;
}
