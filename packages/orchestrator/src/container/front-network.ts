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
import { servesOnTailnet } from "../schema/tailnet.js";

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
 * Is the host's gateway reached through Traefik by its container name, from a container and from the
 * engine alike? Two hosts are: one whose gateway is under the `localhost` zone (the loopback of the
 * machine), and one whose gateway is a device of the tailnet (`ingress.provider: tailnet`), whose name
 * a container cannot reach and the engine need not.
 */
export function gatewayThroughTraefik(spec: {
  ingress?: { provider: string } | undefined;
  gateway?: { host: string } | undefined;
}): boolean {
  const host = spec.gateway?.host;
  if (!host) return false;
  return (
    isLoopbackName(host) ||
    (spec.ingress !== undefined && servesOnTailnet({ ingress: spec.ingress }))
  );
}

/**
 * The origin a container reaches its host's gateway at. A gateway under the `localhost` zone is the
 * loopback of the machine, and a container's loopback is its own (curl and git send `*.localhost`
 * to 127.0.0.1 without asking DNS), so there it is Traefik by its container name, which resolves on
 * every front network Traefik joins, and Traefik routes that name to the gateway
 * (`renderGatewayRoute`). A gateway on the tailnet is the same: the pods are on this machine and the
 * device's name is not theirs to reach. Every other gateway: its own public origin, as a browser opens it.
 */
export function podGatewayOrigin(spec: {
  transport: { local?: { port?: number | undefined } | undefined };
  ingress?: { provider: string } | undefined;
  gateway?: { host: string } | undefined;
}): string {
  const host = spec.gateway?.host;
  if (!host) throw new Error("the host spec has no `gateway:` block");
  return gatewayThroughTraefik(spec)
    ? `http://${TRAEFIK_CONTAINER}`
    : webOrigin(spec, host);
}

/**
 * The origin the ENGINE asks the gateway at: as a browser on the machine would for a `localhost` name, and
 * for a gateway on the tailnet through the port Traefik is published on, under the name the pods use
 * (`engineFetch` sends it to 127.0.0.1). The runner may not be on the tailnet, and nothing it asks needs it.
 */
export function engineGatewayOrigin(spec: {
  transport: { local?: { port?: number | undefined } | undefined };
  ingress?: { provider: string } | undefined;
  gateway?: { host: string } | undefined;
}): string {
  const host = spec.gateway?.host;
  if (!host) throw new Error("the host spec has no `gateway:` block");
  if (isLoopbackName(host) || !gatewayThroughTraefik(spec))
    return webOrigin(spec, host);
  const port = spec.transport.local?.port ?? 80;
  return port === 80
    ? `http://${TRAEFIK_CONTAINER}`
    : `http://${TRAEFIK_CONTAINER}:${port}`;
}

/**
 * The TCP ports a pod behind the egress proxy may open to its host's Traefik over the pod's own
 * front network, without the proxy (`FACTORY_EGRESS_FRONT_PORTS`, `entrypoint.sh`
 * `apply_egress_lockdown`): only where the gateway is Traefik BY NAME (`podGatewayOrigin`, a host
 * that is this machine). The proxy is not on that network and refuses private addresses, so the
 * broker and the coordination calls of such a pod could never pass through it; the front network
 * holds the pod and that Traefik and nothing else. Any other gateway is a public name the proxy
 * allow-lists (`podEgress` `gatewayHost`), and nothing is opened.
 */
export function podGatewayFrontPorts(spec: {
  transport: { local?: { port?: number | undefined } | undefined };
  gateway?: { host: string } | undefined;
}): number[] {
  if (!spec.gateway || !isLoopbackName(spec.gateway.host)) return [];
  return [Number(new URL(podGatewayOrigin(spec)).port || 80)];
}
