import { HETZNER_IGNORED_INPUTS } from "./compute/hetzner.js";
import { AWS_IGNORED_INPUTS } from "./compute/aws.js";
import { TUNNEL_IGNORED_INPUTS } from "./ingress/cloudflare-tunnel.js";

/**
 * Inputs the cloud never returns on a read, so a resource read back from the
 * state differs from the program on them forever. Each provider module
 * declares its own (resource type → input names); they are ignored for good,
 * never a replacement or an update, which also means an edit to a host's first
 * boot script no longer replaces it (the converge applies configuration over
 * ssh; a new host is `host down` then `host up`). Fresh creates still use the
 * program's values. A new provider adds its table to this list.
 */
const TABLES: readonly Readonly<Record<string, string[]>>[] = [
  HETZNER_IGNORED_INPUTS,
  AWS_IGNORED_INPUTS,
  TUNNEL_IGNORED_INPUTS,
];

export function ignoredInputs(type: string): string[] {
  return TABLES.flatMap((t) => t[type] ?? []);
}
