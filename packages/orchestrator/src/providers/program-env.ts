import type { HostSpec } from "../schema/host.js";
import { secretName } from "../schema/refs.js";
import { computeProvider } from "./compute/index.js";
import { ingressProvider } from "./ingress/index.js";
import { dnsProvider } from "./dns/index.js";
import { resourcesProgramEnv } from "./resources/index.js";
import { RESOURCE_CLOUDFLARE_TOKEN } from "./dns/resource-token.js";

/**
 * THE PROGRAM'S ENVIRONMENT: what the host program's cloud providers
 * authenticate with, collected from every seam. Each seam states its own
 * variables (`credentialEnv` / `programEnv`); nothing here names a vendor's.
 *
 * ONE VALUE PER VARIABLE. A provider package reads one credential from the
 * environment, so two seams that name the same variable must resolve to the
 * same value (one token with both permissions). Two different values are
 * refused, naming both seams, rather than one silently winning.
 */
export function programEnv(
  spec: HostSpec,
  secrets: Record<string, string>,
): Record<string, string> {
  const get = (ref: string) => secrets[secretName(ref)];
  const parts: [string, Record<string, string | undefined>][] = [
    ["compute", computeProvider(spec).credentialEnv(spec, get)],
    ["ingress", ingressProvider(spec).programEnv(spec, get)],
    ["dns", dnsProvider(spec).programEnv(spec, get)],
    ["resources", resourcesProgramEnv(spec, get)],
  ];
  const env: Record<string, string> = {};
  const owner: Record<string, string> = {};
  for (const [seam, vars] of parts)
    for (const [name, value] of Object.entries(vars)) {
      if (value === undefined || value === "") continue;
      if (env[name] !== undefined && env[name] !== value)
        throw new Error(
          `host ${spec.id}: ${owner[name]} and ${seam} resolve ${name} to different values, but the program holds one credential per provider — use one credential that covers both`,
        );
      env[name] = value;
      owner[name] = seam;
    }
  return env;
}

/**
 * Variables the program can take through a provider of its own instead of the
 * environment: the secret key the entry reads it from. Anything else the
 * state's home and the resources disagree on is refused.
 */
const VIA_EXPLICIT_PROVIDER: Readonly<Record<string, string>> = {
  CLOUDFLARE_API_TOKEN: RESOURCE_CLOUDFLARE_TOKEN,
};

/**
 * The state's HOME and the program's resources share one child environment.
 * Where both need a variable with the SAME value nothing more is needed; where
 * they differ the home keeps the variable (the binary reads its state with it)
 * and the resource value travels in the program's secrets for an explicit
 * provider. A variable with no explicit-provider route is refused: the home's
 * value would otherwise silently win and the resources would be created with
 * the wrong credential or in the wrong region.
 */
export function splitProgramEnv(
  hostId: string,
  resources: Record<string, string>,
  home: NodeJS.ProcessEnv,
): { envVars: NodeJS.ProcessEnv; secrets: Record<string, string> } {
  const envVars: NodeJS.ProcessEnv = { ...home };
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(resources)) {
    const theirs = home[name];
    if (theirs === undefined || theirs === value) {
      envVars[name] = value;
      continue;
    }
    const key = VIA_EXPLICIT_PROVIDER[name];
    if (!key)
      throw new Error(
        `host ${hostId}: the state's home and the host's resources need different values for ${name}, and one environment carries both — make them agree (for a region: keep the state and the host in one)`,
      );
    secrets[key] = value;
  }
  return { envVars, secrets };
}
