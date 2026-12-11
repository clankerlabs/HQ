import {
  isExistingUpstash,
  type HostSpec,
  type UpstashCreateResource,
} from "../../schema/host.js";

/**
 * THE SHARED-BACKEND SEAM, runner side: what the program's resource providers
 * authenticate with and which stored secrets a host operation must read for
 * them. The engine asks here; it never names a backend's variables itself.
 * (What each backend DECLARES is beside this file: `r2.ts`, `upstash.ts`.)
 */

/** The databases the program CREATES (an `existing` entry is another owner's: nothing is declared for it). */
function createdDatabases(spec: HostSpec): UpstashCreateResource[] {
  return spec.resources.upstash.filter(
    (d): d is UpstashCreateResource => !isExistingUpstash(d),
  );
}

/**
 * The stored secrets the resource providers need at plan time: the database
 * management credential. A bucket is created with the DNS provider's token, and
 * an `existing` database's REST pair is read only by a container provision.
 */
export function resourceSecretRefs(spec: HostSpec): string[] {
  return createdDatabases(spec).flatMap((db) => [
    db.credentialsFrom.email,
    db.credentialsFrom.apiKey,
  ]);
}

/** What the program's resource providers authenticate with, as environment for the infrastructure binary. */
export function resourcesProgramEnv(
  spec: HostSpec,
  get: (ref: string) => string | undefined,
): Record<string, string | undefined> {
  // Only when the program CREATES a database; a spec of only `existing`
  // entries leaves the provider unconfigured, which is correct: it is never
  // called.
  const [db] = createdDatabases(spec);
  if (!db) return {};
  return {
    UPSTASH_EMAIL: get(db.credentialsFrom.email),
    UPSTASH_API_KEY: get(db.credentialsFrom.apiKey),
  };
}
