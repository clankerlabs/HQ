import type { HostSpec } from "../schema/host.js";
import { machineProvider } from "./machine/index.js";
import { dnsProvider } from "./dns/index.js";
import { ingressProvider } from "./ingress/index.js";
import { declaresComposeRuntime } from "../runtime/compose/names.js";

/**
 * The infrastructure provider packages a host's program actually uses (keys of
 * `providerPins`): the union of what each seam asks, plus the shared backends
 * (`resources.r2` is a Cloudflare bucket, `resources.upstash` an Upstash
 * database). A spec on vendor-free seams initialises none of them.
 */
export function hostProviderKeys(spec: HostSpec): string[] {
  const keys = new Set<string>([
    ...machineProvider(spec).providerKeys(spec),
    ...ingressProvider(spec).providerKeys(spec),
    ...dnsProvider(spec).providerKeys(spec),
  ]);
  if (spec.resources.r2.length) keys.add("cloudflare");
  if (spec.resources.upstash.length) keys.add("@upstash/pulumi");
  // The compose runtime's Docker and Command providers, where the stack declares the host's containers.
  if (declaresComposeRuntime(spec))
    for (const k of ["command", "docker"]) keys.add(k);
  return [...keys].sort();
}
