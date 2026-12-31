import * as path from "node:path";
import { shellQuote } from "../host/converge.ts";
import { JOIN_NETWORK } from "../runtime/compose/engine.ts";
import { frontNetwork, TRAEFIK_CONTAINER } from "./front-network.ts";
import type { ContainerPaths } from "./layout.ts";
import { dq } from "./script-text.ts";

/**
 * The networks Traefik is on, captured into `traefik_nets` (not piped into
 * `grep -q`: under pipefail an early-exiting grep can SIGPIPE the producer and
 * read "joined" as "not joined").
 */
const TRAEFIK_NETS = `traefik_nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' ${TRAEFIK_CONTAINER} 2>/dev/null || true)"`;

/**
 * Traefik joins the project's own network (front-network.ts): it is that
 * network's one endpoint besides the container, so it is the only thing on the
 * host that reaches the container's ports. Idempotent, and a failure ends the
 * run in every mode: a project whose names would not answer is not provisioned.
 */
export function traefikJoinScript(
  project: string,
  /** More networks of the project Traefik joins: a pod's egress network while an isolated member answers there. */
  extra: readonly string[] = [],
): string {
  const q = shellQuote;
  const nets = [frontNetwork(project), ...extra];
  return `# Traefik is the one other endpoint of the project's own network${extra.length ? "s" : ""}.
${TRAEFIK_NETS}
${nets
  .map(
    (net) => `case " $traefik_nets " in
  *" "${q(net)}" "*) ;;
  *)
    ${JOIN_NETWORK} ${q(net)} ${TRAEFIK_CONTAINER} \
      || { echo ${q(`::error::Traefik could not join ${net}: the names of ${project} would not answer`)} >&2; exit 1; }
    echo ${q(`traefik joined ${net}`)}
    ;;
esac
`,
  )
  .join("")}`;
}

/** Before a project's network is removed: Traefik leaves it (a network with an endpoint left cannot be removed). */
export function traefikLeaveScript(
  project: string,
  extra: readonly string[] = [],
): string {
  const q = shellQuote;
  const nets = [frontNetwork(project), ...extra];
  return `${TRAEFIK_NETS}
${nets
  .map(
    (net) => `case " $traefik_nets " in
  *" "${q(net)}" "*) docker network disconnect -f ${q(net)} ${TRAEFIK_CONTAINER} ;;
esac
`,
  )
  .join("")}`;
}

/** One shell word: left bare when it is plainly safe, single-quoted otherwise (a second fence behind the schema). */
export function word(value: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(value) ? value : shellQuote(value);
}

/**
 * `hooks.env` names handed on to `factory-sync` as `NAME="$NAME"`. A name is an
 * UPPER_SNAKE variable name or the script is not written at all: a name is
 * expanded INSIDE double quotes, where a quote could not protect it.
 */
export function passthroughWords(names: readonly string[]): string {
  return names
    .map((n) => {
      if (!/^[A-Z][A-Z0-9_]*$/.test(n))
        throw new Error(
          `hooks.env name ${JSON.stringify(n.slice(0, 60))} is not an environment variable name`,
        );
      return `${n}="$${n}"`;
    })
    .join(" ");
}

export function lockPreamble(
  paths: Pick<ContainerPaths, "dir" | "routes" | "lock">,
  verb: string,
): string {
  return `set -euo pipefail
mkdir -p ${shellQuote(paths.dir)} ${shellQuote(path.posix.dirname(paths.routes))}
exec 9>${shellQuote(paths.lock)}
if ! flock -w 600 9; then
  echo "::error::another orchestrator container verb holds the lock for this project (${dq(verb)} waited 600s)" >&2
  exit 1
fi
`;
}

/**
 * Containers that joined `owner`'s network, started again when it has another one now: a container that stopped and
 * came back has a new namespace, and what joined the old one listens where nobody is.
 */
export function rejoinScript(owner: string, joined: readonly string[]): string {
  return `ns() { pid=$(docker inspect -f '{{.State.Pid}}' "$1" 2>/dev/null || echo 0); [ "$pid" -gt 0 ] && docker exec "$1" readlink /proc/self/ns/net 2>/dev/null || true; }
now=$(ns ${shellQuote(owner)})
for c in ${joined.map(shellQuote).join(" ")}; do
  [ -z "$now" ] || [ "$(ns "$c")" = "$now" ] || { echo "$c joins the network of ${dq(owner)} again"; docker restart "$c" >/dev/null || true; }
done
`;
}

/**
 * A purge's last word on the volumes: what still carries the project's label and its name goes too. A teardown before
 * it removed the containers and kept these, so neither the stage nor compose knows of them any more. A cache volume the
 * pod shares can carry the label (compose puts it on what it makes) but never the name: it stays.
 */
export function purgeVolumesScript(project: string): string {
  const q = shellQuote;
  return `for v in $(for l in com.docker.compose.project hq.pod; do docker volume ls -q --filter label="$l"=${q(project)}; done | sort -u); do
  case "$v" in ${q(`${project}_`)}*) docker volume rm "$v" >/dev/null; echo "removed volume $v" ;; esac
done
`;
}
