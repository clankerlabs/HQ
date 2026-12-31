import { shellQuote } from "../host/converge.ts";
import type { SshTarget } from "../transport/ssh.ts";
import { frontNetwork, TRAEFIK_CONTAINER } from "./front-network.ts";
import { type VerifyDeps, VerifyError } from "./verify-result.ts";

/** Prints `endpoints=<container names>` for a project's front network (`ps --filter network=`: `network inspect` has no `.Containers` on Podman). */
export function frontEndpointsLine(frontNetworkName: string): string {
  return `echo "endpoints=$(docker ps --filter network=${shellQuote(frontNetworkName)} --format '{{.Names}}' 2>/dev/null | tr '\\n' ' ' || true)"`;
}

/** The containers `frontEndpointsLine` printed, sorted. */
export function parseFrontEndpoints(output: string): string[] {
  return (/^endpoints=(.*)$/m.exec(output)?.[1] ?? "")
    .split(/\s+/)
    .filter(Boolean)
    .sort();
}

/** A project's front network holds its container and Traefik, and nothing else. */
export function assertFrontEndpoints(
  network: string,
  container: string,
  endpoints: readonly string[],
): void {
  const want = [container, TRAEFIK_CONTAINER].sort();
  if (endpoints.join() !== want.join())
    throw new VerifyError(
      `${network} holds [${endpoints.join(", ")}], not exactly [${want.join(", ")}]: the project's network is shared or Traefik cannot reach it`,
    );
}

export async function verifyFrontNetwork(c: {
  project: string;
  container: string;
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<void> {
  const network = frontNetwork(c.project);
  const out = await c.deps.ssh.run(
    c.target,
    `set -u\n${frontEndpointsLine(network)}\n`,
    { log: c.deps.log },
  );
  assertFrontEndpoints(network, c.container, parseFrontEndpoints(out));
  c.deps.log(
    `verify: ${network} holds ${c.container} and ${TRAEFIK_CONTAINER} only`,
  );
}
