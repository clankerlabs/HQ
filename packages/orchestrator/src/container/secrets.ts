import { openHostStack } from "../host/stack.ts";
import { POD_NET_IMAGE } from "../pod/build.ts";
import { MissingSecretsError } from "../providers/secrets/types.ts";
import { hostNetImage } from "../replica/replica.ts";
import { type HostSpec, isExistingUpstash } from "../schema/host.ts";
import { requiredSecrets } from "../schema/preflight.ts";
import { secretName } from "../schema/refs.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { registryHost } from "../schema/safe.ts";
import {
  BROKER_ACCESS_ID_SECRET,
  BROKER_ACCESS_SECRET_SECRET,
  type BrokerPerson,
  githubSubject,
} from "./broker.ts";
import type { ContainerDeps } from "./deps.ts";

/**
 * Every secret NAME one container needs beyond the host's own: what the
 * manifest requires (`preflight.ts`), the R2 pair of each bucket it names,
 * and an `existing` database's REST pair — read ONLY here (no host verb
 * needs it — the stack declares nothing for it).
 */
export function containerSecretNames(
  spec: HostSpec,
  manifest: ResolvedManifest,
): Set<string> {
  const extra = new Set<string>();
  for (const s of requiredSecrets(spec, manifest))
    if (!s.optional) extra.add(s.name);
  for (const r of manifest.resources.r2) {
    const b = spec.resources.r2.find((x) => x.name === r.name);
    if (b) {
      extra.add(secretName(b.credentialsFrom.accessKeyId));
      extra.add(secretName(b.credentialsFrom.secretAccessKey));
    }
  }
  for (const r of manifest.resources.upstash) {
    const d = spec.resources.upstash.find((x) => x.name === r.name);
    if (d && isExistingUpstash(d)) {
      if (d.existing.restUrlFrom.startsWith("secret:"))
        extra.add(secretName(d.existing.restUrlFrom));
      extra.add(secretName(d.existing.restTokenFrom));
    }
  }
  return extra;
}

export async function resolveContainerSecrets(
  opened: Awaited<ReturnType<typeof openHostStack>>,
  names: Set<string>,
  /** Resolved when the provider holds them, skipped (never an error) when it does not. */
  optional: readonly string[] = [],
): Promise<Record<string, string>> {
  const missing = [...names].filter((n) => !(n in opened.secrets));
  const wanted = optional.filter(
    (n) => !(n in opened.secrets) && !names.has(n),
  );
  if (!missing.length && !wanted.length) return { ...opened.secrets };
  try {
    return {
      ...opened.secrets,
      ...(await opened.provider.resolve([...missing, ...wanted])),
    };
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    const missingRequired = e.missing.filter((n) => missing.includes(n));
    if (missingRequired.length) throw e;
    const present = wanted.filter((n) => !e.missing.includes(n));
    return {
      ...opened.secrets,
      ...(missing.length || present.length
        ? await opened.provider.resolve([...missing, ...present])
        : {}),
    };
  }
}

/**
 * The optional per-host names a container may additionally read: the
 * Cloudflare Access service token in front of gateway's broker, asked for
 * only where gateway runs.
 */
export function optionalContainerSecretNames(
  spec: HostSpec,
): readonly string[] {
  return spec.gateway
    ? [BROKER_ACCESS_ID_SECRET, BROKER_ACCESS_SECRET_SECRET]
    : [];
}

/**
 * The person a container acts as — GitHub's immutable id for the actor — asked
 * once, and only when a broker needs it. The capability binds it, so a lookup
 * that fails ends the provision.
 */
export function brokerPerson(
  login: string,
  deps: Pick<ContainerDeps, "fetch" | "env">,
): BrokerPerson {
  let p: Promise<string> | undefined;
  return {
    login,
    subject: () =>
      (p ??= githubSubject(login, deps.fetch, deps.env.FACTORY_GITHUB_TOKEN)),
  };
}

/** What the pod's stage is given: each reserved value by its name, and the text of the machine's env file by its path. */
export function podStageSecrets(
  reserved: readonly { name: string; value: string }[],
  machine: { env?: string | undefined; paths: { env: string } } | undefined,
): Record<string, string> {
  return {
    ...Object.fromEntries(reserved.map((e) => [e.name, e.value])),
    ...(machine?.env !== undefined
      ? { [`file:${machine.paths.env}`]: machine.env }
      : {}),
  };
}

/**
 * The stored secret a registry login for `imageRef` may use, or none.
 *
 * A container of a FLEET member names its own image, so the registry the login
 * goes to is the member's choice: a token is sent only to the registry its
 * grant names (`allow.pullToken`, filled into `image.pull` by the read) or,
 * for the host spec's own `image.pull`, to the registry that serves the
 * engine's images. A lone container is its operator's own: whatever the
 * operator wrote, as before.
 */
export function pullTokenRef(
  manifest: ResolvedManifest,
  spec: HostSpec,
  imageRef: string,
  opts: { member: boolean },
): string | undefined {
  const own = manifest.image.pull?.tokenFrom;
  if (own) return own;
  const host = spec.image?.pull?.tokenFrom;
  if (!host) return undefined;
  if (!opts.member) return host;
  const engines = new Set([
    registryHost(POD_NET_IMAGE),
    registryHost(hostNetImage(spec)),
  ]);
  return engines.has(registryHost(imageRef)) ? host : undefined;
}
