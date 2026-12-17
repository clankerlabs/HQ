import type { HostSpec } from "../schema/host.js";
import { computeProvider } from "../providers/compute/index.js";
import type { Step } from "./dns-gate.js";
import { GATEWAY_COMPOSE_PROJECT } from "./gateway.js";
import { shellQuote } from "./shell.js";
import type { SshRunner, SshTarget } from "./ssh.js";

/** The network every route on the host shares (`host up` creates it; host/converge.ts). */
const TRAEFIK_NETWORK = "traefik-public";

/**
 * What `host down` removes from a host that is this machine. A server is
 * deleted with everything on it; a machine is not ours to delete, so the
 * removal is the services `host up` started: the gateway, Traefik and their
 * network. The images (a cache), the host folder (its routes and the clones of
 * torn-down containers' volumes) and Docker itself stay. A container still
 * provisioned on the host is a refusal: `container teardown` first, so a
 * developer's environment is never cut off by a host verb.
 */
export function machineDownSteps(spec: HostSpec): Step[] {
  return [
    ...(spec.gateway
      ? [["delete", "docker:compose", GATEWAY_COMPOSE_PROJECT] as Step]
      : []),
    ["delete", "docker:compose", "traefik"],
    ["delete", "docker:network", TRAEFIK_NETWORK],
  ];
}

export function renderMachineDown(spec: HostSpec): string {
  const dir = computeProvider(spec).hostDir(spec);
  return `set -eu
DIR=${shellQuote(dir)}
busy="$(docker ps -a --format '{{.Label "com.docker.compose.project.working_dir"}}	{{.Names}}' | awk -F '\\t' -v d="$DIR/containers/" 'index($1, d) == 1 { print $2 }')"
if [ -n "$busy" ]; then
  echo "host down: these containers are still provisioned on this machine; run container teardown for each first:" >&2
  echo "$busy" >&2
  exit 3
fi
${spec.gateway ? `docker compose -p ${GATEWAY_COMPOSE_PROJECT} down --remove-orphans\n` : ""}traefik_project="$(docker inspect traefik --format '{{ index .Config.Labels "com.docker.compose.project" }}' 2>/dev/null || true)"
if [ -n "$traefik_project" ]; then
  docker compose -p "$traefik_project" down --remove-orphans
else
  docker rm -f traefik >/dev/null 2>&1 || true
fi
docker network rm ${TRAEFIK_NETWORK} >/dev/null 2>&1 || true
echo "host down: the gateway and Traefik are stopped; images and $DIR are kept"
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
    user: computeProvider(spec).sshUser(spec),
    privateKey: "",
    hostKey: { alias: spec.id },
    transport: "local",
  };
  await deps.ssh.run(target, renderMachineDown(spec), { log: deps.log });
  return steps;
}
