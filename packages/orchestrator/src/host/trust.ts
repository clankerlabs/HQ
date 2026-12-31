import { readHostAccess } from "./host-shell.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import type { HostSpec } from "../schema/host.ts";
import type { HostEngineDeps } from "./deps.ts";
import { hostKeyFingerprint } from "./hostkey.ts";
import { type ResolvedSshTarget, resolveSshTarget } from "./ssh-target.ts";

/**
 * `orchestrator host trust --host <id> [--fingerprint SHA256:…]`: record the host's
 * ssh host key DELIBERATELY, replacing the recorded one. For a host that was
 * rebuilt outside `host up` (a changed key is a refusal until then), or a
 * first record the operator wants to make against a fingerprint read on the
 * host. Reads the checkpoint and the ssh names only, like host diagnostics; a
 * key that does not match `--fingerprint` records nothing; a store that cannot
 * be written fails the verb.
 */
export async function hostTrust(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { fingerprint?: string } = {},
): Promise<{ fingerprint: string; via: ResolvedSshTarget["via"] }> {
  if (opts.fingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(opts.fingerprint))
    throw new Error(
      `--fingerprint takes the OpenSSH form \`SHA256:<43 characters>\` (\`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub\` on the host), not \`${opts.fingerprint}\``,
    );
  if (spec.transport.provider === "local")
    throw new ActionNeededError(
      `host ${spec.id}: this host is the machine the engine runs on, reached with no ssh, so it has no host key to trust`,
    );
  const { secrets, target } = await readHostAccess(spec, deps);
  const resolved = await resolveSshTarget(spec, deps, secrets, target, {
    rekey: true,
    strictRecord: true,
    ...(opts.fingerprint ? { expect: opts.fingerprint } : {}),
  });
  try {
    await deps.ssh.waitReady(resolved.target, {
      attempts: 3,
      delayMs: 2_000,
      log: deps.log,
    });
    const line = resolved.target.hostKey.line;
    if (!line)
      throw new Error(
        `host ${spec.id}: the host answered but no key was recorded`,
      );
    return { fingerprint: hostKeyFingerprint(line), via: resolved.via };
  } finally {
    await resolved.leave();
  }
}
