/**
 * A container's own network (`front`). Every container the engine runs, a
 * pod's `net` or a single container, is on `<project>-front` and nothing else
 * of the host's; its one other endpoint is the host's Traefik. No other pod,
 * no other container and not the gateway is on it, so one developer's
 * processes reach no other developer's ports. `traefik-public` holds Traefik
 * and the gateway only.
 *
 * Shared by the compose (which declares it), provision and teardown (which
 * join Traefik to it and take it off again) and the host converge (which joins
 * a recreated Traefik to every one).
 */

import { isLoopbackName, webOrigin } from "../schema/origin.js";

/** The compose key of the container's own network. */
export const FRONT_NETWORK = "front";
/**
 * The label every front network carries, so a host converge finds them all. It is stored on the Docker network
 * itself and Docker cannot change a network's labels, so the name is fixed: a different label makes Compose
 * want to recreate every existing front network, which it cannot do while Traefik is on it.
 */
export const FRONT_LABEL = "replicator.front";
/** The Docker name of a project's front network. */
export const frontNetwork = (project: string): string => `${project}-front`;
/** The host's Traefik container (`packages/orchestrator/host/docker-compose.traefik*.yml`). */
export const TRAEFIK_CONTAINER = "traefik";

/**
 * The origin a container reaches its host's gateway at. A gateway under the `localhost` zone is the
 * loopback of the machine, and a container's loopback is its own (curl and git send `*.localhost`
 * to 127.0.0.1 without asking DNS), so there it is Traefik by its container name, which resolves on
 * every front network Traefik joins, and Traefik routes that name to the gateway
 * (`renderGatewayRoute`). Every other gateway: its own public origin, as a browser opens it.
 */
export function podGatewayOrigin(spec: {
  compute: { local?: { port?: number | undefined } | undefined };
  gateway?: { host: string } | undefined;
}): string {
  const host = spec.gateway?.host;
  if (!host) throw new Error("the host spec has no `gateway:` block");
  return isLoopbackName(host)
    ? `http://${TRAEFIK_CONTAINER}`
    : webOrigin(spec, host);
}
