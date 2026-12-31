import { infraForHost, rootOutputs } from "../infra/index.ts";
import { sharedMasker } from "../providers/secrets/mask.ts";
import { type HostSpec, sshSettings } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { SshTarget } from "../transport/ssh.ts";
import { reconcileHostExposure } from "./converge-run.ts";
import type { HostEngineDeps } from "./deps.ts";
import { openState } from "./state.ts";
import { secretsProvider, sshAccessSecretNames } from "./secrets.ts";
import { resolveSshTarget } from "./ssh-target.ts";
import {
  type ConvergeTarget,
  assertStackOwned,
  outputsWithMachine,
  targetFromOutputs,
} from "./stack.ts";

/** What reaching the host takes, from its stack's checkpoint and the secrets store: no stack program is opened. */
export async function readHostAccess(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<{ secrets: Record<string, string>; target: ConvergeTarget }> {
  const state = await openState(spec, deps);
  const driver = infraForHost(state, {
    ...(deps.infra ? { io: deps.infra } : {}),
  });
  const exported = await driver.exportState();
  assertStackOwned(spec, state.stackName, {
    resources: exported.resources.map(({ urn, type }) => ({ urn, type })),
  });
  const provider = secretsProvider(spec, deps, state);
  const target = targetFromOutputs(
    spec,
    await outputsWithMachine(spec, deps, provider, rootOutputs(exported)),
  );
  // The key AND the tailnet client: reaching the host at all goes through
  // `resolveSshTarget`, which mints the runner's join key with the OAuth
  // client. Resolving the key alone sent `client_id=undefined` to Tailscale
  // (HTTP 401) and the verb fell back to a public 22 that is closed.
  const secrets = await provider.resolve(sshAccessSecretNames(spec));
  if (spec.transport.provider !== "local") {
    const sshKeyName = secretName(sshSettings(spec).privateKey);
    const privateKey = secrets[sshKeyName];
    if (!privateKey)
      throw new Error(`host ${spec.id}: SSH key ${sshKeyName} is empty`);
    sharedMasker.add([privateKey]);
  }
  return { secrets, target };
}

/**
 * Reach a running host to run scripts on it, for a verb that changes no
 * resource (diagnostics, the gateway's data). Unlike openHostStack, this
 * deliberately does not open a stack program or resolve the host's other
 * secrets: it reads the stack's checkpoint and outputs from the state,
 * resolves only what reaching the host needs (the ssh key and the tailnet
 * client), and leaves the tailnet again whatever `fn` does.
 */
export async function withHostShell<T>(
  spec: HostSpec,
  deps: HostEngineDeps,
  verb: string,
  fn: (target: SshTarget) => Promise<T>,
): Promise<T> {
  const { secrets, target } = await readHostAccess(spec, deps);
  const resolved = await resolveSshTarget(spec, deps, secrets, target);
  let result: T;
  try {
    deps.log(
      resolved.via === "local"
        ? "this machine: no ssh"
        : `ssh: ${resolved.target.user}@${resolved.target.host} (${resolved.via})`,
    );
    await deps.ssh.waitReady(resolved.target, {
      attempts: 3,
      delayMs: 2_000,
    });
    result = await fn(resolved.target);
  } finally {
    await resolved.leave();
  }
  // A verb that only reads or copies: it reports an open 22 and changes nothing.
  await reconcileHostExposure(spec, deps, target, {
    verb,
    tailnetReachable: async () => resolved.via === "tailnet",
  });
  return result;
}
