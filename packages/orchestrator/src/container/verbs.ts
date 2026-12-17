import * as path from "node:path";
import { resolveFleetFile } from "../fleet/fleet-file.js";
import { webOrigin } from "../schema/origin.js";
import { GITHUB_LOGIN_PATTERN } from "../schema/refs.js";
import { appendSummary, containerDeps, hostOption } from "../verb-deps.js";
import { emit, flagString, type VerbContext } from "../verb-io.js";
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
import { runShell, shellArgv, shellTarget } from "./shell.js";
import {
  checkPodBrokerAccess,
  isPodInput,
  provision,
  provisionPod,
  purge,
  purgePod,
  selectPod,
  sync,
  syncPod,
  teardown,
  teardownPod,
} from "./lifecycle.js";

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
  if (isPodInput(loaded.input)) {
    const podInput = by ? { ...loaded.input, by } : loaded.input;
    let podSummary: string;
    if (accessCheck) {
      const checked = await checkPodBrokerAccess(podInput, deps);
      io.out(
        `pod ${checked.pod.project}: gateway confirmed write access for ${checked.login} to ${checked.repos.join(", ")}`,
      );
      return 0;
    } else if (key === "container provision") {
      const r = await provisionPod(podInput, deps);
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
    const r = await provision(input, deps);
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
    const r = await (key === "container purge" ? purge : teardown)(input, deps);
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
  const target = shellTarget(loaded.input, flagString(flags, "entry"));
  const dash = ctx.argv.indexOf("--");
  const command = dash >= 0 ? ctx.argv.slice(dash + 1) : [];
  const argv = shellArgv(loaded.input.spec, target, {
    command,
    tty: process.stdin.isTTY === true && process.stdout.isTTY === true,
  });
  io.err(`${target.label}: ${target.user}@${target.container}:${target.dir}`);
  return runShell(argv);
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
