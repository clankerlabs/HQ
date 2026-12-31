import { ActionNeededError } from "../shared/action-needed.ts";
import { assertStateOutlivesRun } from "../infra/index.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import { machineProvider } from "../providers/machine/index.ts";
import {
  MissingSecretsError,
  type SecretsProvider,
} from "../providers/secrets/types.ts";
import { declaresComposeRuntime } from "../runtime/compose/host-spec.ts";
import { type HostSpec, sshSettings } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import {
  assertGatewayTunnelExists,
  convergeHost,
  gatewayReposFor,
  reconcileHostExposure,
} from "./converge-run.ts";
import { assertWithinBudget } from "./cost.ts";
import type { HostEngineDeps, HostVerbOptions } from "./deps.ts";
import type { Step } from "./dns-gate.ts";
import { armExpiry, DEFAULT_TTL_SECONDS, hasExpiry } from "./expiry.ts";
import { defaultKeygen } from "./keygen.ts";
import { phase } from "./phase.ts";
import { openState } from "./state.ts";
import { secretsProvider } from "./secrets.ts";
import {
  recordRekeyIntent,
  resolveSshTarget,
  withRekey,
} from "./ssh-target.ts";
import {
  assertOutputKeys,
  createsOrReplacesServer,
  gatedPreview,
  hasServer,
  openHostStack,
  targetFromOutputs,
} from "./stack.ts";
import { mintToolsSecrets } from "./stored-secrets.ts";
import { hostUpLifecycle } from "./up-lifecycle.ts";

/**
 * The host root keypair is MINTED ON THE RUNNER by `host up` itself, before
 * the first apply, and stored in the secrets provider under the two names
 * `transport.ssh.keyFrom` spells (nothing is seeded from a
 * previous host, and no operator ever handles the private half). A pair
 * that is already there is left alone — rotation is `orchestrator secrets set`
 * on both names, deliberately; and HALF a pair is refused rather than
 * completed, because a fresh public key beside an old private one would
 * lock the runner out of the box it just built.
 */
export async function ensureHostKeypair(
  spec: HostSpec,
  deps: Pick<HostEngineDeps, "keygen" | "log">,
  provider: SecretsProvider,
): Promise<"present" | "minted" | "none"> {
  // A host on this machine is reached with no ssh, so it has no key pair to hold.
  if (spec.transport.provider === "local") return "none";
  const priv = secretName(sshSettings(spec).privateKey);
  const pub = secretName(sshSettings(spec).publicKey);
  let missing: readonly string[];
  try {
    await provider.resolve([priv, pub]);
    return "present";
  } catch (e) {
    if (!(e instanceof MissingSecretsError)) throw e;
    missing = e.missing;
  }
  if (missing.length !== 2)
    throw new ActionNeededError(
      `host ${spec.id}: ${missing[0]} is not set in ${provider.describe()} but its other half is — half a keypair is refused (a minted replacement would not open the host). Set both with \`hq secrets set\`, or unset both to have \`hq host up\` mint a fresh pair.`,
    );
  if (!machineProvider(spec).createsServer)
    throw new ActionNeededError(
      `host ${spec.id}: machine.provider is ${spec.machine.provider}, so the root key is the one already on your machine — store both halves in ${provider.describe()} first, then run the verb again: \`hq secrets set ${priv} --host <host spec> < private-key-file\` and \`hq secrets set ${pub} --host <host spec> < public-key-file\` (the engine mints keys only for hosts it creates)`,
    );
  if (!provider.set)
    throw new Error(
      `host ${spec.id}: ${priv}/${pub} are not set and ${provider.describe()} has no write path — run \`ssh-keygen -t ed25519 -N '' -C factory-host-${spec.id} -f host-key\` and add both halves where the provider is edited`,
    );
  deps.log(
    `host ${spec.id}: no root keypair in ${provider.describe()} — minting an ed25519 pair on the runner`,
  );
  const pair = await (deps.keygen ?? defaultKeygen)(`factory-host-${spec.id}`);
  await provider.set(priv, pair.privateKey);
  await provider.set(pub, pair.publicKey);
  deps.log(
    `host ${spec.id}: stored ${priv} + ${pub} in ${provider.describe()}`,
  );
  return "minted";
}

export async function hostUp(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: HostVerbOptions = {},
): Promise<Record<string, unknown>> {
  // The order is the lifecycle's (`up-lifecycle.ts`).
  const run = phase(hostUpLifecycle);
  // A machine over its budget is refused before anything is read or created (host/cost.ts).
  run.fire("check");
  assertWithinBudget(spec, "host up");
  // Refused BEFORE the stack is opened: a gateway host with no fleet in hand
  // would otherwise apply the whole host and fail at the converge.
  if (spec.gateway && !spec.gateway.remote) gatewayReposFor(spec, opts);
  await assertGatewayTunnelExists(spec, deps);
  assertStateOutlivesRun(spec, deps.env);
  // Armed BEFORE anything is created, so a run that dies half way through this very call is still
  // covered: the timer is a program on the host that is not a child of this process (host/expiry.ts).
  run.fire("arm");
  if (hasExpiry(spec))
    await armExpiry(spec, deps, opts.ttlSeconds ?? DEFAULT_TTL_SECONDS);
  run.fire("key");
  await ensureHostKeypair(
    spec,
    deps,
    secretsProvider(spec, deps, await openState(spec, deps)),
  );
  run.fire("open");
  await mintToolsSecrets(spec, deps, "host up");
  const opened = await openHostStack(spec, deps, { acquire: true });
  // A machine made in this call has a ssh host key the engine has never seen.
  const madeMachine = opened.machine?.created === true;
  // Recorded NOW, before anything that can fail: `acquire` answers `created` once, and a run that dies in the
  // preview or the DNS gate would otherwise leave the old key refusing the new machine for good.
  if (madeMachine) await recordRekeyIntent(spec, deps);

  // A CLOSED firewall (the default under `access: tailscale`) can only be
  // applied to a host the runner reaches over the tailnet. A host that is
  // not there yet — a new server, or one whose tailnet path is broken — gets
  // TWO applies: 22 open for the one converge that joins it, then the
  // committed spec, which closes it. An already-reachable host gets one.
  const bootstrapCapable =
    machineProvider(spec).ownsFirewall &&
    usesPrivateNetwork(spec) &&
    spec.machine.firewall.ssh !== true;
  let reachable = !bootstrapCapable;
  if (bootstrapCapable && hasServer(opened.exported)) {
    const probe = await resolveSshTarget(
      spec,
      deps,
      opened.secrets,
      targetFromOutputs(spec, await opened.stack.outputs()),
    );
    await probe.leave();
    reachable = probe.via === "tailnet";
  }
  if (reachable) {
    run.fire("direct");
    run.fire("apply");
    // The runtime's resources on this machine are read back first: one removed by hand is made again.
    if (declaresComposeRuntime(spec) && opened.exported.resources.length)
      await opened.stack.refresh?.();
    const steps = await gatedPreview(opened.stack, deps);
    if (createsOrReplacesServer(steps)) await recordRekeyIntent(spec, deps);
    const outputs = await opened.stack.up();
    assertOutputKeys(outputs);
    const target = targetFromOutputs(spec, outputs);
    run.fire("converge");
    await convergeHost(
      spec,
      deps,
      opened.secrets,
      target,
      withRekey(opts, steps, deps, madeMachine),
    );
    run.fire("settle");
    // The committed spec was applied just now; the cloud's firewall may still
    // be taking it, and a port that keeps answering fails the verb.
    await reconcileHostExposure(spec, deps, target, {
      verb: "host up",
      tailnetReachable: async () => true,
      close: async () => {},
      justApplied: true,
    });
    return outputs;
  }

  deps.log(
    `host up: ${hasServer(opened.exported) ? `${spec.id} is not reachable over the tailnet` : `${spec.id} is a new host`} — TCP/22 opens for the first converge and the second apply closes it`,
  );
  run.fire("bootstrap");
  const boot = await openHostStack(spec, deps, {
    sshBootstrap: true,
  });
  run.fire("apply");
  const bootSteps = await gatedPreview(boot.stack, deps);
  if (createsOrReplacesServer(bootSteps)) await recordRekeyIntent(spec, deps);
  const bootOutputs = await boot.stack.up();
  assertOutputKeys(bootOutputs);
  const bootTarget = targetFromOutputs(spec, bootOutputs);
  run.fire("converge");
  // The runner can die anywhere from here to the closing apply; whatever
  // happens, the NEXT run finds 22 by looking at it (reconcileHostExposure).
  await convergeHost(
    spec,
    deps,
    boot.secrets,
    bootTarget,
    withRekey(opts, bootSteps, deps),
  );
  // Close 22 ONLY once the host answers over the tailnet from here: a
  // closing apply on a host the tailnet cannot reach is a host nothing can
  // manage. Then 22 stays open, and the verb FAILS: it never ends green.
  run.fire("probe");
  const after = await resolveSshTarget(spec, deps, boot.secrets, bootTarget);
  await after.leave();
  if (after.via !== "tailnet") {
    run.fire("strand");
    await reconcileHostExposure(spec, deps, bootTarget, {
      verb: "host up",
      tailnetReachable: async () => false,
      close: async () => {},
      knownOpen: true,
    });
    // reconcileHostExposure throws for every managed spec; a spec that does not
    // manage 22 has no bootstrap phase, so there is nothing left to close here.
    return bootOutputs;
  }
  run.fire("close");
  const closed = await openHostStack(spec, deps);
  await gatedPreview(closed.stack, deps);
  run.fire("apply");
  const outputs = await closed.stack.up();
  assertOutputKeys(outputs);
  deps.log(`host up: firewall applied — TCP/22 is being closed on ${spec.id}`);
  run.fire("settle");
  await reconcileHostExposure(spec, deps, targetFromOutputs(spec, outputs), {
    verb: "host up",
    tailnetReachable: async () => true,
    close: async () => {},
    justApplied: true,
  });
  return outputs;
}

/**
 * `orchestrator plan host <id>`: the gated preview, no apply. The keypair check
 * runs here too — the preview's SshKey needs the public half as an input,
 * so on a freshly seeded environment the plan would otherwise fail on a
 * missing secret that `host up` was about to mint anyway. Minting is the
 * ONE side effect a plan has, and it is logged.
 */
export async function hostPlan(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<Step[]> {
  assertWithinBudget(spec, "plan host");
  await ensureHostKeypair(
    spec,
    deps,
    secretsProvider(spec, deps, await openState(spec, deps)),
  );
  const opened = await openHostStack(spec, deps);
  return gatedPreview(opened.stack, deps);
}
