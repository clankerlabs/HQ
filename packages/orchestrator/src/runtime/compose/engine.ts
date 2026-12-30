/**
 * THE CONTAINER ENGINE of the compose runtime: Docker or Podman, rootful or rootless. The one
 * place that knows which command runs a container, and the one place that names what differs.
 * Nothing outside this file spawns `docker` or `podman` by name, and no script is handed to a
 * machine without passing through `withEngine` (`tests/container-engine-seam.test.ts`).
 *
 * THE VOCABULARY IS THE DOCKER CLI's. Podman's command line is the open, Docker-compatible one
 * (`run`, `exec`, `inspect`, `network`, `volume`, `compose`, `info --format`), so every script the
 * engine writes says `docker …` once, and `withEngine` binds that word to the host's engine: for
 * Docker it adds nothing (the scripts are byte for byte what they were), for Podman it adds one
 * shell function that runs `podman` with the same arguments. A script is therefore written and
 * read once, and a golden of it for each engine is a golden of this seam.
 *
 * WHICH ENGINE is the host spec's `containerEngine` (default `docker`). It is stated, never
 * guessed (`hq where` reports what the machine has, and changes nothing): a machine that has the other one is
 * told so by `engineProblems`, which refuses with the reason; nothing switches by itself. What a
 * machine can do is read from it by `engineProbe`, never assumed. ONE judgement, `engineProblems`,
 * answers both callers: `hq doctor --host` (readiness.ts reads the facts with its own probes) and
 * `host up` / `host converge` on this machine (`assertEngineFits` reads them through the transport
 * the converge uses), which refuse before anything is created. `pod provision` relies on that
 * converge having passed: it does not look again.
 *
 * WHAT DIFFERS, each named and each held by a test:
 *
 *   - `compose`: `docker compose` is Docker's plugin; `podman compose` hands the project to an
 *     external provider and says so on stderr unless `PODMAN_COMPOSE_WARNING_LOGS=false`, which
 *     the prelude sets. The one provider the engine supports is `docker-compose` (Compose v2): the
 *     engine looks containers up by Compose v2's names (`<project>-<service>-1`), and
 *     `podman-compose` names them `<project>_<service>_1`, so it is refused (`engineProblems`);
 *   - the API socket: `docker-compose` talks to Podman's socket (`podman.socket`), which is not
 *     running by default; the probe reports it and `socketProblem` names the command that starts it;
 *   - published ports below 1024: a rootless engine may bind one only when the kernel's
 *     `net.ipv4.ip_unprivileged_port_start` is that low, or the engine runs as root. The default
 *     web port is 80 (`transport.local.port` moves it), so a rootless engine on a machine whose
 *     sysctl is 1024 is refused with that reason by `host up` and `host converge`, before anything
 *     is created;
 *   - `host-gateway`, the compose `extra_hosts` value that gives a container the machine's address
 *     (how a pod reaches the machine's proxy): Docker resolves it to the bridge's gateway, Podman
 *     to the same (the network's gateway) from 4.9, the oldest release this was run with;
 *   - sysbox (`--sysbox`, the `sysbox-runc` runtime for a repository's inner Docker) is Docker's:
 *     it is not available under Podman, and a pod that asks for inner Docker runs without it,
 *     with the warning that says so;
 *   - the storage root (`DockerRootDir` there, `Store.GraphRoot` here), where the free-disk check
 *     reads the disk a pod's volumes live on;
 *   - templates: `ps --format` has no `.Label`, `network inspect` has no `.IPAM` or `.Containers`,
 *     and `info` has no `.SecurityOptions` or `.Runtimes` on Podman, and its default network is
 *     `podman`, not `bridge`: the scripts use `inspect` for a label, `ps --filter network=` for a
 *     network's members, and `defaultGatewayProbe` / `usernsProbe` for the rest. Each template of
 *     `src/` was run against a real Podman 4.9 (`test/container-engine.net.test.ts`);
 *   - the engine's own settings (`/etc/docker/daemon.json`, user-id remapping) belong to a machine
 *     the engine installs Docker on; Podman is for this machine (`transport.provider: local`), whose
 *     engine the engine installs nothing on.
 */

import type { ContainerEngineId } from "../../schema/host.js";

export type { ContainerEngineId };

interface ContainerEngine {
  readonly id: ContainerEngineId;
  /** How a person says it. */
  readonly label: string;
  /** The program that runs a container. */
  readonly binary: string;
  /** Go template of `info --format` that prints the engine's version. */
  readonly versionTemplate: string;
  /** Go template of `info --format` that prints `true` for a rootless engine. */
  readonly rootlessTemplate: string;
  /** Go template of `info --format` that prints `true` when the engine's API socket is listening, "" when it has none to ask. */
  readonly socketTemplate: string;
  /** Go template of `info --format` that prints the folder the engine keeps images and volumes in. */
  readonly storageTemplate: string;
  /** The folder to read the disk of when the engine does not say. */
  readonly storageDefault: string;
  /** The network a container joins when none is named, and the Go template of `network inspect` that prints its gateway. */
  readonly defaultNetwork: string;
  readonly gatewayTemplate: string;
  /** Shell that prints `remap` when the engine's daemon remaps user ids and `off` otherwise. */
  readonly usernsProbe: string;
  /** What a person installs when the program is not there. */
  readonly installHint: string;
  /** What lets this user run it, said after "make this user able to use it". */
  readonly accessHint: string;
  /** What is missing when `compose` answers nothing, and what to install. */
  readonly composeHint: string;
  /** The oldest release a pod was run on, as `[major, minor]`. */
  readonly minVersion: readonly [number, number];
  /** The programs `compose` hands the project to, in the order the engine tries them (none: the engine's own plugin). */
  readonly composeProviders: readonly string[];
  /** The `sysbox-runc` runtime exists for this engine. */
  readonly sysbox: boolean;
  /** Shell lines run first in every script handed to the machine ("" when the engine is the vocabulary). */
  readonly prelude: string;
}

const ENGINES: Record<ContainerEngineId, ContainerEngine> = {
  docker: {
    id: "docker",
    label: "Docker",
    binary: "docker",
    versionTemplate: "{{.ServerVersion}}",
    // `docker info` lists `name=rootless` among the security options of a rootless daemon.
    rootlessTemplate:
      '{{range .SecurityOptions}}{{if eq . "name=rootless"}}true{{end}}{{end}}',
    socketTemplate: "",
    storageTemplate: "{{.DockerRootDir}}",
    storageDefault: "/var/lib/docker",
    defaultNetwork: "bridge",
    gatewayTemplate: "{{range .IPAM.Config}}{{.Gateway}}{{end}}",
    usernsProbe: `docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -q 'name=userns' && echo remap || echo off`,
    installHint: "Docker Engine (Linux) or Docker Desktop",
    accessHint: "(the `docker` group), or set `transport.local.runAs: root`",
    composeHint: "no compose plugin (`docker compose`): install it",
    minVersion: [28, 0],
    composeProviders: [],
    sysbox: true,
    prelude: "",
  },
  podman: {
    id: "podman",
    label: "Podman",
    binary: "podman",
    versionTemplate: "{{.Version.Version}}",
    rootlessTemplate: "{{.Host.Security.Rootless}}",
    socketTemplate: "{{.Host.RemoteSocket.Exists}}",
    storageTemplate: "{{.Store.GraphRoot}}",
    storageDefault: "/var/lib/containers/storage",
    defaultNetwork: "podman",
    gatewayTemplate: "{{range .Subnets}}{{.Gateway}}{{end}}",
    // Podman has no daemon whose settings remap ids (its rootless user namespace is not that setting).
    usernsProbe: "echo off",
    installHint: "Podman",
    accessHint:
      "(a rootless Podman needs the user's range in `/etc/subuid` and `/etc/subgid`), or set `transport.local.runAs: root`",
    composeHint:
      "no compose provider (`podman compose` runs an external one): install `docker-compose`, the one this release supports",
    minVersion: [4, 9],
    composeProviders: ["docker-compose", "podman-compose"],
    sysbox: false,
    prelude: `# container engine: podman (the host spec's containerEngine). The scripts speak the Docker CLI, which Podman's is.
docker() {
  # Podman publishes a port on no one network, so it has no gateway priority to give.
  case "\${1:-} \${2:-} \${3:-}" in "network connect --gw-priority") shift 4; set -- network connect "$@" ;; esac
  command podman "$@"
}
export -f docker
export PODMAN_COMPOSE_WARNING_LOGS=false
`,
  },
};

/**
 * How Traefik joins one more network. Docker holds a container's published ports on the network that is its gateway, and
 * a join may make the new network that: for a moment 80 and 443 refuse connections, which fails the certificate the
 * new name has just asked for. Below the others, the network never is.
 */
export const JOIN_NETWORK = "docker network connect --gw-priority -1";

/** The engine a host spec names; Docker when it names none. */
export function containerEngineOf(spec: {
  containerEngine?: ContainerEngineId | undefined;
}): ContainerEngine {
  return ENGINES[spec.containerEngine ?? "docker"];
}

/** A script, with the host's engine bound to the word `docker` (the scripts' one vocabulary). */
export function withEngine(
  script: string,
  engine: ContainerEngineId | undefined,
): string {
  const prelude = ENGINES[engine ?? "docker"].prelude;
  return prelude === "" ? script : `${prelude}${script}`;
}

/** The command line that runs the engine's own program with `args`: for a process this engine spawns itself. */
export function engineArgv(
  spec: { containerEngine?: ContainerEngineId | undefined },
  args: readonly string[],
): string[] {
  return [containerEngineOf(spec).binary, ...args];
}

/** Shell that sets `ROOT` to the folder the engine keeps volumes in: its own answer, else its usual place. */
export function storageRootProbe(
  engine: ContainerEngineId | undefined,
): string {
  const e = ENGINES[engine ?? "docker"];
  return `ROOT=$(docker info -f '${e.storageTemplate}' 2>/dev/null || echo ${e.storageDefault})`;
}

/** Shell that prints the gateway of the engine's default network: the address a container dials the machine at. */
export function defaultGatewayProbe(
  engine: ContainerEngineId | undefined,
): string {
  const e = ENGINES[engine ?? "docker"];
  return `docker network inspect ${e.defaultNetwork} --format '${e.gatewayTemplate}' 2>/dev/null | head -n 1 || true`;
}

/** Shell that prints `remap` when the engine remaps user ids (`security.userns`) and `off` when it does not. */
export function usernsProbe(engine: ContainerEngineId | undefined): string {
  return ENGINES[engine ?? "docker"].usernsProbe;
}

/**
 * The facts of the machine's engine, one `key=value` line each. It runs with the engine bound
 * (`withEngine`), reads, and changes nothing. A missing program is a fact, not a failure.
 */
export function engineProbe(engine: ContainerEngineId | undefined): string {
  const e = ENGINES[engine ?? "docker"];
  return `echo "engine=${e.id}"
for e in docker podman; do command -v "$e" >/dev/null 2>&1 && echo "present=$e"; done
if command -v ${e.binary} >/dev/null 2>&1 && ${e.binary} info >/dev/null 2>&1; then
  echo "answers=yes"
  echo "version=$(${e.binary} info --format '${e.versionTemplate}' 2>/dev/null)"
  echo "rootless=$(${e.binary} info --format '${e.rootlessTemplate}' 2>/dev/null | grep -q true && echo yes || echo no)"
  if ${e.binary} compose version >/dev/null 2>&1; then echo "compose=yes"; else echo "compose=no"; fi
${
  e.socketTemplate === ""
    ? ""
    : `  echo "socket=$(${e.binary} info --format '${e.socketTemplate}' 2>/dev/null | grep -q true && echo yes || echo no)"
  for p in ${e.composeProviders.join(" ")}; do command -v "$p" >/dev/null 2>&1 && { echo "provider=$p"; break; }; done
`
}else
  echo "answers=no"
fi
echo "port-start=$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start 2>/dev/null || echo unknown)"
`;
}

export interface EngineFacts {
  /** The engine the spec names. */
  engine: ContainerEngineId;
  /** The engines whose program is on the machine. */
  present: ContainerEngineId[];
  /** The named engine answers `info`. */
  answers: boolean;
  version?: string | undefined;
  rootless?: boolean | undefined;
  compose?: boolean | undefined;
  /** The engine's API socket listens (Podman). */
  socket?: boolean | undefined;
  /** The program `podman compose` runs. */
  provider?: string | undefined;
  /** `net.ipv4.ip_unprivileged_port_start`, when the kernel says. */
  portStart?: number | undefined;
}

/** Reads `engineProbe`'s output. A line it does not know is ignored, a fact it lacks stays undefined. */
export function parseEngineFacts(out: string): EngineFacts {
  const facts: EngineFacts = { engine: "docker", present: [], answers: false };
  for (const line of out.split("\n")) {
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k === "engine" && v in ENGINES) facts.engine = v as ContainerEngineId;
    else if (k === "present" && v in ENGINES)
      facts.present.push(v as ContainerEngineId);
    else if (k === "answers") facts.answers = v === "yes";
    else if (k === "version" && v) facts.version = v;
    else if (k === "rootless") facts.rootless = v === "yes";
    else if (k === "compose") facts.compose = v === "yes";
    else if (k === "socket") facts.socket = v === "yes";
    else if (k === "provider" && v) facts.provider = v;
    else if (k === "port-start" && /^\d+$/.test(v)) facts.portStart = Number(v);
  }
  return facts;
}

const versionAtLeast = (
  version: string,
  min: readonly [number, number],
): boolean => {
  const m = /^(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const [maj, minor] = [Number(m[1]), Number(m[2])];
  return maj > min[0] || (maj === min[0] && minor >= min[1]);
};

/** `docker info` and `podman info` in one question: the version, then whether the engine runs without root. */
export function infoFormat(engine: ContainerEngineId | undefined): string {
  const e = ENGINES[engine ?? "docker"];
  return `${e.versionTemplate}|${e.rootlessTemplate}|${e.socketTemplate}`;
}

/** Reads the answer to `infoFormat`. */
export function parseInfo(out: string): {
  version: string;
  rootless: boolean;
  /** The engine's API socket is listening; undefined when the engine has none to ask. */
  socket: boolean | undefined;
} {
  const [version = "", rootless = "", socket = ""] = out.trim().split("|");
  return {
    version: version.trim(),
    rootless: rootless.trim() === "true",
    socket: socket.trim() === "" ? undefined : socket.trim() === "true",
  };
}

/**
 * `podman compose` runs an external provider, `docker-compose` first and `podman-compose` otherwise.
 * `docker-compose` talks to Podman's API socket, which a machine does not listen on until its
 * `podman.socket` unit is enabled: with that provider and no socket every `compose` verb fails with
 * "failed to connect to the docker API". Undefined when nothing stops it.
 */
function socketProblem(
  engine: ContainerEngineId,
  socket: boolean | undefined,
  provider: string | undefined,
): string | undefined {
  if (engine !== "podman" || socket !== false || provider !== "docker-compose")
    return undefined;
  return "`podman compose` runs `docker-compose`, which talks to Podman's API socket, and the socket is not listening: enable it (`systemctl --user enable --now podman.socket`, or `systemctl enable --now podman.socket` for the root engine), (`docker-compose` is the one compose provider this release supports)";
}

/**
 * `podman compose` runs whatever provider it finds. The engine looks containers up by Compose v2's
 * names (`<project>-<service>-1`) and `podman-compose` names them `<project>_<service>_1`, so it is
 * refused rather than run on a guess. Undefined when nothing stops it.
 */
function composeProviderProblem(
  engine: ContainerEngineId,
  provider: string | undefined,
): string | undefined {
  if (engine !== "podman" || provider === "docker-compose") return undefined;
  return `\`podman compose\` runs ${provider ? `\`${provider}\`` : "no `docker-compose`"}, and this release supports \`docker-compose\` (Compose v2) alone: it names containers \`<project>-<service>-1\`, which the engine looks up (\`podman-compose\` names them \`<project>_<service>_1\`): install \`docker-compose\``;
}

/** The program a person installs, and the oldest release (as `major.minor`) this one was run with. */
export function engineRequirement(engine: ContainerEngineId | undefined): {
  id: ContainerEngineId;
  label: string;
  binary: string;
  install: string;
  access: string;
  composeMissing: string;
  minVersion: string;
  /** The programs `compose` hands the project to, in order (none for Docker's own plugin). */
  composeProviders: readonly string[];
  /** The other engine: what a machine that lacks this one may have instead. */
  other: ContainerEngineId;
} {
  const e = ENGINES[engine ?? "docker"];
  return {
    id: e.id,
    label: e.label,
    binary: e.binary,
    install: e.installHint,
    access: e.accessHint,
    composeMissing: e.composeHint,
    minVersion: e.minVersion.join("."),
    composeProviders: e.composeProviders,
    other: e.id === "docker" ? "podman" : "docker",
  };
}

/**
 * Why a rootless engine cannot publish the ports the host needs: the kernel keeps ports below 1024 for
 * root unless `net.ipv4.ip_unprivileged_port_start` is lowered. Undefined when nothing stops it.
 */
function rootlessPortProblem(
  engine: ContainerEngineId,
  rootless: boolean | undefined,
  portStart: number | undefined,
  ports: readonly number[],
): string | undefined {
  const low = ports.filter((p) => p < 1024);
  if (rootless !== true || low.length === 0 || portStart === undefined)
    return undefined;
  const first = Math.min(...low);
  if (portStart <= first) return undefined;
  return `a rootless ${ENGINES[engine].label} publishes port ${first} only when the kernel allows it, and \`net.ipv4.ip_unprivileged_port_start\` is ${portStart}: lower it (\`sysctl net.ipv4.ip_unprivileged_port_start=${first}\`), use a port above 1023 (\`transport.local.port\`), or run the engine as root (\`transport.local.runAs: root\`)`;
}

/** The ports the host publishes on the machine: the web port of a host that is this machine. */
export function publishedPorts(spec: {
  transport: {
    provider: string;
    local?: { port?: number | undefined } | undefined;
  };
}): number[] {
  return spec.transport.provider === "local"
    ? [spec.transport.local?.port ?? 80]
    : [];
}

/**
 * What stops this machine's engine from running the host, each with its reason and what to do.
 * Empty means every difference above is answered. `ports` are the ports the host publishes on the
 * machine (the web port).
 */
export function engineProblems(
  facts: EngineFacts,
  wants: { ports: readonly number[] },
): string[] {
  const e = ENGINES[facts.engine];
  const out: string[] = [];
  if (!facts.present.includes(facts.engine)) {
    const other = facts.present.find((p) => p !== facts.engine);
    out.push(
      other
        ? `this machine has \`${other}\` and no \`${e.binary}\`: set \`containerEngine: ${other}\` in the host spec, or install ${e.label}`
        : `no \`${e.binary}\` command on this machine: install ${e.label} (or set \`containerEngine\` to the engine this machine has)`,
    );
    return out;
  }
  if (!facts.answers) {
    out.push(
      `\`${e.binary} info\` fails: start the container engine, and make this user able to use it${
        e.id === "docker"
          ? " (the `docker` group), or set `transport.local.runAs: root`"
          : " (rootless Podman needs the user's own subordinate ids: `/etc/subuid` and `/etc/subgid`)"
      }`,
    );
    return out;
  }
  if (facts.version && !versionAtLeast(facts.version, e.minVersion))
    out.push(
      `${e.label} ${facts.version} is older than ${e.minVersion.join(".")}, the oldest this release was run with: update it`,
    );
  if (facts.compose === false)
    out.push(
      e.id === "docker"
        ? "this machine's Docker has no compose plugin (`docker compose`): install it"
        : "`podman compose` runs no `docker-compose`: install it (the Compose plugin's standalone binary), the one provider this release supports",
    );
  if (facts.compose !== false) {
    const provider = composeProviderProblem(facts.engine, facts.provider);
    if (provider) out.push(provider);
  }
  const socket = socketProblem(facts.engine, facts.socket, facts.provider);
  if (socket) out.push(socket);
  const port = rootlessPortProblem(
    facts.engine,
    facts.rootless,
    facts.portStart,
    wants.ports,
  );
  if (port) out.push(port);
  return out;
}

/** Why `sysbox-runc` cannot answer a pod's inner Docker under this engine; undefined when it can be there. */
export function sysboxRefusal(
  engine: ContainerEngineId | undefined,
): string | undefined {
  const e = ENGINES[engine ?? "docker"];
  return e.sysbox
    ? undefined
    : `sysbox is not available under ${e.label}: a repository's inner Docker needs a host whose containerEngine is docker`;
}

/**
 * Reads the engine's facts through `run` (the transport the converge uses, which binds the engine's
 * vocabulary itself; so `runAs: root` and a fake in a test are honoured) and refuses with every reason when this machine cannot run the host.
 * Nothing is changed on the machine.
 */
export async function assertEngineFits(
  spec: {
    id: string;
    containerEngine?: ContainerEngineId | undefined;
    transport: {
      provider: string;
      local?: { port?: number | undefined } | undefined;
    };
  },
  run: (script: string) => Promise<string>,
): Promise<void> {
  const engine = spec.containerEngine ?? "docker";
  const facts = parseEngineFacts(await run(engineProbe(engine)));
  const problems = engineProblems(facts, { ports: publishedPorts(spec) });
  if (problems.length > 0)
    throw new Error(
      `host ${spec.id}: this machine's ${ENGINES[engine].label} cannot run the host: ${problems.join("; ")}`,
    );
}
