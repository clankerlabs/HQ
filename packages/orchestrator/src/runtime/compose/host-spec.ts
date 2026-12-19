import { ActionNeededError } from "../../action-needed.js";
import { readHostFiles } from "../../host/files.js";
import { shellQuote } from "../../host/shell.js";
import type { SshTarget } from "../../transport/ssh.js";
import { TRAEFIK_IMAGE_PINNED } from "../../host/layout.js";
import { machineProvider } from "../../providers/machine/index.js";
import { ingressProvider } from "../../providers/ingress/index.js";
import type { HostSpec } from "../../schema/host.js";
import { containerEngineOf } from "./engine.js";
import { declaresComposeRuntime, gatewayProjectOf } from "./names.js";

export { declaresComposeRuntime } from "./names.js";

/**
 * THE ONE READER OF THE HOST SPEC for the compose runtime's programs (the host's stack, a pod's
 * stage, the images' stage). Every other module under `runtime/compose/` takes these facts, never the
 * spec's keys, so a reshape of the host spec is a change of this file alone.
 *
 * What the compose runtime declares through the Docker and Command providers needs the Docker daemon
 * to be reachable from where the program runs. Today that is a host that IS this machine (the local
 * socket). A server reached over ssh keeps its converge until its stage reaches the daemon over
 * `ssh://`.
 */
export interface ComposeHostFacts {
  /** The host's id: the prefix of every stage of the host (`<host>-<pod>`, `<host>-images`). */
  id: string;
  /** The runtime's resources are declared as stage resources for this host. */
  declared: boolean;
  /** The folder holding Traefik's file, the routes and each container's files. */
  hostDir: string;
  /** Where Traefik's port 80 is published: `127.0.0.1:<port>` on this machine. */
  web: { ip: string; port: number };
  /** Traefik's static file, as the host's ingress chose it. */
  traefikYml: string;
  /** Traefik's image, pinned by digest. */
  traefikImage: string;
  /** The gateway's compose project, on a host whose converge still starts one. */
  gatewayProject?: string | undefined;
}

/** The facts the host's own resources are declared from. */
export function composeHostFacts(
  spec: HostSpec,
  files: Parameters<
    ReturnType<typeof ingressProvider>["traefik"]
  >[1] = readHostFiles(),
): ComposeHostFacts {
  const machine = machineProvider(spec);
  const bind = machine.webBind(spec);
  // Traefik is published where the machine says and nowhere else: a declared host whose machine
  // names no address is refused, never published on every address.
  if (bind === undefined)
    throw new Error(
      `host ${spec.id}: its machine (${spec.machine.provider}) names no address for Traefik's port, and a host whose runtime is declared as stage resources publishes it only where the machine says`,
    );
  const at = bind.lastIndexOf(":");
  return {
    id: spec.id,
    declared: declaresComposeRuntime(spec),
    hostDir: machine.hostDir(spec),
    web: { ip: bind.slice(0, at), port: Number(bind.slice(at + 1)) },
    traefikYml: ingressProvider(spec).traefik(spec, files).yml,
    traefikImage: TRAEFIK_IMAGE_PINNED,
    gatewayProject: gatewayProjectOf(spec),
  };
}

/**
 * The runtime's resources are made by the infrastructure binary in THIS process, as the user who runs
 * the verbs: the Docker socket, the host's folder and every `docker` command of a Command resource.
 * `transport.local.runAs: root` exists for a user who cannot use Docker (the scripts go through
 * `sudo -n`), and nothing of a stage runs under sudo. So such a host is refused unless this process is
 * root, naming the two ways out; there is no sudo path for a stage.
 */
export function assertRuntimeRunnable(
  spec: HostSpec,
  uid: number | undefined = process.getuid?.(),
): void {
  if (!declaresComposeRuntime(spec)) return;
  if (spec.transport.local?.runAs !== "root" || uid === 0) return;
  throw new ActionNeededError(
    `host ${spec.id}: \`transport.local.runAs: root\` runs the host's scripts through sudo, but its containers, networks and files are made by this process${uid === undefined ? "" : ` (uid ${uid})`}, which cannot use the Docker socket or write ${machineProvider(spec).hostDir(spec)}: run hq as root, or give this user Docker access (the \`docker\` group) and remove \`runAs: root\``,
  );
}

/** The stage of one pod: `<host>-<pod>`, in the host's own app. */
export function podStageName(hostId: string, project: string): string {
  return `${hostId}-${project}`;
}

/** The stage of the images built on the machine: `<host>-images`. */
export function imagesStageName(hostId: string): string {
  return `${hostId}-images`;
}

/** The host as the runner reaches it when it is this machine: no key, no network. */
export function machineTarget(spec: HostSpec): SshTarget {
  return {
    host: "localhost",
    user: machineProvider(spec).sshUser(spec),
    privateKey: "",
    hostKey: { alias: spec.id },
    transport: "local",
    containerEngine: containerEngineOf(spec).id,
  };
}

/**
 * A read of the machine, never a change: the containers of every pod still on the host, whether its
 * stage made it (`hq.host`) or a compose project under the host's folder did. `host down` refuses while
 * there is one, naming it, so a developer's environment is never cut off by a host verb.
 */
export function podsOnHostScript(spec: HostSpec): string {
  const dir = machineProvider(spec).hostDir(spec);
  return `set -eu
docker ps -a --filter ${shellQuote(`label=hq.host=${spec.id}`)} --filter label=hq.pod --format '{{.Names}}'
docker ps -a --format '{{.Label "com.docker.compose.project.working_dir"}}	{{.Names}}' | awk -F '\\t' -v d=${shellQuote(`${dir}/containers/`)} 'index($1, d) == 1 { print $2 }'
`;
}
