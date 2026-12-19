import {
  EXPERIMENTAL_BASIS,
  EXPERIMENTAL_PROVIDERS,
} from "./schema/experimental.js";
import type { Fleet } from "./schema/fleet.js";
import { isIsolatedEntry, isWorkspaceEntry } from "./schema/fleet.js";
import type { HostSpec } from "./schema/host.js";

/**
 * What `orchestrator validate` says when a spec uses a key that has never run on real infrastructure
 * (the keys the schema's descriptions label experimental, `schema/experimental.ts`).
 *
 * A note is not a warning: the spec is fine and nothing is wrong with it. It tells the reader that
 * the key is built and tested under mocks only, so a first run should be on a throwaway host.
 * Notes never change `ok`, and the callers that count warnings do not see them.
 */
const SAYS = `is experimental: ${EXPERIMENTAL_BASIS} (docs/known-limits.md)`;

/** The notes for one host spec. `where` names the host in a fleet of several, empty otherwise. */
export function experimentalHostNotes(host: HostSpec, where = ""): string[] {
  const at = where ? ` of host \`${where}\`` : "";
  const out: string[] = [];
  for (const capability of [
    "machine",
    "transport",
    "ingress",
    "access",
    "secrets",
  ] as const) {
    const provider: string = host[capability].provider;
    if (EXPERIMENTAL_PROVIDERS[capability].has(provider))
      out.push(`\`${capability}.provider: ${provider}\`${at} ${SAYS}`);
  }
  if (host.containerEngine === "podman")
    out.push(`\`containerEngine: podman\`${at} ${SAYS}`);
  const state = host.state.orchestrator;
  if (state?.backend === "s3")
    out.push(
      `\`state.orchestrator.backend: s3\`${state.oidc ? " with `oidc`" : ""}${at} ${SAYS}`,
    );
  if (host.gateway?.remote === true)
    out.push(`\`gateway.remote\`${at} ${SAYS}`);
  if (host.gateway?.identity !== undefined)
    out.push(
      `\`gateway.identity\`, \`gateway.peers\` and \`gateway.boardPeers\` (gateways talking to each other)${at} ${SAYS}`,
    );
  return out;
}

/** The notes for a fleet file's own keys: several hosts, and an isolated member. */
export function experimentalFleetNotes(fleet: Fleet): string[] {
  const out: string[] = [];
  if (fleet.hosts !== undefined || fleet.place !== undefined)
    out.push(`\`hosts\` and \`place\` (several hosts) ${SAYS}`);
  const isolated = fleet.repos.filter(
    (r) => r.enabled && !isWorkspaceEntry(r) && isIsolatedEntry(r),
  );
  if (isolated.length)
    out.push(`\`pod.isolated\` (on ${isolated.length} repo(s)) ${SAYS}`);
  return out;
}
