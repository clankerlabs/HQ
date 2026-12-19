import type { HostSpec } from "../schema/host.js";
import { machineProvider } from "../providers/machine/index.js";
import type { Step } from "./dns-gate.js";
import { GATEWAY_COMPOSE_PROJECT } from "../schema/gateway-config.js";
import { TAILNET_CONTAINER, TAILNET_STATE_VOLUME } from "./layout.js";
import { shellQuote } from "./shell.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import { containerEngineOf } from "../runtime/compose/engine.js";

/** The network every route on the host shares (`host up` creates it; host/converge.ts). */
const TRAEFIK_NETWORK = "traefik-public";

/**
 * What `host down` removes from a host that is this machine. A server is
 * deleted with everything on it; a machine is not ours to delete, so the
 * removal is the services `host up` started: the gateway, the gateway's tailnet
 * device, Traefik and their network. The images (a cache), the host folder (its routes and the clones of
 * torn-down containers' volumes) and Docker itself stay. A container still
 * provisioned on the host is a refusal: `container teardown` first, so a
 * developer's environment is never cut off by a host verb.
 */
export function machineDownSteps(spec: HostSpec): Step[] {
  return [
    ...(spec.gateway
      ? [["delete", "docker:compose", GATEWAY_COMPOSE_PROJECT] as Step]
      : []),
    ...(spec.ingress.provider === "tailnet"
      ? [["delete", "docker:container", TAILNET_CONTAINER] as Step]
      : []),
    ["delete", "docker:compose", "traefik"],
    ["delete", "docker:network", TRAEFIK_NETWORK],
  ];
}

export function renderMachineDown(spec: HostSpec): string {
  const dir = machineProvider(spec).hostDir(spec);
  return `set -eu
DIR=${shellQuote(dir)}
# The label is read per container: \`ps --format\` has no \`.Label\` template on Podman, \`inspect\` has the same one on both engines.
busy=""
for c in $(docker ps -a --filter label=com.docker.compose.project.working_dir --format '{{.Names}}'); do
  wd="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$c")"
  case "$wd" in
    "$DIR/containers/"*) busy="\${busy:+$busy
}$c" ;;
  esac
done
if [ -n "$busy" ]; then
  echo "host down: these containers are still provisioned on this machine; run container teardown for each first:" >&2
  echo "$busy" >&2
  exit 3
fi
${spec.gateway ? `docker compose -p ${GATEWAY_COMPOSE_PROJECT} down --remove-orphans\n` : ""}${spec.ingress.provider === "tailnet" ? `docker rm -f ${TAILNET_CONTAINER} >/dev/null 2>&1 || true\n` : ""}traefik_project="$(docker inspect traefik --format '{{ index .Config.Labels "com.docker.compose.project" }}' 2>/dev/null || true)"
if [ -n "$traefik_project" ]; then
  docker compose -p "$traefik_project" down --remove-orphans
else
  docker rm -f traefik >/dev/null 2>&1 || true
fi
if docker network inspect ${TRAEFIK_NETWORK} >/dev/null 2>&1; then
  docker network rm ${TRAEFIK_NETWORK} >/dev/null \
    || { echo "host down: network ${TRAEFIK_NETWORK} is still in use by:" >&2; docker network inspect ${TRAEFIK_NETWORK} --format '{{range .Containers}}{{.Name}} {{end}}' >&2 || true; exit 4; }
fi
echo "host down: the gateway${spec.ingress.provider === "tailnet" ? ", its tailnet device" : ""} and Traefik are stopped; images and $DIR are kept${spec.ingress.provider === "tailnet" ? `, and so is the device's state volume (${TAILNET_STATE_VOLUME}; delete the device in the tailnet's admin console too)` : ""}"
`;
}

export async function machineDown(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
  opts: { dryRun?: boolean } = {},
): Promise<Step[]> {
  const steps = machineDownSteps(spec);
  if (opts.dryRun === true) return steps;
  const target: SshTarget = {
    host: "localhost",
    user: machineProvider(spec).sshUser(spec),
    privateKey: "",
    hostKey: { alias: spec.id },
    transport: "local",
    containerEngine: containerEngineOf(spec).id,
  };
  await deps.ssh.run(target, renderMachineDown(spec), { log: deps.log });
  return steps;
}

/**
 * The gateway's tailnet device on a host whose runtime is declared as stage resources: a container of
 * the converge, not a resource of the stack, so the removal of the stack leaves it. Its state volume stays.
 */
export async function removeTailnetDevice(
  spec: HostSpec,
  deps: { ssh: SshRunner; log: (line: string) => void },
): Promise<void> {
  const target: SshTarget = {
    host: "localhost",
    user: machineProvider(spec).sshUser(spec),
    privateKey: "",
    hostKey: { alias: spec.id },
    transport: "local",
    containerEngine: containerEngineOf(spec).id,
  };
  await deps.ssh.run(
    target,
    `docker rm -f ${TAILNET_CONTAINER} >/dev/null 2>&1 || true\n`,
    { log: deps.log },
  );
  deps.log(
    `host ${spec.id}: the gateway's tailnet device is stopped; its state volume (${TAILNET_STATE_VOLUME}) is kept, so delete the device in the tailnet's admin console too`,
  );
}
