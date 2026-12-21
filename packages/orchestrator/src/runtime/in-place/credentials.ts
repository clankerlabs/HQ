import { memberEgressTokens } from "../../container/egress.js";
import type { ResolvedManifest } from "../../schema/resolved.js";

/**
 * What a repository's dev-container file says about its secrets, sorted by who holds the value in a
 * sandbox. ONE function, read by the setup script's model (`model.ts`) and by `fleet list` (so `hq status
 * --brief` and `hq doctor` judge a sandbox by the same rule the script follows):
 *
 *   - `swapped`: a credential for another host (`egress.proxy.secrets`, the repository's proxy on). A pod holds
 *     the proxy's token and the proxy holds the value; a sandbox holds the same kind of token, and the
 *     platform's own proxy holds the value and swaps it in on the way out. Nothing reads or writes the value here.
 *   - `minted`: a secret only the repository's own services share. The script makes it once.
 *   - `secrets`, `optionalSecrets`: the rest, read by name from the sandbox's own environment.
 */
export interface InPlaceSwap {
  name: string;
  /** What the env file holds: the same function of the name a pod's is (`egressToken`). */
  token: string;
  hosts: string[];
  /** The request headers the value goes in; empty means the proxy scans every header. */
  headers: string[];
}

export interface Credentials {
  secrets: string[];
  optionalSecrets: string[];
  minted: string[];
  swapped: InPlaceSwap[];
}

export function credentialsOf(
  manifest: Pick<ResolvedManifest, "env" | "egress">,
  repoName: string,
): Credentials {
  const tokens = memberEgressTokens(`sandbox-${repoName}`, manifest);
  const swapped: InPlaceSwap[] = (manifest.egress?.proxy?.secrets ?? [])
    .filter((s) => tokens[s.name] !== undefined)
    .map((s) => ({
      name: s.name,
      token: tokens[s.name]!,
      hosts: [...s.hosts],
      headers: [...s.headers],
    }));
  const held = new Set(swapped.map((s) => s.name));
  return {
    secrets: manifest.env.secrets.filter((n) => !held.has(n)),
    optionalSecrets: manifest.env.optionalSecrets.filter((n) => !held.has(n)),
    minted: [...manifest.env.minted],
    swapped,
  };
}
