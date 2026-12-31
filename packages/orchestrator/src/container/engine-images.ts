import { resolveSignedImages } from "../host/signed-images.ts";
import { hostNetImage } from "../replica/replica.ts";
import type { HostSpec } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { registryHost } from "../schema/safe.ts";
import type { SshRunner, SshTarget } from "../transport/ssh.ts";
import { pullTokenRef } from "./secrets.ts";

/** `net`'s image as the pod runs it: `<ref>@<digest>` once the host has checked its signature. */
export async function signedNetImage(
  spec: HostSpec,
  secrets: Record<string, string>,
  user: string,
  run: { ssh: SshRunner; target: SshTarget; log: (line: string) => void },
): Promise<string> {
  const ref = hostNetImage(spec);
  const tokenFrom = spec.image?.pull?.tokenFrom;
  const login = tokenFrom
    ? { host: registryHost(ref), user, token: secrets[secretName(tokenFrom)]! }
    : undefined;
  const pinned = await resolveSignedImages(spec, [ref], run, login);
  return pinned.get(ref)!;
}

/**
 * The engine's own image a member or a single container runs: its `image.base` when it runs that
 * directly (no `image.ref`). A repo's own `image.ref` is built by that repo's own pipeline, which the
 * host's signer (`image.signedBy`, the HQ's image pipeline) does not sign, so it is not checked here.
 */
export function engineImageOf(manifest: ResolvedManifest): string | undefined {
  return manifest.image.ref === undefined ? manifest.image.base : undefined;
}

/**
 * Each of `manifests`' engine images (`engineImageOf`), pulled and its signature checked on the host,
 * as `<ref>@<digest>` (an image built on the machine as it is). A refusal rejects before anything of
 * the caller's is written. One check per registry login: an image whose pull token differs is
 * checked with its own.
 */
export async function signedEngineImages(
  spec: HostSpec,
  secrets: Record<string, string>,
  user: string,
  manifests: readonly ResolvedManifest[],
  opts: { member: boolean },
  run: { ssh: SshRunner; target: SshTarget; log: (line: string) => void },
  known: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, string>> {
  const groups = new Map<string, { tokenFrom?: string; refs: Set<string> }>();
  for (const manifest of manifests) {
    const ref = engineImageOf(manifest);
    if (ref === undefined || known.has(ref)) continue;
    const tokenFrom = pullTokenRef(manifest, spec, ref, opts);
    const key = `${registryHost(ref)}\n${tokenFrom ?? ""}`;
    const group = groups.get(key) ?? {
      ...(tokenFrom !== undefined ? { tokenFrom } : {}),
      refs: new Set<string>(),
    };
    group.refs.add(ref);
    groups.set(key, group);
  }
  const out = new Map(known);
  for (const group of groups.values()) {
    const refs = [...group.refs];
    const login = group.tokenFrom
      ? {
          host: registryHost(refs[0]!),
          user,
          token: secrets[secretName(group.tokenFrom)]!,
        }
      : undefined;
    for (const [ref, pinned] of await resolveSignedImages(
      spec,
      refs,
      run,
      login,
    ))
      out.set(ref, pinned);
  }
  return out;
}
