import { ActionNeededError } from "../shared/action-needed.ts";
import { assertStateOutlivesRun } from "../infra/index.ts";
import { specDirOf } from "../providers/custom.ts";
import { dnsProvider } from "../providers/dns/index.ts";
import { type ExecIdentity, sameIdentity } from "../providers/machine/exec.ts";
import { machineProvider } from "../providers/machine/index.ts";
import { sharedMasker } from "../providers/secrets/mask.ts";
import {
  declaresComposeRuntime,
  machineTarget,
  podsOnHostScript,
} from "../runtime/compose/host-spec.ts";
import { removeImages } from "../runtime/compose/stage.ts";
import { type HostSpec, isExistingUpstash } from "../schema/host.ts";
import { removeHostNames } from "./app-record.ts";
import { assertWithinBudget } from "./cost.ts";
import type { HostEngineDeps } from "./deps.ts";
import { withHostShell } from "./host-shell.ts";
import type { Step } from "./dns-gate.ts";
import { hostDownLifecycle } from "./down-lifecycle.ts";
import { disarmExpiry, hasExpiry } from "./expiry.ts";
import { ownerDownRefusal, replicasOf, tunnelRole } from "./gateway-tunnel.ts";
import { HostKeyError, HostKeyMismatch } from "./hostkey.ts";
import {
  machineDown,
  machineDownSteps,
  removeTailnetDevice,
  renderMachineDown,
} from "./machine-down.ts";
import { phase } from "./phase.ts";
import {
  execContextOf,
  hasServer,
  type OpenedStack,
  openHostStack,
} from "./stack.ts";

class ProtectedResourcesError extends Error {
  constructor(spec: HostSpec, names: string[]) {
    super(
      `hq host down refuses: host ${spec.id} still provides ${names.length} protected resource(s) [${names.join(", ")}].\n` +
        `Data-bearing backends are never destroyed by a host teardown. Run\n` +
        names
          .map((n) => `  hq resources destroy --host ${spec.id} --name ${n}`)
          .join("\n") +
        `\nfor each, then \`hq host down\` again.`,
    );
    this.name = "ProtectedResourcesError";
  }
}

/**
 * `host down` of the host that owns a gateway's tunnel is refused while another host still runs a
 * client of it: the removal deletes the tunnel and the gateway's record, and the name would stop
 * reaching those hosts. A replica counts as down when its stack holds no server. The hosts are read
 * from the folder the owner's spec is in (`hosts/`); a replica's own `host down` removes only that
 * host's client and server, never the tunnel or the record.
 */
async function assertNoReplicasUp(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  // Only the owner of a tunnel has replicas to wait for; every other host removes at once.
  if (tunnelRole(spec) !== "owner") return;
  const replicas = replicasOf(spec, specDirOf(spec, deps.root));
  const up: HostSpec[] = [];
  for (const r of replicas) {
    let opened: OpenedStack;
    try {
      opened = await openHostStack(r, deps);
    } catch (e) {
      throw new Error(
        `host down ${spec.id}: ${r.id} runs a client of this host's gateway tunnel and its state could not be read, so it cannot be told whether it is down: ${(e as Error).message}`,
      );
    }
    if (hasServer(opened.exported)) up.push(r);
  }
  if (up.length) throw new Error(ownerDownRefusal(spec, up));
}

/** A server the person already had, reached over ssh: the engine neither made it nor deletes it. */
const isOwnServer = (spec: HostSpec): boolean =>
  !machineProvider(spec).createsServer && spec.transport.provider === "ssh";

/**
 * Stop what `host up` started on a person's own server. A server that no longer answers does not hold
 * the removal up (it may be gone, and its records and state must still go), and the log says what that
 * leaves; a refusal of the script, or a server with another key, does.
 */
async function stopOwnServer(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { dryRun?: boolean },
): Promise<Step[]> {
  if (opts.dryRun === true) return machineDownSteps(spec);
  let reached = false;
  try {
    await withHostShell(spec, deps, "host down", async (target) => {
      reached = true;
      await deps.ssh.run(target, renderMachineDown(spec), {
        log: sharedMasker.wrapLog(deps.log),
      });
    });
  } catch (e) {
    if (reached || e instanceof HostKeyError || e instanceof HostKeyMismatch)
      throw e;
    deps.log(
      `WARNING: host down ${spec.id}: the server could not be reached (${(e as Error).message.split("\n")[0]}), so nothing on it was stopped. If it still runs, its Traefik and gateway still do too: \`docker ps\` on the server shows them`,
    );
    return [];
  }
  return machineDownSteps(spec);
}

export async function hostDown(
  spec: HostSpec,
  deps: HostEngineDeps,
  opts: { dryRun?: boolean } = {},
): Promise<Step[]> {
  // The order of what is removed, and the removal's retry, are the lifecycle's (`down-lifecycle.ts`).
  const run = phase(hostDownLifecycle);
  run.fire("check");
  // `existing` databases are not stack resources: nothing of theirs is
  // protected, and `host down` has nothing to refuse over.
  const names = [
    ...spec.resources.r2.map((b) => b.name),
    ...spec.resources.upstash
      .filter((d) => !isExistingUpstash(d))
      .map((d) => d.name),
  ];
  if (names.length) throw new ProtectedResourcesError(spec, names);
  // A host that is this machine and whose runtime is NOT declared as stage resources (its engine is
  // Podman) holds no server in its stack: its removal is the services `host up` started.
  const declared = declaresComposeRuntime(spec);
  if (spec.transport.provider === "local" && !declared)
    return machineDown(spec, deps, opts);
  // A host whose runtime is declared as stage resources holds its containers in stages: every
  // pod's stage goes first (`container teardown`), then the images' stage, then the host's stack.
  if (declared) {
    const pods = (
      await deps.ssh.run(machineTarget(spec), podsOnHostScript(spec))
    )
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (pods.length)
      throw new ActionNeededError(
        `host down ${spec.id}: these containers are still provisioned on it; run container teardown for each first: ${[...new Set(pods)].join(", ")}`,
      );
  }
  // The host's own protected records (the gateway's name) must be deletable
  // before the removal: one apply that lifts the protection and changes
  // nothing else, on a state that holds anything at all.
  const liftFirst =
    opts.dryRun !== true && dnsProvider(spec).protectsHostRecords(spec);
  // That apply builds the program from the spec as it is now, so a place, size or disk over the
  // budget would be applied before the removal: refused before any state is opened (host/cost.ts).
  // The removal alone builds nothing, so a host with no such apply is removed whatever its budget.
  if (liftFirst) assertWithinBudget(spec, "host down");
  await assertNoReplicasUp(spec, deps);
  if (opts.dryRun !== true) assertStateOutlivesRun(spec, deps.env);
  run.fire("remove_images");
  // A person's own server outlives its host, so what `host up` started on it is stopped here, while
  // the key that reaches it is still in the state.
  const runtime = declared
    ? await removeImages(spec, deps, opts)
    : isOwnServer(spec)
      ? await stopOwnServer(spec, deps, opts)
      : [];
  run.fire("lift");
  if (liftFirst) {
    const first = await openHostStack(spec, deps, { teardown: true });
    if (first.exported.resources.length) {
      deps.log(
        `host down ${spec.id}: step 1/2 — lift the protection on the host's own records`,
      );
      await first.stack.up();
    }
  }
  const opened = await openHostStack(spec, deps);
  // A machine that was handed over is its holder's to remove, after the stack: the host's own records
  // and resources are gone first, so nothing still points at it. Only this host's machines are listed.
  const machines =
    (await machineProvider(spec).handOver?.list(
      execContextOf(spec, deps, opened.secrets),
    )) ?? [];
  if (opts.dryRun === true) {
    run.fire("preview");
    return [
      ...runtime,
      ...(await opened.stack.destroy({ previewOnly: true })).steps,
      ...machines.map(machineStep),
    ];
  }
  // A removal that stopped half way is safe to run again (it works from the state): the tunnel
  // is refused while the server it served still counts a connection, and that clears in a
  // minute, so the second apply of the same run finishes what the first began.
  const { attempts, delayMs } = deps.destroyRetry ?? {
    attempts: 3,
    delayMs: 45_000,
  };
  for (let attempt = 1; ; attempt++) {
    try {
      run.fire("destroy");
      const removed = await opened.stack.destroy({ previewOnly: false });
      // The names of the web app and the tools server are tagged records, not resources of the stack.
      await removeHostNames({
        spec,
        secrets: opened.secrets,
        fetch: deps.fetch,
        log: deps.log,
      });
      run.fire("release");
      await releaseMachines(spec, deps, opened.secrets, machines);
      // The timer of an ephemeral host ends with the host.
      run.fire("disarm");
      if (hasExpiry(spec)) await disarmExpiry(spec, deps);
      // The gateway's tailnet device is a container of the converge, not a resource of the stack.
      run.fire("drop_device");
      if (declared && spec.ingress.provider === "tailnet")
        await removeTailnetDevice(spec, deps);
      run.fire("finish");
      return [...runtime, ...removed.steps, ...machines.map(machineStep)];
    } catch (e) {
      const effects = run.fire("fail", { attempt, attempts });
      if (effects.includes("rethrow")) throw e;
      deps.log(
        `host down ${spec.id}: the removal stopped (attempt ${attempt} of ${attempts}); trying again in ${Math.round(delayMs / 1000)}s: ${(e as Error).message.split("\n")[0]}`,
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/** A handed-over machine, as a step of `host down`: `delete machine <its id>`. */
function machineStep(identity: ExecIdentity): Step {
  return [
    "delete",
    "exec:index/machine:Machine",
    `exec:${identity.hostId}::${identity.cloudId}`,
  ];
}

/**
 * Give back every machine of this host its holder lists, each by its full identity as it was listed
 * it, and then ask again: an inventory that still shows one is a removal that did not happen, and the verb
 * says so rather than reporting the host gone. A run that stopped half way is safe to run again.
 */
async function releaseMachines(
  spec: HostSpec,
  deps: HostEngineDeps,
  secrets: Readonly<Record<string, string>>,
  machines: readonly ExecIdentity[],
): Promise<void> {
  const { handOver } = machineProvider(spec);
  if (!handOver) return;
  const ctx = execContextOf(spec, deps, secrets);
  // Asked again first: a retry of a removal that stopped half way must not release what is already gone.
  const held = await handOver.list(ctx);
  for (const identity of machines) {
    if (!held.some((h) => sameIdentity(h, identity))) continue;
    await handOver.release(ctx, identity);
    deps.log(
      `host down ${spec.id}: released machine ${identity.cloudId} (${identity.name})`,
    );
  }
  const left = await handOver.list(ctx);
  if (left.length)
    throw new ActionNeededError(
      `host down ${spec.id}: ${handOver.holder} still lists ${left.length} machine(s) of this host after the release: ${left.map((m) => m.cloudId).join(", ")} — the host is not down; run \`host down\` again, or remove them there yourself`,
    );
}
