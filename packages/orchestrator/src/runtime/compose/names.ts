import type { HostSpec } from "../../schema/host.js";

/**
 * The names the compose runtime gives what it declares in the host's stack (`host.ts`), apart from the
 * resources themselves so the ownership check (`assertStackOwned`, host/engine.ts) can read them
 * without loading a provider. The logical names are the Docker names: a preview of `host down` names what it removes.
 */
export const HOST_NETWORK = "traefik-public";

/**
 * The front of every package-manager cache volume's name (container/cache.ts). A cache volume is the
 * HOST's, shared by every pod that holds the repository at one lockfile, so a pod's stage declares it
 * and never removes it: its removal forgets it and leaves the volume on the machine (`container cache
 * prune` is what removes one).
 */
export const CACHE_VOLUME_PREFIX = "hq-cache-";

/**
 * Does the compose runtime declare this host's containers, networks and files as resources of a stage? Their
 * provider needs the Docker daemon where the program runs, which today is a host that IS this machine
 * (the one spec read for it; `host-spec.ts` is the rest). The Docker provider speaks to Docker's socket, so a
 * host whose `containerEngine` is Podman keeps the converge's scripts (they speak the engine's own CLI).
 */
export function declaresComposeRuntime(spec: HostSpec): boolean {
  return (
    spec.runtime === "compose" &&
    spec.transport.provider === "local" &&
    spec.containerEngine !== "podman"
  );
}

/** The gateway's compose project, on a host whose converge still starts one. */
export function gatewayProjectOf(spec: HostSpec): string | undefined {
  return spec.gateway && !spec.gateway.remote ? "gateway" : undefined;
}

/** Every logical name the host's stack may hold for the compose runtime. */
export function composeHostNames(spec: HostSpec): string[] {
  if (!declaresComposeRuntime(spec)) return [];
  return [
    "traefik.yml",
    HOST_NETWORK,
    "traefik-image",
    "traefik",
    "traefik-pids",
    "traefik-joins",
    ...(gatewayProjectOf(spec) ? ["gateway-service"] : []),
  ];
}
