import * as path from "node:path";
import { ActionNeededError } from "../action-needed.js";
import { describeStep } from "../runtime/compose/stage.js";
import { resolveFleetFile } from "../fleet/fleet-file.js";
import { webOrigin } from "../schema/origin.js";
import { GITHUB_LOGIN_PATTERN } from "../schema/refs.js";
import type { ContainerDeps } from "./deps.js";
import { removePodStorage, renderStorageRemoval } from "./storage.js";
import {
  appendSummary,
  containerDeps,
  hostOption,
  hostVerb,
} from "../verb-deps.js";
import {
  emit,
  flagString,
  flagValues,
  UsageError,
  type VerbContext,
} from "../verb-io.js";
import { loadHostSpec } from "../host/engine.js";
import {
  checkpointForProvision,
  checkpointStore,
  CHECKPOINTS_PER_PERSON,
  createCheckpoint,
  deleteCheckpoint,
  listCheckpoints,
  type CheckpointMeta,
} from "./checkpoint.js";
import { sizeOf } from "../host/archive-wire.js";
import { applyDrift, readDriftDir } from "./fleet-drift.js";
import {
  fleetStatus,
  renderFleetStatus,
  type FleetStatus,
} from "./fleet-status.js";
import {
  fetchTextVia,
  fleetSync,
  FleetSyncError,
  type FleetSyncResult,
} from "./fleet-sync.js";
import { loadContainerInput, type ContainerVerb } from "./input.js";
import {
  kubeShellTarget,
  runKubeShell,
  runShell,
  shellArgv,
  shellTarget,
} from "./shell.js";
import { pruneCacheVolumes, renderCachePrune } from "./cache.js";
import {
  forwardedEnv,
  planTree,
  podRun,
  readRuns,
  renderRuns,
  renderTreePlan,
} from "./run.js";
import {
  checkPodBrokerAccess,
  isPodInput,
  provision,
  provisionPod,
  purge,
  purgePod,
  openPod,
  type PodInput,
  selectPod,
  sync,
  syncPod,
  teardown,
  teardownPod,
} from "./lifecycle.js";
import { parseDuration } from "../host/expiry.js";
import { wakeHost } from "../host/power.js";
import {
  podSleepAnswer,
  podSleepScript,
  readSleep,
  renderSleepReport,
  type PodSleepAsk,
  type PodSleepReport,
} from "./sleep.js";

/**
 * The container verbs (`container provision|access-check|sync|teardown|purge|select`)
 * and the fleet verbs that act on a host's containers (`fleet sync`, `fleet status`):
 * container/lifecycle.ts, container/fleet-sync.ts, container/fleet-status.ts.
 */

type ContainerKey =
  | "container provision"
  | "container access-check"
  | "container sync"
  | "container teardown"
  | "container purge"
  | "container select";

async function containerLifecycle(
  ctx: VerbContext,
  key: ContainerKey,
): Promise<number> {
  const { flags, io } = ctx;
  const deps = containerDeps(io);
  const accessCheck = key === "container access-check";
  const verb = (
    accessCheck ? "provision" : key.slice("container ".length)
  ) as ContainerVerb;
  const loaded = await loadContainerInput({
    manifestPath: flagString(flags, "repo"),
    host: flagString(flags, "host"),
    user: flagString(flags, "user"),
    entry: flagString(flags, "entry"),
    verb,
    env: io.env,
    root: deps.root,
    resolvers: { fetchText: fetchTextVia(deps.fetch) },
    deps,
  });
  for (const w of loaded.warnings) io.err(`warning: ${w}`);
  if (!loaded.ok) {
    for (const e of loaded.errors) io.err(`error: ${e}`);
    return loaded.errors.some((e) =>
      /--user|not a GitHub login|needs --entry/.test(e),
    )
      ? 2
      : 1;
  }
  const by = flagString(flags, "by");
  if (by !== undefined && !GITHUB_LOGIN_PATTERN.test(by)) {
    io.err(`error: --by \`${by}\` is not a GitHub login`);
    return 2;
  }
  if (accessCheck && by !== undefined) {
    io.err("error: container access-check does not accept --by");
    return 2;
  }
  const fromCheckpoint = flagString(flags, "from-checkpoint");
  // Read and checked before anything on the host changes: this person's, of a repository this provision runs.
  const checkpoint =
    fromCheckpoint !== undefined
      ? await checkpointForProvision(loaded.input, deps, fromCheckpoint)
      : undefined;
  if (checkpoint)
    io.out(
      `checkpoint ${checkpoint.meta.id}: ${describeCheckpoint(checkpoint.meta)}`,
    );
  if (isPodInput(loaded.input)) {
    // A pod's containers are a compose project, not a stage: there is no preview of their removal
    // yet, so a dry run is refused before anything is called rather than run for real.
    if (flags["dry-run"] === true)
      throw new ActionNeededError(
        `${key} --dry-run: pod ${loaded.input.pod.project} runs its members with compose, which has no preview of a removal; run the verb without --dry-run`,
      );
    const podInput = by ? { ...loaded.input, by } : loaded.input;
    let podSummary: string;
    if (accessCheck) {
      const checked = await checkPodBrokerAccess(podInput, deps);
      io.out(
        `pod ${checked.pod.project}: gateway confirmed write access for ${checked.login} to ${checked.repos.join(", ")}`,
      );
      return 0;
    } else if (key === "container provision") {
      const r = await provisionPod(
        podInput,
        deps,
        checkpoint ? { checkpoint } : {},
      );
      podSummary = r.summary;
      io.out(
        `pod ${r.pod.project} provisioned for ${r.pod.user}: ${webOrigin(podInput.spec, r.pod.apex)} → ${r.pod.selected} (ssh ${r.pod.tailscaleHostname}; ${r.members.map((m) => `${m.plan.service} :${m.plan.sshPort}`).join(", ")})`,
      );
    } else if (key === "container select") {
      const r = await selectPod(podInput, deps);
      podSummary = r.summary;
      io.out(
        `pod ${r.pod.project} now shows ${r.member.plan.slug}: ${webOrigin(podInput.spec, r.pod.apex)} (ssh ${r.pod.tailscaleHostname} → :${r.member.plan.sshPort})`,
      );
    } else if (key === "container sync") {
      const r = await syncPod(podInput, deps, {
        branch: flagString(flags, "branch"),
      });
      podSummary = r.summary;
      io.out(
        `pod ${r.pod.project} synced: ${r.members.map((m) => `${m.member.plan.service}@${m.branch}`).join(", ")}`,
      );
    } else {
      const r = await (key === "container purge" ? purgePod : teardownPod)(
        podInput,
        deps,
      );
      podSummary = r.summary;
      io.out(
        `pod ${r.pod.project} ${r.volumesRemoved ? "purged (volumes removed)" : "torn down (volumes kept)"}`,
      );
    }
    appendSummary(io, podSummary);
    io.out(podSummary.replace(/\n$/, ""));
    return 0;
  }
  if (accessCheck) {
    io.err(
      "error: container access-check needs a fleet file with a `pod:` block",
    );
    return 2;
  }
  if (key === "container select") {
    io.err("error: container select needs a fleet file with a `pod:` block");
    return 2;
  }
  const input = by ? { ...loaded.input, by } : loaded.input;
  let summary: string;
  if (key === "container provision") {
    const r = await provision(input, deps, checkpoint ? { checkpoint } : {});
    summary = r.summary;
    io.out(
      `container ${r.plan.project} provisioned for ${r.plan.user}: ${webOrigin(input.spec, r.plan.hostname)}${r.plan.tailscaleHostname ? ` (ssh ${input.manifest.repo.user}@${r.plan.tailscaleHostname})` : ""}`,
    );
  } else if (key === "container sync") {
    const r = await sync(input, deps, {
      branch: flagString(flags, "branch"),
    });
    summary = r.summary;
    io.out(`container ${r.plan.project} synced to ${r.branch}`);
  } else {
    const dryRun = flags["dry-run"] === true;
    const r = await (key === "container purge" ? purge : teardown)(
      input,
      deps,
      { dryRun },
    );
    if (dryRun) {
      const steps = r.steps ?? [];
      io.out(
        `${key} ${r.plan.project} --dry-run: ${steps.length} step(s):\n${steps.map((s) => `  ${describeStep(s)}`).join("\n")}`,
      );
      return 0;
    }
    summary = r.summary;
    io.out(
      `container ${r.plan.project} ${r.volumesRemoved ? "purged (volumes removed)" : "torn down (volumes kept)"}`,
    );
  }
  // The onboarding card goes to the job summary and stdout ONLY —
  // never to a coordination lane (the runner holds no key).
  appendSummary(io, summary);
  io.out(summary.replace(/\n$/, ""));
  return 0;
}

/**
 * `container shell`: a login shell in a developer's container on a host that is this machine
 * (container/shell.ts). Words after `--` run in place of the shell.
 */
export async function containerShellVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const deps = containerDeps(io);
  const loaded = await loadContainerInput({
    manifestPath: flagString(flags, "repo"),
    host: flagString(flags, "host"),
    user: flagString(flags, "user"),
    entry: flagString(flags, "entry"),
    verb: "sync",
    env: io.env,
    root: deps.root,
    resolvers: { fetchText: fetchTextVia(deps.fetch) },
    deps,
  });
  for (const w of loaded.warnings) io.err(`warning: ${w}`);
  if (!loaded.ok) {
    for (const e of loaded.errors) io.err(`error: ${e}`);
    return 2;
  }
  const dash = ctx.argv.indexOf("--");
  const command = dash >= 0 ? ctx.argv.slice(dash + 1) : [];
  const tty = process.stdin.isTTY === true && process.stdout.isTTY === true;
  // A host that is a cluster: the shell is an exec over the cluster's API (transport/kube.ts), no ssh.
  if (loaded.input.spec.transport.provider === "kube") {
    const k = kubeShellTarget(loaded.input, flagString(flags, "entry"));
    io.err(
      `${k.label}: ${k.user}@${k.ref.namespace}/${k.ref.pod}/${k.ref.container}:${k.dir}`,
    );
    return runKubeShell(loaded.input.spec, k, { command, tty }, deps);
  }
  const target = shellTarget(loaded.input, flagString(flags, "entry"));
  const argv = shellArgv(loaded.input.spec, target, {
    command,
    tty,
  });
  io.err(`${target.label}: ${target.user}@${target.container}:${target.dir}`);
  return runShell(argv);
}

/**
 * `container cache prune`: the host's package-manager cache volumes that no container uses,
 * removed (container/cache.ts). Speed only: a removed one is refilled by the next install.
 */
export async function containerCachePruneVerb(
  ctx: VerbContext,
): Promise<number> {
  const { flags, io } = ctx;
  const h = hostOption(io, flagString(flags, "host"));
  if (h === null) return 1;
  if (!h.hostSpec) {
    io.err(
      "error: container cache prune needs --host <id>, a host spec of this repository (.hq/hosts/<id>.yml)",
    );
    return 2;
  }
  const r = await pruneCacheVolumes(h.hostSpec.spec, containerDeps(io));
  emit(io, flags.json === true, r, renderCachePrune);
  return 0;
}

/**
 * `pod run`: this machine's work tree, uncommitted changes included, sent into the pod and run
 * there with the command after `--`; the verb's exit code is the command's (container/run.ts).
 * `--plan` lists what would be sent and sends nothing.
 */
export async function podRunVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const dash = ctx.argv.indexOf("--");
  const command = dash >= 0 ? ctx.argv.slice(dash + 1) : [];
  if (ctx.args.length > command.length)
    throw new UsageError(
      `pod run takes its command after \`--\`, not \`${ctx.args[0]}\``,
    );
  const json = flags.json === true;
  const dir = flagString(flags, "dir") ?? process.cwd();
  const envAllow = flagValues(flags, "env");
  const guards = {
    allowLarge: flags["allow-large"] === true,
    allowDeletions: flags["allow-deletions"] === true,
  };
  if (flags.plan === true) {
    const plan = planTree(dir, guards);
    const env = forwardedEnv(io.env, envAllow).names;
    emit(io, json, { ...plan, env }, (p) => renderTreePlan(p, env));
    return plan.refusals.length ? 1 : 0;
  }
  if (!command.length)
    throw new UsageError("pod run needs a command after `--` (or --plan)");
  // The engine's own lines go to stderr: stdout is the command's (or, with --json, the record).
  const deps = { ...containerDeps(io), log: io.err };
  const loaded = await loadContainerInput({
    manifestPath: flagString(flags, "repo"),
    host: flagString(flags, "host"),
    user: flagString(flags, "user"),
    entry: flagString(flags, "entry"),
    verb: "sync",
    env: io.env,
    root: deps.root,
    resolvers: { fetchText: fetchTextVia(deps.fetch) },
    deps,
  });
  for (const w of loaded.warnings) io.err(`warning: ${w}`);
  if (!loaded.ok) {
    for (const e of loaded.errors) io.err(`error: ${e}`);
    return 2;
  }
  const record = await podRun(loaded.input, deps, {
    dir,
    command,
    env: envAllow,
    downloads: flagValues(flags, "download"),
    junit: flagValues(flags, "junit"),
    keep: flags.keep === true,
    install: flags.install === true,
    ...guards,
    show: json ? io.err : io.out,
    processEnv: io.env,
  });
  if (json) io.out(JSON.stringify(record, null, 2));
  else io.err(record.summary);
  return record.exitCode;
}

/** `pod runs`: the records `pod run` left in `.hq/runs`, newest first. Reads only. */
export async function podRunsVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const id = flagString(flags, "run");
  const runs = readRuns(containerDeps(io).root, id ? { id } : {});
  emit(io, flags.json === true, id ? runs[0] : runs, (r) =>
    renderRuns(Array.isArray(r) ? r : r ? [r] : []),
  );
  return 0;
}

export const containerProvisionVerb = (ctx: VerbContext): Promise<number> =>
  containerLifecycle(ctx, "container provision");
export const containerAccessCheckVerb = (ctx: VerbContext): Promise<number> =>
  containerLifecycle(ctx, "container access-check");
export const containerSyncVerb = (ctx: VerbContext): Promise<number> =>
  containerLifecycle(ctx, "container sync");
export const containerTeardownVerb = (ctx: VerbContext): Promise<number> =>
  containerLifecycle(ctx, "container teardown");
export const containerPurgeVerb = (ctx: VerbContext): Promise<number> =>
  containerLifecycle(ctx, "container purge");
export const containerSelectVerb = (ctx: VerbContext): Promise<number> =>
  containerLifecycle(ctx, "container select");

/** The pod of `--user` on `--host`, from the fleet file; `null` when it did not load (said on stderr). */
async function loadPod(
  { flags, io }: VerbContext,
  deps: ContainerDeps,
  verb: string,
): Promise<PodInput | null> {
  const loaded = await loadContainerInput({
    manifestPath: flagString(flags, "repo"),
    host: flagString(flags, "host"),
    user: flagString(flags, "user"),
    verb: "sync",
    env: io.env,
    root: deps.root,
    resolvers: { fetchText: fetchTextVia(deps.fetch) },
    deps,
  });
  for (const w of loaded.warnings) io.err(`warning: ${w}`);
  if (!loaded.ok) {
    for (const e of loaded.errors) io.err(`error: ${e}`);
    return null;
  }
  if (!isPodInput(loaded.input)) {
    io.err(`error: ${verb} needs a fleet file with a \`pod:\` block`);
    return null;
  }
  return loaded.input;
}

/** Opened as a sync is: only a person the fleet still allows moves their pod. */
export async function askPodSleep(
  input: PodInput,
  deps: ContainerDeps,
  ask: PodSleepAsk,
): Promise<PodSleepReport> {
  const { pod, paths, target } = await openPod(input, deps, { verb: "sync" });
  return podSleepAnswer(
    await deps.ssh.run(target, podSleepScript(paths, pod.project, ask)),
    pod.project,
    ask,
  );
}

async function podSleepAsk(
  ctx: VerbContext,
  ask: PodSleepAsk,
): Promise<number> {
  const { flags, io } = ctx;
  const deps = { ...containerDeps(io), log: io.err };
  const input = await loadPod(ctx, deps, `pod ${ask.verb}`);
  if (!input) return 2;
  emit(io, flags.json === true, await askPodSleep(input, deps, ask), (p) =>
    renderSleepReport({
      host: input.spec.id,
      installed: true,
      pods: [{ ...p, log: [] }],
    }),
  );
  return 0;
}

/**
 * `pod storage remove <repository>`: the volumes a repository left in the pod when it left the fleet
 * (container/storage.ts). Without the typed `--confirm` it lists them and changes nothing.
 */
export async function podStorageRemoveVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const repository = ctx.args[0];
  if (!repository || ctx.args.length > 1)
    throw new UsageError("pod storage remove needs one <repository>");
  const deps = { ...containerDeps(io), log: io.err };
  const input = await loadPod(ctx, deps, "pod storage remove");
  if (!input) return 2;
  emit(
    io,
    flags.json === true,
    await removePodStorage(input, deps, {
      repository,
      confirm: flagString(flags, "confirm"),
    }),
    renderStorageRemoval,
  );
  return 0;
}

export const podSleepVerb = (ctx: VerbContext): Promise<number> =>
  podSleepAsk(ctx, { verb: "sleep" });
export const podWakeVerb = (ctx: VerbContext): Promise<number> =>
  podSleepAsk(ctx, { verb: "wake" });
export const podKeepAwakeVerb = (ctx: VerbContext): Promise<number> => {
  const time = flagString(ctx.flags, "for") ?? "4h";
  return podSleepAsk(ctx, {
    verb: "keep-awake",
    seconds: time === "0" ? 0 : parseDuration(time, "--for"),
  });
};

/** `fleet sleep`: what the host's sleep program knows of each pod. Reads only. */
export async function fleetSleepVerb(ctx: VerbContext): Promise<number> {
  const { spec } = hostVerb(ctx, "fleet sleep needs --host <id>");
  const deps = { ...containerDeps(ctx.io), log: ctx.io.err };
  emit(
    ctx.io,
    ctx.flags.json === true,
    await readSleep(spec, deps),
    renderSleepReport,
  );
  return 0;
}

/** `host wake`: a server that stopped itself, on again (host/power.ts). */
export async function hostWakeVerb(ctx: VerbContext): Promise<number> {
  const { spec } = hostVerb(ctx, "host wake needs --host <id>");
  const was = await wakeHost(spec, containerDeps(ctx.io));
  ctx.io.out(
    was === "running"
      ? `host ${spec.id} is on already`
      : `host ${spec.id} is on; its pods still sleep until somebody connects (or \`hq pod wake\`)`,
  );
  return 0;
}

/** `fleet status`: every entry and, from the host's pod records, the pods that hold it. Reads only. */
export async function fleetStatusVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const h = hostOption(io, flagString(flags, "host"));
  if (h === null) return 1;
  const offline = flags.offline === true;
  let status: FleetStatus = await fleetStatus(
    {
      fleetPath: resolveFleetFile(flagString(flags, "fleet") ?? ctx.args[0]),
      ...(h.hostSpec ? { hostSpec: h.hostSpec } : {}),
      offline,
      records: flags["no-records"] !== true,
    },
    offline ? undefined : containerDeps(io),
  );
  const driftDir = flagString(flags, "drift-dir");
  if (driftDir) {
    try {
      status = applyDrift(status, readDriftDir(path.resolve(driftDir)));
    } catch (e) {
      io.err(`error: --drift-dir ${driftDir}: ${(e as Error).message}`);
      return 1;
    }
  }
  emit(io, flags.json === true, status, renderFleetStatus);
  return 0;
}

/** `fleet sync`: converge every container on the host from the fleet. */
export async function fleetSyncVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  const h = hostOption(io, flagString(flags, "host"));
  if (h === null) return 1;
  const deps = containerDeps(io);
  let r: FleetSyncResult;
  try {
    r = await fleetSync(
      {
        fleetPath: resolveFleetFile(flagString(flags, "fleet")),
        ...(h.hostSpec ? { hostSpec: h.hostSpec } : {}),
      },
      deps,
    );
  } catch (e) {
    if (e instanceof FleetSyncError) {
      appendSummary(io, e.result.summary);
      io.err(`error: ${e.message}`);
      io.out(e.result.summary.replace(/\n$/, ""));
      return 1;
    }
    throw e;
  }
  appendSummary(io, r.summary);
  for (const i of r.items)
    io.out(`${i.outcome}: ${i.project} (${i.user}, ${i.repo}) ${i.detail}`);
  io.out(r.summary.replace(/\n$/, ""));
  return 0;
}

/** `alice-hello-…, of octo/hello on host a at <time>: 12 image changes, clone 3 MiB, database 40 MiB` */
function describeCheckpoint(m: CheckpointMeta): string {
  return `of ${m.repo.slug ?? m.repo.name} (${m.container}) on host ${m.host} at ${m.createdAt}: ${m.holds.changed} path(s) changed and ${m.holds.deleted} removed in its image (${sizeOf(m.holds.changes)}), the clone ${sizeOf(m.holds.clone)}, the database ${sizeOf(m.holds.database)}; ${sizeOf(m.archive.bytes)} packed`;
}

/**
 * `container checkpoint`: one developer container (a lone one, or a pod's member) saved into the
 * host's state home (container/checkpoint.ts).
 */
export async function containerCheckpointVerb(
  ctx: VerbContext,
): Promise<number> {
  const { flags, io } = ctx;
  const deps = containerDeps(io);
  const loaded = await loadContainerInput({
    manifestPath: flagString(flags, "repo"),
    host: flagString(flags, "host"),
    user: flagString(flags, "user"),
    entry: flagString(flags, "entry"),
    verb: "sync",
    env: io.env,
    root: deps.root,
    resolvers: { fetchText: fetchTextVia(deps.fetch) },
    deps,
  });
  for (const w of loaded.warnings) io.err(`warning: ${w}`);
  if (!loaded.ok) {
    for (const e of loaded.errors) io.err(`error: ${e}`);
    return 2;
  }
  const r = await createCheckpoint(loaded.input, deps, {
    entry: flagString(flags, "entry"),
  });
  io.out(
    `checkpoint ${r.meta.id}: ${describeCheckpoint(r.meta)}\nKept in ${r.where} (${r.held} of the ${CHECKPOINTS_PER_PERSON} a person keeps). It holds the clone and the database: start a container from it with \`container provision … --from-checkpoint ${r.meta.id}\`, on this host or another whose state is in the same place.`,
  );
  return 0;
}

/** `--host` and `--user` of the checkpoint verbs that read only the state home. */
function checkpointOwner(
  ctx: VerbContext,
  usage: string,
): { user: string; spec: ReturnType<typeof loadHostSpec> } {
  const host = flagString(ctx.flags, "host");
  const user = flagString(ctx.flags, "user");
  if (!host || !user) throw new UsageError(usage);
  if (!GITHUB_LOGIN_PATTERN.test(user))
    throw new UsageError(`--user \`${user}\` is not a GitHub login`);
  return { user, spec: loadHostSpec(host, containerDeps(ctx.io).root) };
}

/** `container checkpoint list`: the person's checkpoints in the host's state home. */
export async function containerCheckpointListVerb(
  ctx: VerbContext,
): Promise<number> {
  const { user, spec } = checkpointOwner(
    ctx,
    "container checkpoint list needs --host <id> --user <login>",
  );
  const deps = containerDeps(ctx.io);
  const store = await checkpointStore(spec, deps);
  const all = await listCheckpoints(store, user);
  if (ctx.flags.json === true) {
    ctx.io.out(
      JSON.stringify(
        { version: 1, user: user.toLowerCase(), checkpoints: all },
        null,
        2,
      ),
    );
    return 0;
  }
  if (!all.length) {
    ctx.io.out(`${user} has no checkpoint in ${store.where}`);
    return 0;
  }
  ctx.io.out(
    `${user}'s checkpoints in ${store.where} (${all.length} of ${CHECKPOINTS_PER_PERSON}):`,
  );
  for (const m of all) ctx.io.out(`  ${m.id}  ${describeCheckpoint(m)}`);
  return 0;
}

/** `container checkpoint delete`: one of the person's checkpoints, removed from the state home. */
export async function containerCheckpointDeleteVerb(
  ctx: VerbContext,
): Promise<number> {
  const usage =
    "container checkpoint delete needs --host <id> --user <login> --id <checkpoint>";
  const { user, spec } = checkpointOwner(ctx, usage);
  const id = flagString(ctx.flags, "id");
  if (!id) throw new UsageError(usage);
  const deps = containerDeps(ctx.io);
  const store = await checkpointStore(spec, deps);
  const had = await deleteCheckpoint(store, user, id);
  ctx.io.out(
    had
      ? `checkpoint ${id} of ${user} removed from ${store.where}`
      : `${user} had no checkpoint ${id} in ${store.where}; nothing to remove`,
  );
  return 0;
}
