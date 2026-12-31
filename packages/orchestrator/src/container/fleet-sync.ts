import * as fs from "node:fs";
import * as path from "node:path";
import { MEMBER_VOLUME_KEYS } from "./storage.ts";
import { idleNote, idleScript, parseIdle } from "./idle.ts";
import {
  diskScript,
  parseDisk,
  podUsageMib,
  renderMib,
  type DiskReport,
} from "./disk.ts";
import type { HostSpec } from "../schema/host.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { normaliseRepoUrl } from "../schema/fleet.ts";
import { hostDir } from "../host/layout.ts";
import { openHostStack, targetFromOutputs } from "../host/stack.ts";
import { resolveSshTarget } from "../host/ssh-target.ts";
import { shellQuote } from "../host/converge.ts";
import type { SshTarget } from "../transport/ssh.ts";
import {
  parseFleetText,
  readFleetFile,
  resolveFleetHost,
  type FleetRead,
} from "../fleet/read.ts";
import {
  fleetHostNames,
  fleetView,
  isMultiHost,
  placementFor,
} from "../fleet/placement.ts";
import { placementTeamsFor } from "../fleet/team-membership.ts";
import type { OrgTokenSource } from "./org-token.ts";
import { renderDiscoveryLine, type RetainedMember } from "../fleet/discover.ts";
import type { ContainerDeps } from "./deps.ts";
import { podPaths, sleepDir, type PodPaths } from "./layout.ts";
import {
  DEFAULT_OFFBOARD_AFTER_DAYS,
  daysSince,
  membershipEffects,
  membershipOf,
} from "./pod-membership-lifecycle.ts";
import { podInputFromRead } from "./load-input.ts";
import {
  parseSleepReport,
  renderSleepReport,
  sleepInstallScript,
  sleepRefusal,
  sleepRemoveScript,
} from "./sleep.ts";
import { serverIsOff } from "../host/power.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import type { PodSleep } from "../schema/fleet.ts";
import { removeContainerDns } from "./dns.ts";
import { tailscaleClient } from "./tailscale.ts";
import { isPodInput, type ContainerInput } from "./container-input.ts";
import {
  isPodRecord,
  podRecordPatchScript,
  recordHostnames,
  type AnyContainerRecord,
  type PodRecord,
  type PodRecordMember,
} from "./pod-record.ts";
import { parsePodState, PodAsleepError, PodGoneError } from "./pod-state.ts";
import {
  podCloseScript,
  podTeardownFinishScript,
  podTeardownScript,
} from "./pod-teardown.ts";
import { provision, teardown } from "./single-container.ts";
import { provisionPod } from "./pod-provision.ts";
import { removePodDevices } from "./pod-devices.ts";

/**
 * `orchestrator fleet sync --host <id> [factory.yml]`: converge every
 * container ON THE HOST from the fleet file. The fleet is the host owner's
 * list of repos at pinned refs; each container on the host carries a record
 * (`container.json`) of who holds it and which repo it is. For each record:
 *
 *   repo in the fleet     → RE-PROVISION from the repo's dev-container file
 *                            at the fleet's ref (`compose up`
 *                            over kept volumes; tokens fresh; hooks re-run)
 *   repo not in the fleet → TEARDOWN (volumes per the container's own
 *                            `teardown.preserveVolumes`, read from the
 *                            resolved manifest on the host)
 *
 * Repos ADDED to the fleet get no container here — containers are per
 * developer, and a developer provisions their own. A container whose holder
 * is no longer authorised (left the org) is SKIPPED and reported, never torn
 * down: offboarding is an admin's explicit act (`teardown --by`).
 *
 * The runner needs to read every fleet repo: FACTORY_GITHUB_TOKEN (the
 * reusable workflow exports it from `github_app_from`).
 *
 * A POD fleet (`pod:` present) makes the POD the unit — see
 * `syncPods` below: one UNATTENDED `provisionPod` per v2 record at the
 * fleet's shas (a repo ADDED to the fleet joins every pod; a REMOVED one is
 * dropped by `--remove-orphans`, its volumes kept unless its own policy
 * said not to), a single container's record is `single-container` (reported, NEVER touched —
 * there is no automatic conversion; its developer removes it manually). A fleet
 * WITHOUT `pod:` runs the loop above, byte for byte (`syncContainers`).
 *
 * UNATTENDED means no developer consented to a restart: a running container — a member's
 * or `net` — is NEVER recreated here. Files are installed for the next
 * boot and images pulled; a pod holding a member whose files changed, or a
 * container whose image the pull moved past, is `stale`, its row naming
 * what the developer's own `provision` would restart.
 */
/** The fleet reader's `fetchText(url, headers)` seam, served by the engine's `fetch`. */
export function fetchTextVia(
  fetch: ContainerDeps["fetch"],
): (url: string, headers: Record<string, string>) => Promise<string> {
  return async (url, headers) => {
    const res = await fetch(url, { headers });
    if (res.status !== 200)
      throw new Error(
        `GET ${url} → HTTP ${res.status}${res.status === 404 ? " (private repo? set FACTORY_GITHUB_TOKEN, or github_app_from in the workflow)" : ""}`,
      );
    return res.text();
  };
}

/** How many pods one sync converges at a time unless the fleet says (`sync.concurrency`). */
const SYNC_CONCURRENCY = 4;

/** Runs `fn` over `items`, at most `max` at a time; the results come back in the items' own order. */
async function mapBounded<T, R>(
  items: readonly T[],
  max: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(max, items.length)) }, worker),
  );
  return results;
}

export interface FleetSyncOptions {
  fleetPath: string;
  /** `--host <id>`: an already-loaded host overrides the fleet's `host:`. */
  hostSpec?: { spec: HostSpec; source: string } | undefined;
  /** A source of installation tokens of the caller's own (tests); absent, the GitHub App stored with the fleet's first host reads a team's members. */
  teamOrgToken?: OrgTokenSource | undefined;
}

/** What one host's run is told when the fleet names several hosts. */
interface HostRun {
  /** The host's name in the fleet's `hosts`. */
  hostName: string;
  /** Whether the fleet places this login on THIS host. */
  placedHere: (login: string) => boolean;
}

type FleetSyncOutcome =
  | "converged"
  | "torn-down"
  | "skipped-unauthorised"
  | "skipped-unmanaged"
  /** A single container under a POD fleet: left as it is — no automatic conversion; its developer removes it manually. */
  | "single-container"
  /** A POD converged without restarting anything, but a running container's files or image moved: its developer's `provision` applies it. */
  | "stale"
  /** A teardown or purge removed the pod while this sync was queued: it is left as it is, never rebuilt. */
  | "gone"
  /** A pod on a host the fleet's `place` rules do not give its owner: left as it is, never moved on its own. */
  | "misplaced"
  /** A pod nobody uses (`sync.sleep`): its owner is still allowed, and it is converged once it is awake. */
  | "asleep"
  | "failed";

/** One line of a pod row's members column: a container (`service:sshPort@sha`) or a workspace clone. */
type FleetSyncPodMember =
  | {
      kind: "container";
      slug: string;
      service: string;
      sshPort: number;
      sha: string;
    }
  | { kind: "workspace"; slug: string; name: string; sha: string };

/** What a POD row carries beyond the common columns: its members after the sync (or as recorded) and the selection. */
interface FleetSyncPod {
  members: FleetSyncPodMember[];
  /** The slug the apex reaches — the host's choice after a converge, the record's otherwise. */
  selected: string | undefined;
  /** The `::warning::` lines this pod raised (a departed selection, a failed device removal). */
  warnings: string[];
}

interface FleetSyncItem {
  project: string;
  /** `sync.idleReportDays`: the pod is running and no file of its workspace changed for that many days. */
  idleDays?: number | undefined;
  user: string;
  repo: string;
  outcome: FleetSyncOutcome;
  /** The sha the container now runs at (converged), or the reason (skipped/failed). */
  detail: string;
  /** Present for a POD: the members column and the selection. */
  pod?: FleetSyncPod | undefined;
  /** Wall-clock seconds this pod's sync took (pods run side by side, so the rows add up to more than the run). */
  seconds?: number | undefined;
  /** What the pod's volumes use on the host, in MiB, when the host could say (a pod's row only). */
  diskMib?: number | undefined;
  /** The host's name in the fleet, when the fleet names several. */
  host?: string | undefined;
}

export interface FleetSyncResult {
  host: string;
  fleet: string;
  items: FleetSyncItem[];
  summary: string;
  /** A fleet of several hosts: each host's own result, in file order. */
  hosts?: FleetSyncResult[];
}

/** Prints one JSON object per line: each container's record. */
export function discoverScript(spec: HostSpec): string {
  const base = `${hostDir(spec)}/containers`;
  return `set -u
for d in ${shellQuote(base)}/*/; do
  [ -f "$d/container.json" ] || continue
  p=$(basename "$d")
  jq -c '. + {project: (.project // "'"$p"'")}' "$d/container.json" 2>/dev/null || true
done
[ ! -f ${shellQuote(`${sleepDir(spec)}/pod-sleep.sh`)} ] || echo "sleep-installed=1"
`;
}

/**
 * The host's own sleep program, kept to what the fleet asks (sleep.ts): installed or changed where it sets
 * `sync.sleep`, taken away (every pod awake first) where it no longer does. What it knows of each pod goes in the
 * summary. A host that cannot run it is a warning, never a reason to fail the converge that already happened.
 */
async function syncSleep(c: {
  sleep: PodSleep | undefined;
  installed: boolean;
  spec: HostSpec;
  target: SshTarget;
  deps: ContainerDeps;
}): Promise<string> {
  const { sleep, spec, target, deps } = c;
  if (!sleep && !c.installed) return "";
  try {
    const out = await deps.ssh.run(
      target,
      sleep ? sleepInstallScript(spec, sleep) : sleepRemoveScript(spec),
      { log: () => {} },
    );
    if (!sleep) {
      deps.log(
        `fleet sync: no pod of ${spec.id} sleeps any more; every one is awake`,
      );
      return "";
    }
    if (!/^sleep-install=ok$/m.test(out)) {
      deps.log(
        `::warning::fleet sync: \`sync.sleep\` is not in effect on ${spec.id}: it needs root and systemd there`,
      );
      return "\nSleep: not in effect on this host (it needs root and systemd).\n";
    }
    const pods = parseSleepReport(out);
    return `\nSleep: ${sleep.mode === "watch" ? "watching only, nothing is stopped" : "on"}, after ${sleep.afterMinutes} minutes without use.\n${
      pods.length
        ? `\n\`\`\`\n${renderSleepReport({ host: spec.id, installed: true, pods })}\n\`\`\`\n`
        : ""
    }`;
  } catch (e) {
    deps.log(
      `::warning::fleet sync: \`sync.sleep\` could not be ${sleep ? "installed" : "removed"} on ${spec.id} (${(e as Error).message}); the next run tries again`,
    );
    return "";
  }
}

export interface Discovered {
  project: string;
  user: string;
  /** The record's `repo.url` — for a pod, the SELECTED member's. */
  repoUrl: string;
  /** `2` a pod, `1` a single container. */
  v: 1 | 2;
  record: AnyContainerRecord;
}

/** The members every pod record holds, one per slug — what a rule with an unreachable listing keeps. */
export function retainedFromRecords(found: Discovered[]): RetainedMember[] {
  const out = new Map<string, RetainedMember>();
  for (const d of found) {
    if (!d.record || !isPodRecord(d.record)) continue;
    for (const m of d.record.repos ?? []) {
      if (out.has(m.slug)) continue;
      out.set(m.slug, {
        slug: m.slug,
        url: m.url,
        sha: m.fleet?.sha ?? "",
        devcontainerPath:
          m.kind === "container" ? (m.fleet?.devcontainerPath ?? "") : "",
        kind: m.kind,
      });
    }
  }
  return [...out.values()];
}

export function parseDiscovery(output: string): Discovered[] {
  const out: Discovered[] = [];
  for (const line of output.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(t) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (j.v !== 1 && j.v !== 2) continue;
    const repo = (j.repo ?? {}) as { url?: string };
    out.push({
      project: String(j.project ?? ""),
      user: String(j.user ?? ""),
      repoUrl: String(repo.url ?? ""),
      v: j.v,
      record: j as unknown as AnyContainerRecord,
    });
  }
  return out;
}

export async function fleetSync(
  opts: FleetSyncOptions,
  deps: ContainerDeps,
): Promise<FleetSyncResult> {
  const fleetPath = path.resolve(opts.fleetPath);
  const parsed = parseFleetText(fs.readFileSync(fleetPath, "utf8"), fleetPath);
  if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
  const fleet = parsed.fleet;
  if (!isMultiHost(fleet)) return fleetSyncHost(opts, deps);

  // Several hosts: each is its own run and its own try block, so one host that
  // cannot be opened is a failed row for ITS pods and never a reason to leave
  // the others unconverged. `--host` names the one host to run.
  const names = fleetHostNames(fleet);
  const resolvers = { env: deps.env, fetchText: fetchTextVia(deps.fetch) };
  let chosen = names;
  if (opts.hostSpec) {
    const want = opts.hostSpec.spec.id;
    chosen = [];
    const unreadable: string[] = [];
    for (const n of names) {
      // A host whose spec cannot be read now (its source is down) is not the host asked for: the run goes on to the one that is.
      try {
        const h = await resolveFleetHost(fleetView(fleet, n), {
          baseDir: path.dirname(fleetPath),
          label: fleetPath,
          resolvers,
        });
        if (h.spec.id === want) chosen.push(n);
      } catch (e) {
        unreadable.push(`${n}: ${(e as Error).message}`);
        deps.log(
          `::warning::host ${n}: its spec could not be read (${(e as Error).message}) — skipped while looking for ${want}`,
        );
      }
    }
    if (!chosen.length)
      throw new Error(
        `${fleetPath} has no host ${want} (hosts: ${names.join(", ")})${unreadable.length ? `; not readable: ${unreadable.join("; ")}` : ""}`,
      );
  }
  // The membership of every team a `place` rule names is read once, here,
  // before any host is opened: a team that cannot be read refuses the run.
  const teams = await placementTeamsFor(fleet, {
    deps,
    baseDir: path.dirname(fleetPath),
    label: fleetPath,
    resolvers,
    ...(opts.teamOrgToken ? { orgToken: opts.teamOrgToken } : {}),
  });
  const results: FleetSyncResult[] = [];
  let failed = false;
  for (const hostName of chosen) {
    const run: HostRun = {
      hostName,
      placedHere: (login) => placementFor(fleet, login, teams) === hostName,
    };
    try {
      results.push(await fleetSyncHost(opts, deps, run));
    } catch (e) {
      failed = true;
      if (e instanceof FleetSyncError) results.push(e.result);
      else {
        const message = (e as Error).message;
        deps.log(`::error::host ${hostName}: ${message}`);
        results.push({
          host: hostName,
          fleet: fleetPath,
          items: [
            {
              project: "",
              user: "",
              repo: "",
              outcome: "failed",
              detail: `the host could not be synced: ${message}`,
              host: hostName,
            },
          ],
          summary: `### Host \`${hostName}\`\n\nThe host could not be synced: ${message}\n`,
        });
      }
    }
  }
  const merged: FleetSyncResult = {
    host: results.map((r) => r.host).join(", "),
    fleet: fleetPath,
    items: results.flatMap((r) => r.items),
    summary: results.map((r) => r.summary).join("\n"),
    hosts: results,
  };
  if (failed || merged.items.some((i) => i.outcome === "failed"))
    throw new FleetSyncError(merged);
  return merged;
}

async function fleetSyncHost(
  opts: FleetSyncOptions,
  deps: ContainerDeps,
  run?: HostRun,
): Promise<FleetSyncResult> {
  const fleetPath = path.resolve(opts.fleetPath);
  const readOpts = {
    // Every GitHub read goes through the engine's ONE fetch seam.
    resolvers: { env: deps.env, fetchText: fetchTextVia(deps.fetch) },
    ...(opts.hostSpec ? { host: opts.hostSpec } : {}),
    ...(run ? { hostName: run.hostName } : {}),
  };
  let read: FleetRead = await readFleetFile(fleetPath, readOpts);
  const spec = read.host.spec;
  // A repo whose read failed — a file that does not resolve, a workspace
  // entry (a pod fleet's `devcontainer: false`) whose ref does not — is
  // reported here, never a reason to leave every OTHER container
  // unconverged; a workspace's own `workspace` status is not a failure.
  for (const r of read.repos)
    if (r.devcontainer.status === "invalid")
      deps.log(
        `::warning::fleet repo ${r.slug}@${r.sha.slice(0, 12)}: ${r.devcontainer.errors.join("; ")} — its containers are left as they are`,
      );
  deps.log(
    `fleet sync: host ${spec.id}, ${read.repos.length} repo(s) [${read.repos.map((r) => `${r.slug}@${r.sha.slice(0, 7)}`).join(", ")}]${read.skipped.length ? `, disabled [${read.skipped.join(", ")}]` : ""}`,
  );

  const sleep = read.pod ? read.fleet.sync.sleep : undefined;
  const refusal = sleep && sleepRefusal(spec, sleep);
  if (refusal) throw new ActionNeededError(refusal);

  // One look at the host: what is there.
  const opened = await openHostStack(spec, deps);
  // A server that stopped itself is left off: everything on it sleeps, and the next sync that finds it on converges it.
  if (sleep?.stopServer && (await serverIsOff(spec, deps, opened.secrets))) {
    const line = `Host \`${spec.id}\` is off: every pod on it sleeps. \`hq host wake --host ${spec.id}\` starts it.`;
    deps.log(`fleet sync: ${line}`);
    return {
      host: spec.id,
      fleet: fleetPath,
      items: [],
      summary: `## Fleet sync — ${spec.id}\n\n${line}\n`,
    };
  }
  const t = targetFromOutputs(spec, await opened.stack.outputs());
  // Over the tailnet when the host spec says so (host/ssh-target.ts
  // `resolveSshTarget`); the ephemeral runner node, if one was joined, is
  // left by the workflow's last step.
  const { target } = await resolveSshTarget(spec, deps, opened.secrets, t);
  const discovered = await deps.ssh.run(target, discoverScript(spec), {
    log: deps.log,
  });
  const found = parseDiscovery(discovered);
  deps.log(`fleet sync: ${found.length} container(s) on ${spec.id}`);

  // A `discover` rule whose listing could not be read removes nothing: the
  // members the pods already hold from it are carried forward, pinned at the
  // sha they were converged at (never a teardown on a failed listing).
  if (read.discovery?.some((d) => d.status === "unreachable")) {
    for (const d of read.discovery)
      if (d.status === "unreachable")
        deps.log(`::warning::${renderDiscoveryLine(d)}`);
    const retain = retainedFromRecords(found);
    if (retain.length)
      read = await readFleetFile(fleetPath, { ...readOpts, retain });
  }

  const items = read.pod
    ? await syncPods({
        read,
        fleetPath,
        found,
        target,
        opened,
        deps,
        ...(run ? { placedHere: run.placedHere } : {}),
      })
    : await syncContainers({ read, fleetPath, found, target, deps });
  const sleepNotes = await syncSleep({
    sleep,
    // The discovery's last word: the host has the sleep program, from this fleet file or an older one.
    installed: /^sleep-installed=1$/m.test(discovered),
    spec,
    target,
    deps,
  });
  // What the pods hold on the disk, read AFTER the converge so a new pod's volumes are in it.
  // Reading it is never a reason to fail the run: a host that cannot say shows "—".
  let disk: DiskReport = { freeGib: undefined, volumes: {} };
  try {
    disk = parseDisk(
      await deps.ssh.run(target, diskScript(target.containerEngine), {
        log: deps.log,
      }),
    );
  } catch (e) {
    deps.log(
      `::warning::fleet sync: could not read the disk (${(e as Error).message}); the summary shows none`,
    );
  }
  for (const i of items)
    if (i.pod && Object.keys(disk.volumes).length)
      i.diskMib = podUsageMib(disk, i.project);
  // Pods nobody uses (`sync.idleReportDays`): said in the summary, never acted on. Never a reason to fail the run.
  const idleDays = read.fleet.sync.idleReportDays;
  const podProjects = items.filter((i) => i.pod).map((i) => i.project);
  if (idleDays !== undefined && podProjects.length)
    try {
      const idle = new Set(
        parseIdle(
          await deps.ssh.run(target, idleScript(podProjects, idleDays), {
            log: deps.log,
          }),
        ),
      );
      for (const i of items)
        if (idle.has(i.project)) {
          i.idleDays = idleDays;
          deps.log(`::notice::pod ${i.project}: ${idleNote(idleDays)}`);
        }
    } catch (e) {
      deps.log(
        `::warning::fleet sync: could not read which pods are idle (${(e as Error).message}); the summary says none`,
      );
    }
  const floor = spec.pods?.minFreeGib;
  if (floor !== undefined && disk.freeGib !== undefined && disk.freeGib < floor)
    deps.log(
      `::warning::host ${spec.id} has ${disk.freeGib} GiB free and \`pods.minFreeGib\` is ${floor}: a new pod is refused until space is freed`,
    );
  if (run) for (const i of items) i.host = run.hostName;
  const result = {
    host: spec.id,
    fleet: fleetPath,
    items,
    summary: `${renderFleetSummary(spec.id, fleetPath, items, disk, floor)}${sleepNotes}`,
  };
  if (items.some((i) => i.outcome === "failed"))
    throw new FleetSyncError(result);
  return result;
}

/** The single-container fleet (no `pod:`): today's loop, one record = one container. */
async function syncContainers(c: {
  read: FleetRead;
  fleetPath: string;
  found: Discovered[];
  target: SshTarget;
  deps: ContainerDeps;
}): Promise<FleetSyncItem[]> {
  const { read, fleetPath, found, target, deps } = c;
  const spec = read.host.spec;
  const bySlug = new Map(read.repos.map((r) => [r.slug, r]));
  const items: FleetSyncItem[] = [];
  for (const c of found) {
    const slug = normaliseRepoUrl(c.repoUrl)?.slug ?? "";
    const repo = c.repoUrl ? `${c.repoUrl}` : "(unknown repo)";
    if (!c.user) {
      items.push({
        project: c.project,
        user: "",
        repo,
        outcome: "skipped-unmanaged",
        detail: "the record names no user — left as is",
      });
      continue;
    }
    const entry = bySlug.get(slug);
    if (entry && entry.devcontainer.status !== "resolved") {
      items.push({
        project: c.project,
        user: c.user,
        repo: entry.slug,
        outcome: "failed",
        detail: `${entry.slug}@${entry.sha.slice(0, 12)}: ${entry.devcontainer.errors.join("; ")}`,
      });
      continue;
    }
    if (entry && entry.devcontainer.status === "resolved") {
      const input: ContainerInput = {
        manifest: entry.devcontainer.manifest,
        manifestPath: fleetPath,
        spec,
        zone: entry.devcontainer.manifest.hostnames.zone ?? spec.dns.zones[0]!,
        user: c.user,
        fleet: {
          path: fleetPath,
          slug: entry.slug,
          url: entry.url,
          ref: entry.ref,
          sha: entry.sha,
          devcontainerPath: entry.devcontainerPath,
        },
      };
      try {
        const r = await provision(input, deps);
        items.push({
          project: r.plan.project,
          user: c.user,
          repo: entry.slug,
          outcome: "converged",
          detail: entry.sha,
        });
      } catch (e) {
        const msg = (e as Error).message;
        items.push({
          project: c.project,
          user: c.user,
          repo: entry.slug,
          outcome: /not a member|not on access\.github|is not authorised/.test(
            msg,
          )
            ? "skipped-unauthorised"
            : "failed",
          detail: msg,
        });
      }
      continue;
    }
    if (read.skipped.includes(slug)) {
      items.push({
        project: c.project,
        user: c.user,
        repo: slug,
        outcome: "skipped-unmanaged",
        detail: "its fleet entry is `enabled: false` — left as is",
      });
      continue;
    }
    // Not in the fleet: tear it down with its own last policy.
    try {
      const manifest = await readHostManifest(target, spec, c.project, deps);
      const r = await teardown(
        {
          manifest,
          manifestPath: fleetPath,
          spec,
          zone: manifest.hostnames.zone ?? spec.dns.zones[0]!,
          user: c.user,
        },
        deps,
      );
      items.push({
        project: r.plan.project,
        user: c.user,
        repo,
        outcome: "torn-down",
        detail: r.volumesRemoved ? "volumes removed" : "volumes kept",
      });
    } catch (e) {
      items.push({
        project: c.project,
        user: c.user,
        repo,
        outcome: "failed",
        detail: (e as Error).message,
      });
    }
  }
  return items;
}

// ── the pod fleet ─────────────────────────────────────────────

/** The one message `openPod` raises when the user is authorised for NO member — the only auth error that is a verdict on the whole pod. */
const NOBODY_AUTHORISED = /is not authorised for any repo in /;

/**
 * The pod is the unit. For each directory on the host, routed on the
 * record's `v`:
 *
 *   2 (a pod)          → ONE `provisionPod` for its user at the fleet's shas:
 *                        membership is decided in `openPod` (a DEFINITIVE
 *                        denial drops a member; any other auth error throws
 *                        → `failed`, no compose command ran); a repo ADDED to
 *                        the fleet joins the pod, a REMOVED / disabled one is
 *                        dropped by `--remove-orphans` and, here, its files
 *                        are removed and its volumes too when its recorded
 *                        policy was `preserveVolumes: false`; a departed
 *                        `selected` is a `::warning::` (the host chose the
 *                        fallback). A user authorised for NOTHING is
 *                        `skipped-unauthorised`, never torn down. A fleet
 *                        with NO enabled container entry left has no pod to
 *                        converge to → `torn-down` from the record (the
 *                        whole-pod script, DNS, the one device).
 *   1 (a single container) → `single-container`: reported, NEVER touched — there
 *                        is no automatic conversion; its developer removes
 *                        it manually before a pod can be provisioned there.
 */
async function syncPods(c: {
  read: FleetRead;
  fleetPath: string;
  found: Discovered[];
  target: SshTarget;
  opened: Awaited<ReturnType<typeof openHostStack>>;
  deps: ContainerDeps;
  /** Several hosts: whether the fleet places a login on this host. Absent for a one-host fleet. */
  placedHere?: ((login: string) => boolean) | undefined;
}): Promise<FleetSyncItem[]> {
  const { read, fleetPath, found, target, opened, deps } = c;
  const spec = read.host.spec;
  const containerEntries = read.repos.filter((r) => r.kind === "container");
  const concurrency = read.fleet.sync.concurrency ?? SYNC_CONCURRENCY;
  // One pod is one record under its own lock, so pods converge side by side: a
  // few at a time (`sync.concurrency`), every row timed, the rows in the host's order.
  const syncOne = async (d: Discovered): Promise<FleetSyncItem[]> => {
    const out: FleetSyncItem[] = [];
    const repo = d.repoUrl || "(unknown repo)";
    if (!isPodRecord(d.record)) {
      out.push({
        project: d.project,
        user: d.user,
        repo,
        outcome: "single-container",
        detail: `a single container (${d.record.repo.slug || repo}) under a pod fleet — left as is; ${d.user || "its developer"} removes it manually before a pod can be provisioned there`,
      });
      return out;
    }
    const record = d.record;
    const user = record.user;
    if (!user) {
      out.push({
        project: d.project,
        user: "",
        repo,
        outcome: "skipped-unmanaged",
        detail: "the pod record names no user — left as is",
        pod: podFromRecord(record),
      });
      return out;
    }
    if (c.placedHere && !c.placedHere(user)) {
      out.push({
        project: record.project,
        user,
        repo,
        outcome: "misplaced",
        detail: `the fleet places ${user} on another host — left as it is; \`teardown\` here, then \`provision\` on that host`,
        pod: podFromRecord(record),
      });
      return out;
    }
    const recordedRepos = (record.repos ?? []).map((r) => r.slug).join(", ");
    if (record.phase === "tearing-down") {
      // A teardown or purge started and did not finish (its DNS names or its
      // device were not all removed): the cron finishes it from the record.
      try {
        const r = await teardownPodRecord({
          record,
          spec,
          target,
          secrets: opened.secrets,
          deps,
          finishing: true,
        });
        if (r.skipped !== undefined) {
          out.push({
            project: record.project,
            user,
            repo: recordedRepos,
            outcome: "gone",
            detail: `the teardown this run saw half done is no longer one (${r.skipped}) — left as it is`,
            pod: podFromRecord(record),
          });
          return out;
        }
        out.push({
          project: record.project,
          user,
          repo: recordedRepos,
          outcome: "torn-down",
          detail: `finished a teardown that did not complete`,
          pod: podFromRecord(record),
        });
      } catch (e) {
        out.push({
          project: record.project,
          user,
          repo: recordedRepos,
          outcome: "failed",
          detail: (e as Error).message,
          pod: podFromRecord(record),
        });
      }
      return out;
    }
    if (containerEntries.length === 0) {
      // Nothing for any pod to hold: the fleet lists no enabled repo with a
      // dev-container file. `teardownPod` needs an authorised member to open
      // the pod, and there is none to authorise — so the record is the
      // authority: the whole-pod script (volumes per each member's on-host
      // policy), the tagged union, the one device.
      try {
        await teardownPodRecord({
          record,
          spec,
          target,
          secrets: opened.secrets,
          deps,
        });
        out.push({
          project: record.project,
          user,
          repo: recordedRepos,
          outcome: "torn-down",
          detail: `the fleet lists no enabled container entry — volumes kept unless a member opted out`,
          pod: podFromRecord(record),
        });
      } catch (e) {
        out.push({
          project: record.project,
          user,
          repo: recordedRepos,
          outcome: "failed",
          detail: (e as Error).message,
          pod: podFromRecord(record),
        });
      }
      return out;
    }
    const loaded = podInputFromRead(read, { user, fleetPath });
    if (!loaded.ok) {
      out.push({
        project: record.project,
        user,
        repo: recordedRepos,
        outcome: "failed",
        detail: loaded.errors.join("; "),
        pod: podFromRecord(record),
      });
      return out;
    }
    const input = loaded.input;
    if (!isPodInput(input)) {
      out.push({
        project: record.project,
        user,
        repo: recordedRepos,
        outcome: "failed",
        detail: `${fleetPath} did not load as a pod for ${user}`,
        pod: podFromRecord(record),
      });
      return out;
    }
    if (input.pod.project !== record.project) {
      // The fleet's `pod.hostnames.default` no longer renders this pod's
      // name: converging would create a SECOND pod beside it. Nothing runs.
      out.push({
        project: record.project,
        user,
        repo: recordedRepos,
        outcome: "failed",
        detail: `the fleet's pod.hostnames.default now renders project ${input.pod.project} for ${user}, but the host holds ${record.project} — nothing was changed; tear ${record.project} down (container teardown --user ${user}) before the pod is provisioned under its new name`,
        pod: podFromRecord(record),
      });
      return out;
    }
    for (const w of loaded.warnings) deps.log(`::warning::${w}`);
    try {
      const r = await provisionPod(input, deps, { unattended: true });
      // The record the host held under the flock the run applied its plan
      // against (not the discovery's snapshot, which may be minutes old).
      const held = r.previous && isPodRecord(r.previous) ? r.previous : record;
      const warnings: string[] = [];
      const memberSlugs = new Set(r.pod.members.map((m) => m.slug));
      // Left running on purpose: what a developer's provision would restart.
      const stale = r.stale ?? [];
      if (stale.length) {
        const w = `pod ${r.pod.project}: not restarted — ${stale.map((x) => `${x.service} (${x.reasons.join(", ")})`).join(", ")}; ${user}'s own \`provision\` applies it`;
        deps.log(`::warning::${w}`);
        warnings.push(w);
      }
      // A departed selection: the host chose the fallback (the record's
      // `selected` was not a member; `pod.default`, then the first member).
      if (held.selected && !memberSlugs.has(held.selected)) {
        const w = `pod ${r.pod.project}: the selected member ${held.selected} is no longer in ${user}'s pod — the host selected ${r.pod.selected}`;
        deps.log(`::warning::${w}`);
        warnings.push(w);
      }
      // Departed members: `--remove-orphans` removed their containers; their
      // files go here, their volumes only when their recorded policy said so.
      const departed = held.repos.filter(
        (m): m is PodRecordMember =>
          m.kind === "container" && !memberSlugs.has(m.slug),
      );
      if (departed.length)
        deps.log(
          `pod ${r.pod.project}: departed member(s) ${departed.map((m) => `${m.slug} (${m.service}, volumes ${m.preserveVolumes === false ? "REMOVED" : "kept"})`).join(", ")}`,
        );
      const swept = await deps.ssh.run(
        target,
        departedMembersScript({
          paths: podPaths(spec, r.pod.project),
          project: r.pod.project,
          departed: departed.map((m) => ({
            service: m.service,
            preserveVolumes: m.preserveVolumes !== false,
          })),
          keep: r.members.map((m) => m.plan.service),
        }),
        { log: deps.log },
      );
      for (const m of swept.matchAll(/^swept member (.+)$/gm))
        deps.log(
          `pod ${r.pod.project}: finished the removal of member ${m[1]} an earlier run left`,
        );
      // The row's detail: the selection first, then what changed shape; the
      // full shas ride on `pod.members` (the members column shows seven).
      const detail = [
        `selected ${r.pod.selected}`,
        ...(departed.length
          ? [`departed ${departed.map((m) => m.slug).join(", ")}`]
          : []),
        ...warnings,
        `members ${r.members.map((m) => `${m.plan.service}@${m.fleet.sha.slice(0, 7)}`).join(", ")}`,
      ];
      out.push({
        project: r.pod.project,
        user,
        repo: r.pod.members.map((m) => m.slug).join(", "),
        outcome: stale.length ? "stale" : "converged",
        detail: detail.join("; "),
        pod: {
          members: [
            ...r.members.map(
              (m): FleetSyncPodMember => ({
                kind: "container",
                slug: m.plan.slug,
                service: m.plan.service,
                sshPort: m.plan.sshPort,
                sha: m.fleet.sha,
              }),
            ),
            ...r.pod.workspaces.map(
              (w): FleetSyncPodMember => ({
                kind: "workspace",
                slug: w.slug,
                name: w.name,
                sha: w.sha,
              }),
            ),
          ],
          selected: r.pod.selected,
          warnings,
        },
      });
    } catch (e) {
      if (e instanceof PodAsleepError) {
        out.push({
          project: record.project,
          user,
          repo: recordedRepos,
          outcome: "asleep",
          detail: "left asleep; converged by the first sync after it wakes",
          pod: podFromRecord(record),
        });
        return out;
      }
      if (e instanceof PodGoneError) {
        deps.log(`::warning::${e.message}`);
        out.push({
          project: record.project,
          user,
          repo: recordedRepos,
          outcome: "gone",
          detail: e.message,
        });
        return out;
      }
      const msg = (e as Error).message;
      if (NOBODY_AUTHORISED.test(msg)) {
        out.push(
          await offboardingRow({
            record,
            user,
            repo: recordedRepos,
            verdict: msg,
            read,
            target,
            opened,
            deps,
          }),
        );
        return out;
      }
      out.push({
        project: record.project,
        user,
        repo: recordedRepos,
        outcome: "failed",
        detail: msg,
        pod: podFromRecord(record),
      });
    }
    return out;
  };
  const rows = await mapBounded(found, concurrency, async (d) => {
    const started = deps.now().getTime();
    const out = await syncOne(d);
    const seconds = Math.max(
      0,
      Math.round((deps.now().getTime() - started) / 1000),
    );
    for (const row of out) row.seconds = seconds;
    return out;
  });
  const items: FleetSyncItem[] = rows.flat();
  return items;
}

/**
 * A pod whose owner every entry definitively denies: the first run that sees it writes
 * `membership: { state: "unauthorised", since }` into the record, every later run reports the
 * age ("unauthorised for 9 days"), and with `sync.offboard: teardown` the pod is removed once
 * `sync.offboardAfterDays` have passed. Without it the pod is never touched: offboarding stays an
 * admin's explicit act unless the fleet's owner opted in.
 */
async function offboardingRow(c: {
  record: PodRecord;
  user: string;
  repo: string;
  verdict: string;
  read: FleetRead;
  target: SshTarget;
  opened: Awaited<ReturnType<typeof openHostStack>>;
  deps: ContainerDeps;
}): Promise<FleetSyncItem> {
  const { record, user, repo, verdict, read, target, opened, deps } = c;
  const spec = read.host.spec;
  const now = deps.now();
  const sync = read.fleet.sync;
  const offboard = sync.offboard ?? "close";
  const after = sync.offboardAfterDays ?? DEFAULT_OFFBOARD_AFTER_DAYS;
  const { state, since } = membershipOf(record);
  const row = (
    outcome: FleetSyncOutcome,
    detail: string,
    pod: FleetSyncPod = podFromRecord(record),
  ): FleetSyncItem => ({
    project: record.project,
    user,
    repo,
    outcome,
    detail,
    pod,
  });

  // The pod is CLOSED (every container stopped, nothing removed) unless the fleet asked only
  // for a report: the first run that sees the denial and every run after it.
  const close = async (): Promise<string | undefined> => {
    try {
      await deps.ssh.run(
        target,
        podCloseScript({
          paths: podPaths(spec, record.project),
          project: record.project,
        }),
        { log: deps.log },
      );
      return undefined;
    } catch (e) {
      const w = `pod ${record.project}: ${user} is unauthorised but the pod could not be closed (${(e as Error).message})`;
      deps.log(`::warning::${w}`);
      return w;
    }
  };

  if (state === "active") {
    // First sight: write it down, so the report has an age and a teardown has a clock.
    const seen = membershipEffects(state, "unauthorised", { offboard });
    const stamp = now.toISOString();
    if (seen.effects.includes("record-since")) {
      try {
        await deps.ssh.run(
          target,
          podRecordPatchScript({
            paths: podPaths(spec, record.project),
            patch: { membership: { state: "unauthorised", since: stamp } },
          }),
          { log: deps.log },
        );
      } catch (e) {
        deps.log(
          `::warning::pod ${record.project}: could not record that ${user} is unauthorised (${(e as Error).message}); it is recorded by the next run`,
        );
      }
    }
    const failed = seen.effects.includes("close-pod")
      ? await close()
      : undefined;
    if (failed) return row("failed", failed);
    return row(
      "skipped-unauthorised",
      `${verdict}; unauthorised since ${stamp.slice(0, 10)} (first seen in this run)${seen.effects.includes("close-pod") ? "; pod closed (its containers are stopped, nothing is removed)" : ""}`,
    );
  }

  const days = daysSince(since, now);
  const next = membershipEffects(state, "age_checked", {
    offboard,
    days,
    after,
  });
  if (next.effects.includes("teardown-pod")) {
    try {
      await teardownPodRecord({
        record,
        spec,
        target,
        secrets: opened.secrets,
        deps,
      });
      return row(
        "torn-down",
        `offboarded: ${user} has been unauthorised for ${days} day(s) (sync.offboardAfterDays: ${after}) — volumes kept unless a member opted out`,
        podFromRecord(record),
      );
    } catch (e) {
      return row("failed", (e as Error).message);
    }
  }
  const failedClose = next.effects.includes("close-pod")
    ? await close()
    : undefined;
  if (failedClose) return row("failed", failedClose);
  return row(
    "skipped-unauthorised",
    `${verdict}; unauthorised for ${days} day${days === 1 ? "" : "s"} (since ${(since ?? "").slice(0, 10)})${next.effects.includes("close-pod") ? "; pod closed" : ""}${offboard === "teardown" ? `; torn down after ${after} days` : ""}`,
  );
}

/** A pod row's members and selection AS RECORDED — what a row shows when nothing was converged. */
function podFromRecord(record: PodRecord): FleetSyncPod {
  const members: FleetSyncPodMember[] = [];
  for (const m of record.repos ?? []) {
    if (m.kind === "container")
      members.push({
        kind: "container",
        slug: m.slug,
        service: m.service,
        sshPort: m.sshPort,
        sha: m.fleet?.sha ?? "",
      });
    else
      members.push({
        kind: "workspace",
        slug: m.slug,
        name: m.name,
        sha: m.fleet?.sha ?? "",
      });
  }
  return { members, selected: record.selected, warnings: [] };
}

/**
 * After a converge dropped members (`--remove-orphans` took their
 * containers): under the pod's flock, each departed member's directory
 * (its manifest, env and 0600 reserved set) and pre-rendered routes go,
 * and its volumes ONLY when its recorded policy was `preserveVolumes:
 * false` — the same fixed key list and `|| true` a teardown uses. Never
 * a `down`, never `-v`.
 */
export function departedMembersScript(c: {
  paths: PodPaths;
  project: string;
  departed: { service: string; preserveVolumes: boolean }[];
  /** The services the pod holds now: any other member directory on the host is a leftover and goes too. */
  keep: readonly string[];
}): string {
  const { paths, project } = c;
  const q = shellQuote;
  const lines = [
    `set -euo pipefail`,
    `exec 9>${q(paths.lock)}`,
    `if ! flock -w 600 9; then`,
    `  echo "::error::another orchestrator container verb holds the lock for this project (fleet-sync waited 600s)" >&2`,
    `  exit 1`,
    `fi`,
  ];
  for (const m of c.departed) {
    lines.push(`# departed member ${m.service}`);
    if (!m.preserveVolumes)
      lines.push(
        `for k in ${MEMBER_VOLUME_KEYS.join(" ")}; do`,
        `  docker volume rm ${q(`${project}_${m.service}-`)}"$k" >/dev/null 2>&1 && echo "removed volume ${project}_${m.service}-$k" || true`,
        `done`,
      );
    lines.push(
      `rm -rf ${q(paths.member(m.service).dir)}`,
      `rm -f ${q(paths.member(m.service).routes)}`,
    );
  }
  // What an earlier run left: it was cut off after the converge (the record that named the member is
  // already rewritten), so the host's own member directories are the list, each with the volume policy its
  // manifest recorded. Never without the members that stay: an empty list sweeps nothing.
  if (c.keep.length)
    lines.push(
      `# members the pod no longer holds`,
      `KEEP=${q(` ${c.keep.join(" ")} `)}`,
      `for m in ${q(paths.dir)}/*/manifest.json; do`,
      `  [ -f "$m" ] || continue`,
      `  svc=$(basename "$(dirname "$m")")`,
      `  case "$KEEP" in *" $svc "*) continue;; esac`,
      `  if [ "$(jq -r 'if .teardown.preserveVolumes == false then "false" else "true" end' "$m" 2>/dev/null || echo true)" = false ]; then`,
      `    for k in ${MEMBER_VOLUME_KEYS.join(" ")}; do`,
      `      docker volume rm ${q(`${project}_`)}"$svc-$k" >/dev/null 2>&1 && echo "removed volume ${project}_$svc-$k" || true`,
      `    done`,
      `  fi`,
      `  echo "swept member $svc"`,
      `  rm -rf "$(dirname "$m")"`,
      `  rm -f ${q(paths.routesDir)}/"$svc.yml"`,
      `done`,
    );
  return `${lines.join("\n")}\n`;
}

/**
 * A pod with nothing left to hold, torn down from its RECORD: the whole-pod
 * teardown script (volumes per each member's on-host manifest, exactly as
 * `teardownPod`), the tagged union the record's members held, the one
 * device. The host's own secrets (DNS token, the Tailscale client) are
 * what `openHostStack` already resolved.
 */
async function teardownPodRecord(c: {
  record: PodRecord;
  spec: HostSpec;
  target: SshTarget;
  secrets: Record<string, string>;
  deps: ContainerDeps;
  /** The record is a teardown the discovery saw half done (it may have moved on since): see `podTeardownScript`. */
  finishing?: boolean;
}): Promise<{ skipped?: string }> {
  const { record, spec, target, secrets, deps } = c;
  const paths = podPaths(spec, record.project);
  deps.log(
    `teardown: pod ${record.project} (${record.repos
      .filter((r) => r.kind === "container")
      .map((r) => r.service)
      .join(", ")}; volumes kept unless a member opted out)`,
  );
  // The script reads the record under the pod's flock and prints it: the
  // names to remove are the host's, not the discovery's snapshot.
  const printed = await deps.ssh.run(
    target,
    podTeardownScript({
      paths,
      project: record.project,
      removeVolumes: false,
      hostnames: recordHostnames(record),
      onlyIfTearingDown: c.finishing === true,
    }),
    { log: deps.log },
  );
  // The discovery's snapshot was minutes old: the pod was torn down and provisioned again meanwhile.
  const skipped = /^pod-teardown-skipped=(.*)$/m.exec(printed)?.[1];
  if (skipped !== undefined) {
    deps.log(`teardown: pod ${record.project} left alone — ${skipped}`);
    return { skipped };
  }
  const held = parsePodState(printed);
  const hostnames = recordHostnames(
    held.record && isPodRecord(held.record) ? held.record : record,
  );
  if (record.pod?.hostname && !hostnames.includes(record.pod.hostname))
    hostnames.unshift(record.pod.hostname);
  if (hostnames.length)
    await removeContainerDns({
      spec,
      pod: { project: record.project, zone: spec.dns.zones[0]!, hostnames },
      secrets,
      fetch: deps.fetch,
      log: deps.log,
      deps,
    });
  const ts = tailscaleClient(spec, secrets, deps.fetch);
  // The device by its recorded id even when the record holds no hostname: the name falls back to
  // the project, which is what a pod's device is called, and the id is what removes it.
  const heldRecord =
    held.record && isPodRecord(held.record) ? held.record : record;
  const device =
    record.pod?.tailscaleHostname ??
    heldRecord.pod?.tailscaleHostname ??
    (heldRecord.pod?.tailscaleDeviceId || record.pod?.tailscaleDeviceId
      ? record.project
      : undefined);
  if (ts && device) {
    let problem: string | undefined;
    try {
      const r = await removePodDevices({
        spec,
        target,
        tailscale: ts,
        project: record.project,
        hostname: device,
        record: heldRecord,
        deps,
      });
      if (r.failed.length)
        problem = `${r.failed.length} tailnet device(s) could not be removed`;
    } catch (e) {
      problem = `tailnet device removal failed (${(e as Error).message})`;
    }
    if (problem) {
      // The record stays, marked `tearing-down`: the next sync finishes it.
      deps.log(`::warning::${problem}`);
      throw new Error(`${problem}; the record for ${device} remains`);
    }
  }
  // The names and the device are gone: the record, marked by the script, goes last.
  await deps.ssh.run(target, podTeardownFinishScript({ paths }), {
    log: deps.log,
  });
  return {};
}

export class FleetSyncError extends Error {
  readonly result: FleetSyncResult;

  constructor(result: FleetSyncResult) {
    super(
      `fleet sync: ${result.items.filter((i) => i.outcome === "failed").length} container(s) failed — see the summary`,
    );
    this.result = result;

    this.name = "FleetSyncError";
  }
}

async function readHostManifest(
  target: SshTarget,
  spec: HostSpec,
  project: string,
  deps: ContainerDeps,
): Promise<ResolvedManifest> {
  const p = `${hostDir(spec)}/containers/${project}/manifest.json`;
  const text = await deps.ssh.run(target, `cat ${shellQuote(p)}`);
  try {
    return JSON.parse(text) as ResolvedManifest;
  } catch {
    throw new Error(
      `${project}: ${p} is not a resolved manifest; tear it down by hand (\`hq container teardown --user ${"<login>"}\`)`,
    );
  }
}

/** One pod member as the summary's members column shows it: `service:sshPort@sha7`, or `name (workspace)`. */
function renderPodMemberCell(m: FleetSyncPodMember): string {
  const sha = m.sha ? `@${m.sha.slice(0, 7)}` : "";
  return m.kind === "container"
    ? `\`${m.service}:${m.sshPort}${sha}\``
    : `\`${m.name}\` (workspace)${sha}`;
}

/**
 * The job summary. A pod-less fleet renders the five common columns exactly as
 * before; when any row is a POD the table gains a Members
 * column — one line per member, `service:sshPort@sha`, workspaces marked
 * `(workspace)` — and a Selected column, with `—` on the rows of no pod.
 */
function renderFleetSummary(
  host: string,
  fleet: string,
  items: FleetSyncItem[],
  disk: DiskReport,
  floor: number | undefined,
): string {
  const pods = items.some((i) => i.pod !== undefined);
  const lines = [
    `## Fleet sync — ${host}`,
    "",
    `Fleet: \`${fleet}\``,
    "",
    ...(pods && disk.freeGib !== undefined
      ? [
          `Disk: ${disk.freeGib} GiB free${floor !== undefined ? ` (\`pods.minFreeGib\`: ${floor})` : ""}`,
          "",
        ]
      : []),
    ...(pods
      ? [
          "| Pod | Developer | Repo | Members | Selected | Outcome | Detail | Time | Disk |",
          "|---|---|---|---|---|---|---|---|---|",
        ]
      : [
          "| Container | Developer | Repo | Outcome | Detail |",
          "|---|---|---|---|---|",
        ]),
  ];
  const cell = (s: string) => s.replace(/\|/g, "\\|");
  for (const i of items) {
    // A pod's detail carries its warnings; the detail cell keeps its width.
    const detail =
      cell(i.detail).slice(0, pods ? 400 : 200) +
      (i.idleDays === undefined ? "" : `; ${cell(idleNote(i.idleDays))}`);
    if (!pods) {
      lines.push(
        `| \`${i.project}\` | ${i.user || "—"} | ${i.repo} | ${i.outcome} | ${detail} |`,
      );
      continue;
    }
    const members = i.pod?.members.length
      ? i.pod.members.map(renderPodMemberCell).join("<br>")
      : "—";
    const selected = i.pod?.selected ? `\`${i.pod.selected}\`` : "—";
    lines.push(
      `| \`${i.project}\` | ${i.user || "—"} | ${cell(i.repo)} | ${members} | ${selected} | ${i.outcome} | ${detail} | ${i.seconds === undefined ? "—" : `${i.seconds}s`} | ${i.diskMib === undefined ? "—" : renderMib(i.diskMib)} |`,
    );
  }
  if (!items.length)
    lines.push("| — | — | — | — | no containers on the host |");
  return `${lines.join("\n")}\n`;
}
