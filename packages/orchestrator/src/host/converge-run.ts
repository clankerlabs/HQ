/**
 * The runner-side half of `host up`, which is deliberately not infrastructure: fetch the tunnel token, mint a
 * Tailscale key, converge over SSH, prune stale devices. The program itself (program.ts) runs through the Pulumi
 * CLI (infra/driver.ts) against the orchestrator state.
 */
import { tailscaleClient } from "../container/tailscale.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import { provisionMachineEgress } from "../container/machine-egress.ts";
import { FLEET_FILE } from "../fleet/fleet-file.ts";
import { noHostYet } from "../fleet/read.ts";
import {
  mintHostAuthKey,
  pruneStaleHostDevices,
  removeHostDevicesForRepair,
} from "../providers/access/tailscale.ts";
import { dnsProvider } from "../providers/dns/index.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import { machineProvider } from "../providers/machine/index.ts";
import { sharedMasker } from "../providers/secrets/mask.ts";
import { assertEngineFits } from "../runtime/compose/engine.ts";
import { declaresComposeRuntime } from "../runtime/compose/host-spec.ts";
import { coordinationRepo } from "../schema/fleet.ts";
import {
  appRoutedByTraefik,
  hostServesApp,
  podGateDefaults,
} from "../schema/gateway-config.ts";
import type { HostSpec } from "../schema/host.ts";
import { secretName } from "../schema/refs.ts";
import type { SshTarget } from "../transport/ssh.ts";
import {
  publishAppRecord,
  publishCheckCacheRecord,
  publishToolsRecord,
} from "./app-record.ts";
import { checkCacheResult } from "./check-cache.ts";
import { renderConverge } from "./converge.ts";
import { assertWithinBudget } from "./cost.ts";
import type { HostEngineDeps, HostVerbOptions, StackHandle } from "./deps.ts";
import { DEFAULT_EXPOSURE_SETTLE, reconcileExposure } from "./exposure.ts";
import { readHostFiles } from "./files.ts";
import { tunnelRole } from "./gateway-tunnel.ts";
import {
  gatewayConnectServers,
  gatewayEnv,
  gatewayRepos,
  gatewaySecretValues,
} from "./gateway.ts";
import {
  hostFirewallEnabled,
  parseHostFirewall,
  probeHostFirewall,
  renderHostNft,
  settleHostFirewall,
} from "./host-firewall.ts";
import { gatewayTunnelName, tailscaleHostname } from "./layout.ts";
import { defaultProbeTcp } from "./probe.ts";
import { openState } from "./state.ts";
import { secretsProvider } from "./secrets.ts";
import { fleetHostId } from "./spec-file.ts";
import {
  type ResolvedSshTarget,
  resolveSshTarget,
  TAILSCALE_PROBE,
} from "./ssh-target.ts";
import {
  assertOutputKeys,
  type ConvergeTarget,
  gatedPreview,
  openHostStack,
  targetFromOutputs,
} from "./stack.ts";
import { mintToolsSecrets } from "./stored-secrets.ts";
import { goneToolsName } from "./tools.ts";

/**
 * The repositories that gate sign-in for this converge, or the refusal naming what is missing.
 * Who may sign in is stated by the fleet of THIS host: a converge handed another host's fleet
 * (a stray `--fleet`, a checkout of another repository) would silently replace the gate with
 * that fleet's repositories, so it is refused before anything is opened.
 */
export function gatewayReposFor(spec: HostSpec, opts: HostVerbOptions) {
  if (!opts.fleet)
    throw new Error(
      `host ${spec.id} has a \`gateway:\` block, and gateway admits people by push access to the fleet's repositories — pass --fleet <${FLEET_FILE}> (default ./${FLEET_FILE})`,
    );
  const all = opts.fleet.hosts
    ? Object.values(opts.fleet.hosts).map((h) => fleetHostId(h))
    : [fleetHostId(opts.fleet.host)];
  const named =
    all.length === 1 ? all[0] : all.includes(spec.id) ? spec.id : all[0];
  if (named !== undefined && named !== spec.id)
    throw new Error(
      `the fleet given runs on host \`${named}\`, but this converge is for host \`${spec.id}\`: gateway admission is derived from the fleet of the host being converged (its own ${FLEET_FILE}), never from another manifest — pass that host's fleet with --fleet`,
    );
  const repos = gatewayRepos(opts.fleet, spec.gateway?.admit);
  if (opts.fleet.host === undefined && opts.fleet.hosts === undefined)
    throw new ActionNeededError(noHostYet(FLEET_FILE));
  return repos;
}

/**
 * Does the spec say TCP/22 is closed to the world, on a cloud this engine firewalls? When not
 * (`ssh: true`, `machine.provider: existing`, a provider that owns no firewall) there is no exposure to reconcile.
 */
function sshExposureIsManaged(spec: HostSpec): boolean {
  return (
    machineProvider(spec).ownsFirewall && spec.machine.firewall.ssh !== true
  );
}

/**
 * The public 22 of a host the spec says is closed, looked at NOW (host/exposure.ts): it never
 * trusts that an earlier run finished its two applies. `close` applies the committed spec when
 * 22 answers and the host is reachable over the tailnet; without it the call only reports.
 * Throws `ExposureError` when 22 is open and cannot be closed.
 */
export async function reconcileHostExposure(
  spec: HostSpec,
  deps: HostEngineDeps,
  target: ConvergeTarget,
  input: {
    verb: string;
    tailnetReachable: () => Promise<boolean>;
    close?: () => Promise<void>;
    justApplied?: boolean;
    knownOpen?: boolean;
  },
): Promise<void> {
  if (!sshExposureIsManaged(spec)) return;
  await reconcileExposure({
    verb: input.verb,
    hostId: spec.id,
    serverIp: target.serverIp,
    ...(spec.access.tailscale?.tag ? { tag: spec.access.tailscale.tag } : {}),
    probeTcp: deps.probeTcp ?? defaultProbeTcp,
    settle: deps.exposureSettle ?? DEFAULT_EXPOSURE_SETTLE,
    log: deps.log,
    tailnetReachable: input.tailnetReachable,
    ...(input.close ? { close: input.close } : {}),
    ...(input.justApplied ? { justApplied: true } : {}),
    ...(input.knownOpen ? { knownOpen: true } : {}),
  });
}

/** Apply the committed (closed) spec through an opened stack: the closing half of the exposure reconcile. */
async function applyCommittedFirewall(
  stack: StackHandle,
  deps: HostEngineDeps,
): Promise<void> {
  await gatedPreview(stack, deps);
  assertOutputKeys(await stack.up());
}

/**
 * Converge the host over ssh. Returns how it was reached, which is the live evidence the exposure
 * reconcile uses (`tailnet`: the host answered here over the tailnet, so a closing apply is safe).
 * The caller reconciles the exposure: a converge inside `host up`'s bootstrap runs with 22 open on purpose.
 */
export async function convergeHost(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  opts: HostVerbOptions = {},
): Promise<{ via: ResolvedSshTarget["via"] }> {
  const resolved = await resolveSshTarget(spec, deps, secrets, target, {
    ...(opts.rekeyHostKey ? { rekey: true } : {}),
  });
  try {
    deps.log(
      resolved.via === "local"
        ? "this machine: no ssh"
        : `ssh: ${resolved.target.user}@${resolved.target.host} (${resolved.via})`,
    );
    await convergeOver(
      spec,
      deps,
      secrets,
      target,
      resolved.target,
      opts,
      resolved.via,
    );
  } finally {
    await resolved.leave();
  }
  return { via: resolved.via };
}

/**
 * What the converge does about the host's own firewall. Loaded only when the
 * host was reached the way the table lets people in: over the tailnet, or on a
 * public 22 the spec itself opens. A converge reached over the public address
 * inside `host up`'s bootstrap leaves the table alone (a table that drops that
 * very connection would be the lock-out the rollback exists for); the next
 * converge, over the tailnet, loads it.
 */
function hostFirewallInput(
  spec: HostSpec,
  via: ResolvedSshTarget["via"],
): { hostFirewall?: { apply: string } | { remove: true } } {
  if (!hostFirewallEnabled(spec))
    return spec.machine.firewall.host === false
      ? { hostFirewall: { remove: true } }
      : {};
  if (via !== "tailnet" && spec.machine.firewall.ssh !== true) return {};
  return { hostFirewall: { apply: renderHostNft(spec) } };
}

async function convergeOver(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: ConvergeTarget,
  sshTarget: SshTarget,
  opts: HostVerbOptions,
  via: ResolvedSshTarget["via"],
): Promise<void> {
  await deps.ssh.waitReady(sshTarget, { log: deps.log });

  const tunnelToken = await ingressProvider(spec).convergeSecret(
    spec,
    target,
    (ref) => secrets[secretName(ref)],
    deps.fetch,
  );

  // A node of a gateway cluster runs a client of the tunnel the gateway's name points at, beside
  // the host's own: found by the gateway's name, its token read now, never stored.
  const gatewayTunnel = await ingressProvider(spec).gatewayConvergeSecret(
    spec,
    (ref) => secrets[secretName(ref)],
    deps.fetch,
  );
  const gatewayTunnelToken = gatewayTunnel?.token;
  if (gatewayTunnel)
    await reportGatewayRecord(spec, deps, secrets, gatewayTunnel.dnsTarget);

  const tailscale = tailscaleClient(spec, secrets, deps.fetch);
  let tailscaleAuthKey: string | undefined;
  if (tailscale) {
    // Mint only when the host is not Running under the exact expected name.
    // A Running suffixed node is a repair case: without a new key, converge
    // would preserve the duplicate forever and MagicDNS would keep resolving
    // the offline exact record.
    const [state = "unknown", currentHostname = ""] = (
      await deps.ssh.run(sshTarget, TAILSCALE_PROBE)
    )
      .trim()
      .split("\t");
    const expectedHostname = tailscaleHostname(spec);
    const needsJoin =
      state !== "Running" || currentHostname !== expectedHostname;
    if (needsJoin) {
      if (state === "Running" && currentHostname !== expectedHostname) {
        deps.log(
          `tailscale on ${target.serverIp}: joined as ${currentHostname}, expected ${expectedHostname} — repairing the hostname`,
        );
      } else {
        deps.log(
          `tailscale on ${target.serverIp}: ${state} — minting a tagged pre-auth key on the runner`,
        );
      }
      deps.log(
        `tailscale on ${target.serverIp}: minting a tagged pre-auth key on the runner`,
      );
      tailscaleAuthKey = await mintHostAuthKey(spec, tailscale);
      // The key first: a repair that cannot mint one must not have taken the host off the tailnet.
      // Then remove every registration of the host's names before the repair join.
      // Keeping the online suffixed node would make the next exact join become
      // another suffix.
      try {
        const pruned = await removeHostDevicesForRepair(spec, tailscale, {
          log: deps.log,
        });
        if (pruned.failed.length)
          deps.log(
            `::warning::${pruned.failed.length} host tailnet device(s) could not be deleted before repair`,
          );
      } catch (e) {
        deps.log(
          `::warning::tailnet host reset failed — duplicate registrations remain (${(e as Error).message})`,
        );
      }
    } else {
      deps.log(
        `tailscale on ${target.serverIp}: already joined as ${tailscaleHostname(spec)}`,
      );
    }
  }

  const files = readHostFiles(deps.engineRoot ?? deps.root);
  // gateway's env values (gateway.ts), resolved on the runner: present
  // exactly when the spec carries a `gateway:` block, so the converge renders
  // the service only then and removes it when the block goes. The GHCR pull
  // token rides along while the image is private (docs/byoc.md v1 limits).
  const admitRepos =
    spec.gateway && !spec.gateway.remote
      ? gatewayReposFor(spec, opts)
      : undefined;
  if (admitRepos)
    deps.log(
      `gateway admission: ${admitRepos.join(", ")} (from the fleet whose host is ${spec.id})`,
    );
  const gatewayValues =
    spec.gateway && !spec.gateway.remote
      ? gatewayEnv(
          spec,
          secrets,
          admitRepos!,
          gatewayConnectServers(opts.connect ?? []),
          spec.gateway.admit,
          opts.fleet
            ? coordinationRepo(opts.fleet)?.slug.toLowerCase()
            : undefined,
        )
      : undefined;
  if (hostServesApp(spec) && !appRoutedByTraefik(spec))
    // The tailnet device serves the app: no record, no route.
    deps.log(
      `app: this host serves the web app at ${podGateDefaults(spec).appOrigin}, on its tailnet device (${spec.gateway!.host}): there is no record to write`,
    );
  const gateway = gatewayValues
    ? {
        gatewayEnv: gatewayValues,
        ...(spec.image?.pull
          ? { pullToken: secrets[secretName(spec.image.pull.tokenFrom)]! }
          : {}),
      }
    : {};
  const machine = gatewayValues
    ? provisionMachineEgress(spec, deps.env)
    : undefined;
  // This machine's own engine is the user's: refuse, with every reason, before anything is created.
  if (spec.transport.provider === "local")
    await assertEngineFits(spec, (probe) => deps.ssh.run(sshTarget, probe));
  let script = renderConverge({
    spec,
    ...files,
    ...gateway,
    ...(machine ? { machine } : {}),
    ...(tunnelToken !== undefined ? { tunnelToken } : {}),
    ...(gatewayTunnelToken !== undefined ? { gatewayTunnelToken } : {}),
    ...(tailscaleAuthKey !== undefined ? { tailscaleAuthKey } : {}),
    ...(opts.sysbox !== undefined ? { sysbox: opts.sysbox } : {}),
    ...hostFirewallInput(spec, via),
    ...(spec.gateway?.checkCache
      ? {
          checkCacheToken:
            secrets[secretName(spec.gateway.checkCache.tokenFrom)],
        }
      : {}),
  });
  const firstBoot = machineProvider(spec).firstBootScript(spec);
  if (firstBoot) {
    // No cloud-init ran: install what it would have, ahead of the converge body.
    script = script.replace(
      "set -euo pipefail\n",
      `set -euo pipefail\n${firstBoot}`,
    );
  }
  // Everything the script carries is a value the remote output may echo (a
  // deploy printing its config, a failed command quoting its input): hold it all,
  // and mask each streamed line on the way out.
  sharedMasker.add([
    ...Object.values(secrets),
    ...(gatewayValues ? gatewaySecretValues(gatewayValues) : []),
    tunnelToken,
    gatewayTunnelToken,
    tailscaleAuthKey,
  ]);
  const converged = await deps.ssh.run(sshTarget, script, {
    log: sharedMasker.wrapLog(deps.log),
  });
  // The converge stops when the app does not answer, so its name moves only to one that does.
  const names = {
    spec,
    secrets,
    fetch: deps.fetch,
    log: deps.log,
    target:
      gatewayTunnel?.dnsTarget ??
      ingressProvider(spec).dnsTarget(target.tunnelId, target.serverIp),
  };
  await publishAppRecord(names);
  await publishToolsRecord({ ...names, gone: goneToolsName(converged) });
  await publishCheckCacheRecord({ ...names, ...checkCacheResult(converged) });
  // The host's own firewall, if the converge loaded one: it stands only once a
  // FRESH connection has reached the host with it in force (host-firewall.ts).
  const firewall = await settleHostFirewall(parseHostFirewall(converged), {
    hostId: spec.id,
    ssh: deps.ssh,
    target: sshTarget,
    log: deps.log,
  });
  // ... and tested the way a pod's developer would try it: from a container.
  if (firewall === "confirmed")
    await probeHostFirewall({
      hostId: spec.id,
      ssh: deps.ssh,
      target: sshTarget,
      log: deps.log,
    });

  if (tailscale) {
    try {
      const pruned = await pruneStaleHostDevices(spec, tailscale, {
        now: deps.now(),
        log: deps.log,
      });
      if (pruned.failed.length)
        deps.log(
          `::warning::${pruned.failed.length} stale tailnet device(s) could not be deleted`,
        );
    } catch (e) {
      deps.log(
        `::warning::tailnet prune failed — orphaned device records remain (${(e as Error).message})`,
      );
    }
  }
}

/**
 * What a converge says about the gateway's public name on a node of a cluster: the shared tunnel it
 * runs a client of, and whether the name's record points at that tunnel. A record that points
 * elsewhere (or is not there yet) is a warning, never a stop: the owner's `host up` writes it.
 */
async function reportGatewayRecord(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Record<string, string>,
  target: { type: string; content: string },
): Promise<void> {
  const name = gatewayTunnelName(spec.gateway!.host);
  const named = spec.gateway!.cluster!.tunnelOwner;
  // Only a replica has another host to name: the owner writes the record itself.
  const owner = named === spec.id ? undefined : named;
  deps.log(
    `gateway ${spec.gateway!.host}: running a client of the shared tunnel ${name} (${owner ? `owned by ${owner}` : "owned by this host"})`,
  );
  const read = dnsProvider(spec).readHostRecord;
  if (!read) return;
  let record: { type: string; content: string } | undefined;
  try {
    record = await read(spec, secrets, deps.fetch, spec.gateway!.host);
  } catch (e) {
    deps.log(
      `::warning::gateway ${spec.gateway!.host}: its DNS record could not be read (${(e as Error).message})`,
    );
    return;
  }
  if (
    record &&
    record.type === target.type &&
    record.content === target.content
  )
    deps.log(
      `gateway ${spec.gateway!.host}: the name points at the shared tunnel (${record.content})`,
    );
  else
    deps.log(
      `::warning::gateway ${spec.gateway!.host}: ${record ? `the name points at ${record.content}, not at the shared tunnel ${target.content}` : "the name has no DNS record yet"}${owner ? `; \`hq host up --host ${owner}\` writes it` : ""}`,
    );
}

/**
 * A replica of a gateway's tunnel needs that tunnel to exist before anything is applied for it.
 * Refused BEFORE the stack is opened, naming the host to bring up first. Every other host passes.
 */
export async function assertGatewayTunnelExists(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  if (tunnelRole(spec) !== "replica") return;
  const provider = secretsProvider(spec, deps, await openState(spec, deps));
  const token = secretName(spec.ingress.tokenFrom!);
  const held = await provider.resolve([token]);
  await ingressProvider(spec).gatewayConvergeSecret(
    spec,
    (ref) => held[secretName(ref)],
    deps.fetch,
  );
}

export async function hostConverge(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: HostVerbOptions = {},
): Promise<void> {
  // The closing apply below builds the program from the spec as it is now (its place, size and
  // disk), so a machine over its budget is refused before anything is read (host/cost.ts).
  assertWithinBudget(spec, "host converge");
  if (spec.gateway && !spec.gateway.remote) gatewayReposFor(spec, opts);
  await assertGatewayTunnelExists(spec, deps);
  await mintToolsSecrets(spec, deps, "host converge");
  const opened = await openHostStack(spec, deps);
  // Where the runtime is declared as stage resources, Traefik, its network and its file are the
  // host's stack: the converge brings them up to date by applying it,
  // read back first as `host up` does, so one removed or changed by hand is made again.
  let outputs: Record<string, unknown>;
  if (declaresComposeRuntime(spec)) {
    if (opened.exported.resources.length) await opened.stack.refresh?.();
    await gatedPreview(opened.stack, deps);
    outputs = await opened.stack.up();
    assertOutputKeys(outputs);
  } else outputs = await opened.stack.outputs();
  const target = targetFromOutputs(spec, outputs);
  const { via } = await convergeHost(spec, deps, opened.secrets, target, opts);
  // Level-triggered: a bootstrap firewall a dead runner left open is closed here,
  // when this run just reached the host over the tailnet, and a port that cannot
  // be closed fails the verb (host/exposure.ts).
  await reconcileHostExposure(spec, deps, target, {
    verb: "host converge",
    tailnetReachable: async () => via === "tailnet",
    close: () => applyCommittedFirewall(opened.stack, deps),
  });
}
