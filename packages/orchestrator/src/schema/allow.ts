import { z } from "zod";
import type { ResolvedManifest } from "./resolved.js";
import { EnvName, SecretRef, Slug } from "./refs.js";
import { EgressDomain, registryHost } from "./safe.js";
import { FLEET_FILE } from "../fleet/fleet-file.js";

/**
 * `repos[].allow` — what the HOST OWNER grants one fleet entry.
 *
 * A fleet member's dev-container file is written by whoever can push to the
 * tracked branch of that repository, not by the person who owns the host and
 * its stored secrets. Everything in that file that reaches past the container
 * is therefore a REQUEST, and this block (in the fleet file, the host owner's)
 * says which requests are granted. The default is nothing:
 *
 *   - `computed`: the entry's `env.computed` scripts may run on the runner
 *     (they are the repository's code, run with the runner's authority);
 *   - `secrets`: the stored secrets its `env.secrets` / `env.optionalSecrets`
 *     may read, by name;
 *   - `pullToken`: the ONE stored secret its image pull may use, and the
 *     registry it may be sent to (never named in the member's own file);
 *   - `egressSecrets`: the secrets the egress proxy may attach for it, each
 *     with the hosts it may be attached to;
 *   - `resources`: the host's shared buckets and databases it may be handed.
 *   - `cache`: its pods may share package-manager cache volumes on the host.
 *     The volume is writable from every pod that holds the repository and
 *     installed from unchecked, so whoever holds one can run code in the
 *     others (never an isolated member's: `ISOLATED_CACHE_REFUSAL`).
 *
 * A request outside the grant is refused by `validate` and again by every verb
 * that acts on the entry. A single container's own manifest (the operator's
 * own repository, run without a fleet) is trusted and is not judged here.
 */

/** Runner environment variables a computed script may never be handed, however the fleet asks. */
export const CREDENTIAL_NAME =
  /(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)|^(?:ORCHESTRATOR_|FACTORY_|GITHUB_|ACTIONS_|RUNNER_|ACTIONS$|CI$|NODE_OPTIONS$|LD_|BASH_ENV$|ENV$|SHELLOPTS$|PATH$|HOME$)/;

const PullTokenGrant = z
  .object({
    tokenFrom: SecretRef.describe(
      "The stored secret the entry's image pull logs in with, as `secret:NAME`.",
    ),
    registry: z
      .string()
      .max(253)
      .regex(
        /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/,
        "a registry host such as `ghcr.io`",
      )
      .describe(
        "The registry the token may be sent to. The entry's image must live there, or the pull is refused: a token is never sent to a host the member chose.",
      ),
  })
  .strict();

export const FleetAllowSchema = z
  .object({
    computed: z
      .boolean()
      .optional()
      .describe(
        "May this entry's `env.computed` scripts run on the runner? They are the repository's code and run with the runner's authority, so only grant it for a repository whose every committer you would give the runner to. Default: no.",
      ),
    computedEnv: z
      .array(EnvName)
      .refine((names) => names.every((n) => !CREDENTIAL_NAME.test(n)), {
        message:
          "a computed script is never handed a credential or a runner variable the engine owns (`*TOKEN*`, `*SECRET*`, `*KEY*`, `ORCHESTRATOR_*`, `FACTORY_*`, `GITHUB_*`, `PATH`, …)",
      })
      .optional()
      .describe(
        "Runner environment variables (beyond a minimal `PATH`) the computed scripts may read, by name; never a credential. Default: none.",
      ),
    secrets: z
      .array(EnvName)
      .optional()
      .describe(
        "Stored secrets the entry's `env.secrets` and `env.optionalSecrets` may name. Default: none.",
      ),
    pullToken: PullTokenGrant.optional().describe(
      "The stored secret the entry's image pull may use and the registry it is sent to. Default: none (the host spec's own `image.pull`, for the registry of the engine's own images only).",
    ),
    egressSecrets: z
      .record(EnvName, z.array(EgressDomain).min(1))
      .optional()
      .describe(
        "Secrets the egress proxy may attach for this entry, each with the hosts it may be attached to (`*.example.com` covers every subdomain). Default: none.",
      ),
    resources: z
      .array(Slug)
      .optional()
      .describe(
        "Names of the host's shared `resources.r2` / `resources.upstash` the entry may be handed. Default: none.",
      ),
    cache: z
      .boolean()
      .optional()
      .describe(
        "May this entry's pods keep the package-manager caches its file names (`cache`) on volumes of the host? Every pod that holds the repository at the same lockfile shares one, writable, and the package managers install from it without checking it again: whoever holds a pod of the repository can put code there that then runs in another person's pod, with that person's credentials. Grant it only when everyone the entry admits is trusted with that. An isolated member (`pod.isolated`) never keeps one. Default: no.",
      ),
  })
  .strict();
export type FleetAllow = z.output<typeof FleetAllowSchema>;

/** Does the granted host pattern `allowed` cover the requested `host`? Exact, or a `*.` glob over subdomains. */
export function hostCovered(allowed: string, host: string): boolean {
  if (allowed === host) return true;
  if (!allowed.startsWith("*.")) return false;
  const suffix = allowed.slice(1); // `.example.com`
  const bare = host.startsWith("*.") ? host.slice(1) : host;
  return bare.endsWith(suffix);
}

/** The line to add to the fleet file, named after the entry. */
function fix(slug: string, yamlLines: string): string {
  return `add to the entry for ${slug} in the fleet file (${FLEET_FILE}): ${yamlLines}`;
}

/**
 * Every request the member's manifest makes that its fleet entry does not
 * grant. `declared` is true while the manifest is exactly what the member's
 * file said (the read), false once the engine has filled in the entry's own
 * grant (`image.pull` from `allow.pullToken`), which is what the verbs see.
 * Each message names the fleet-file line that would grant it.
 */
export function allowViolations(
  manifest: ResolvedManifest,
  allow: FleetAllow | undefined,
  slug: string,
  opts: { declared: boolean },
): string[] {
  const out: string[] = [];
  const grant = allow ?? {};
  // A seam in a test hands over a partial manifest; a real one is always whole.
  const env = manifest.env ?? {
    computed: [],
    secrets: [],
    optionalSecrets: [],
  };
  const resourcesOf = manifest.resources ?? { r2: [], upstash: [] };

  if (env.computed.length > 0 && grant.computed !== true)
    out.push(
      `${slug}: \`env.computed\` (${env.computed.map((c) => c.script).join(", ")}) runs the repository's script on the runner, which only the host owner may allow — ${fix(slug, "`allow: { computed: true }`")}`,
    );

  const secrets = new Set(grant.secrets ?? []);
  const asked = [...env.secrets, ...env.optionalSecrets].filter(
    (n, i, all) => all.indexOf(n) === i,
  );
  const missing = asked.filter((n) => !secrets.has(n));
  if (missing.length)
    out.push(
      `${slug}: \`env.secrets\` / \`env.optionalSecrets\` name ${missing.map((n) => `\`${n}\``).join(", ")}, which the fleet entry does not grant — ${fix(slug, `\`allow: { secrets: [${missing.join(", ")}] }\``)}`,
    );

  const image = manifest.image?.ref ?? manifest.image?.base ?? "";
  const pull = manifest.image?.pull?.tokenFrom;
  if (pull !== undefined) {
    if (opts.declared)
      out.push(
        `${slug}: \`image.pull\` is named by the fleet entry, never by the repository's own file (a member could point its image at a registry of its own and have the token sent there) — remove it from the file and ${fix(slug, `\`allow: { pullToken: { tokenFrom: ${pull}, registry: ${registryHost(image)} } }\``)}`,
      );
    else if (grant.pullToken?.tokenFrom !== pull)
      out.push(
        `${slug}: the image pull token \`${pull}\` is not the one the fleet entry grants`,
      );
  }
  if (grant.pullToken && registryHost(image) !== grant.pullToken.registry)
    out.push(
      `${slug}: its image \`${image}\` is on \`${registryHost(image)}\`, but the fleet entry grants its pull token \`${grant.pullToken.tokenFrom}\` only for \`${grant.pullToken.registry}\` — the token is never sent to a registry the repository chose; change the image, or ${fix(slug, `\`allow: { pullToken: { registry: ${registryHost(image)} } }\` if that registry is the one the token belongs to`)}`,
    );

  for (const s of manifest.egress?.proxy?.secrets ?? []) {
    const hosts = grant.egressSecrets?.[s.name];
    if (!hosts) {
      out.push(
        `${slug}: \`egress.proxy.secrets\` swaps \`${s.name}\` for hosts the fleet entry has not granted — ${fix(slug, `\`allow: { egressSecrets: { ${s.name}: [${s.hosts.join(", ")}] } }\``)}`,
      );
      continue;
    }
    const outside = s.hosts.filter(
      (h) => !hosts.some((a) => hostCovered(a, h)),
    );
    if (outside.length)
      out.push(
        `${slug}: \`egress.proxy.secrets\` would attach \`${s.name}\` on ${outside.map((h) => `\`${h}\``).join(", ")}, outside the hosts the fleet entry grants (${hosts.join(", ")}) — ${fix(slug, `\`allow: { egressSecrets: { ${s.name}: [${[...hosts, ...outside].join(", ")}] } }\``)}`,
      );
  }

  const resources = new Set(grant.resources ?? []);
  const wanted = [
    ...resourcesOf.r2.map((r) => r.name),
    ...resourcesOf.upstash.map((r) => r.name),
  ].filter((n) => !resources.has(n));
  if (wanted.length)
    out.push(
      `${slug}: \`resources\` names ${wanted.map((n) => `\`${n}\``).join(", ")}, host resources the fleet entry does not grant — ${fix(slug, `\`allow: { resources: [${wanted.join(", ")}] }\``)}`,
    );

  const caches = manifest.cache ?? [];
  if (caches.length && grant.cache !== true)
    out.push(
      `${slug}: \`cache\` (${caches.map((c) => c.manager).join(", ")}) keeps a cache on a volume of the host that every pod holding the repository shares and installs from, so one pod's writes run in the others, which only the host owner may allow — ${fix(slug, "`allow: { cache: true }`")}`,
    );

  return out;
}

/** The refusal a verb throws when a member asks for more than its entry grants. */
export function allowRefusal(slug: string, problems: readonly string[]): Error {
  return new Error(
    `fleet entry ${slug} asks for more than the fleet file grants it:\n${problems.map((p) => `  - ${p}`).join("\n")}\n(the fleet file is the host owner's; docs/fleet.md, "allow")`,
  );
}

/**
 * A fleet member's parsed dev-container file judged against its entry's grant
 * (the ONE place the read and the test helpers do it): a request outside the
 * grant turns a resolved read into an invalid one whose errors name the fleet
 * line to add; an inside one comes back with the entry's own pull token filled
 * in. Anything not resolved passes through.
 */
export function applyAllow<
  R extends
    | { status: "resolved"; manifest: ResolvedManifest; warnings: string[] }
    | { status: "invalid"; errors: string[]; warnings: string[] },
>(result: R, allow: FleetAllow | undefined, slug: string): R {
  if (result.status !== "resolved") return result;
  const manifest = (result as { manifest: ResolvedManifest }).manifest;
  const problems = allowViolations(manifest, allow, slug, { declared: true });
  if (problems.length)
    return {
      status: "invalid",
      errors: [
        `${slug}: the repository's dev-container file asks for more than the fleet file grants it (docs/fleet.md, "allow"):\n${problems.map((p) => `  - ${p}`).join("\n")}`,
      ],
      warnings: result.warnings,
    } as unknown as R;
  if (!allow?.pullToken) return result;
  return {
    ...result,
    manifest: {
      ...manifest,
      image: {
        ...manifest.image,
        pull: { tokenFrom: allow.pullToken.tokenFrom },
      },
    },
  } as R;
}
