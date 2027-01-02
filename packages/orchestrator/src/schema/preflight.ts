import { accessProvider } from "../providers/access/index.ts";
import { dnsProvider } from "../providers/dns/index.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import type { ResolvedManifest } from "./resolved.ts";
import type { HostSpec } from "./host.ts";
import { sshSettings } from "./host.ts";
import { gatewayFieldValue, gatewayRefEntriesFor } from "./gateway-config.ts";
import { secretName } from "./refs.ts";
import { machineProvider } from "../providers/machine/index.ts";

/**
 * Which secret NAMES a provision will read from the host's secrets provider,
 * and WHY. A stack can be RUNNABLE by whoever built it and not REBUILDABLE by
 * anyone else: a missing key surfaces as a provider error on the Nth round
 * trip with no mention of the key. The list is derived from the two specs, so
 * `factory doctor` (and the workflow's preflight) can name every unset secret
 * at once.
 *
 * Deliberately absent: a bucket-name suffix rule (the engine has no delete hook
 * to guard: buckets are `{ protect: true }` and only `orchestrator resources
 * destroy` empties one), any product-specific subdomain invariant (an adopter's
 * own test), and a forbidden-secrets list (the engine has no cloud database
 * seam to forbid).
 */
export interface RequiredSecret {
  name: string;
  why: string;
  /** Which spec asked for it. */
  from: "host" | "manifest";
  /**
   * Resolved when the provider holds it, skipped when it does not — never a
   * MissingSecretsError. The optional name is gateway's OAuth client id
   * (unset, device-flow sign-in is off and the CLI cannot sign in): its absence is a working deployment with one feature off,
   * not a blocked `host up`. Everything else is required.
   */
  optional?: true;
}

export function requiredSecrets(
  host: HostSpec,
  manifest?: ResolvedManifest,
): RequiredSecret[] {
  const out: RequiredSecret[] = [];
  const add = (
    ref: string | undefined,
    why: string,
    from: RequiredSecret["from"],
    optional?: true,
  ) => {
    if (!ref) return;
    const name = secretName(ref);
    if (out.some((s) => s.name === name)) return;
    out.push(optional ? { name, why, from, optional } : { name, why, from });
  };

  for (const s of machineProvider(host).preflightSecrets(host))
    add(s.ref, s.why, "host");
  // A host that is this machine is reached with no ssh, so it has no key pair (transport/local.ts).
  if (host.transport.provider !== "local") {
    add(
      sshSettings(host).privateKey,
      "root SSH to the host for converge; never a stack output",
      "host",
    );
    add(
      sshSettings(host).publicKey,
      "the hcloud SshKey / authorized_keys entry for the root key",
      "host",
    );
  }
  for (const { ref, why } of ingressProvider(host).preflightSecrets(host))
    add(ref, why, "host");
  for (const { ref, why } of dnsProvider(host).preflightSecrets(host))
    add(ref, why, "host");
  for (const { ref, why } of accessProvider(host).preflightSecrets(host))
    add(ref, why, "host");
  for (const [folder, { env }] of Object.entries(host.terraform))
    for (const [name, ref] of Object.entries(env))
      add(
        ref,
        `read by Terraform (\`terraform.${folder}\`) as ${name}`,
        "host",
      );
  add(
    host.image?.pull?.tokenFrom,
    "pulls the factory-base image when the images your host pulls are private",
    "host",
  );
  add(
    host.gateway?.checkCache?.tokenFrom,
    "the key the clients of the check cache send (`gateway.checkCache`)",
    "host",
  );
  if (host.gateway) {
    // One row of the gateway declaration table per reference: the name, why
    // it is read and whether its absence is a working deployment.
    for (const row of gatewayRefEntriesFor(host.gateway)) {
      const v = gatewayFieldValue(host.gateway, row.field!);
      add(
        typeof v === "string" ? v : undefined,
        row.why,
        "host",
        row.required ? undefined : true,
      );
    }
  }

  if (manifest) {
    add(
      manifest.image.pull?.tokenFrom,
      "pulls the repo's own image (image.ref)",
      "manifest",
    );
    if (manifest.access.github?.org) {
      const from = host.gateway?.appFrom;
      add(
        from?.appId ?? "secret:gatewayAppId",
        "`access.github.org` reads membership as the GitHub App (id)",
        "manifest",
      );
      add(
        from?.privateKey ?? "secret:gatewayAppPrivateKey",
        '`access.github.org` reads membership as the GitHub App (private key); the App needs Organization "Members: read" and an installation on the org',
        "manifest",
      );
    }
    for (const name of manifest.env.secrets)
      add(
        `secret:${name}`,
        "listed in env.secrets; delivered to the container by that exact name",
        "manifest",
      );
    for (const name of manifest.env.optionalSecrets)
      add(
        `secret:${name}`,
        "listed in env.optionalSecrets; delivered by that exact name when the provider holds it, skipped otherwise",
        "manifest",
        true,
      );
  }
  return out;
}
