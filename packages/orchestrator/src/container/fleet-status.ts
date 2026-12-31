import * as fs from "node:fs";
import * as path from "node:path";
import type { HostSpec } from "../schema/host.ts";
import {
  assignSshPorts,
  isWorkspaceEntry,
  normaliseRepoUrl,
} from "../schema/fleet.ts";
import { hostDir } from "../host/layout.ts";
import { openHostStack, targetFromOutputs } from "../host/stack.ts";
import { resolveSshTarget } from "../host/ssh-target.ts";
import { shellQuote } from "../host/converge.ts";
import { parseFleetText, readFleetFile } from "../fleet/read.ts";
import {
  renderDiscoveryLine,
  type DiscoveryRuleReport,
} from "../fleet/discover.ts";
import type { ContainerDeps } from "./deps.ts";
import { fetchTextVia, parseDiscovery, type Discovered } from "./fleet-sync.ts";
import { isPodRecord, type PodRecord } from "./pod-record.ts";
import { renderDrift, type FleetStatusDrift } from "./fleet-drift.ts";

/**
 * `orchestrator fleet status`: every entry of the fleet on one screen — owner,
 * kind, the sha it resolves to, whether it was written or discovered, and,
 * from the pods' records on the host, how many pods hold it, at which sha and
 * when the host last converged them. It reads and never writes: GitHub is
 * only read (ref → sha, the listings of `discover` rules), the host is only
 * asked for its records, nothing is provisioned, synced or removed.
 *
 *   --offline     the fleet file alone: no GitHub, no host (a `discover` rule
 *                 is listed unexpanded)
 *   --no-records  GitHub but not the host
 *
 * "Last sync" is when a pod's record was last written — by `provision`,
 * `fleet sync` or `select`: the host keeps no separate sync log.
 */

type FleetStatusState =
  | "disabled"
  /** Discovered, not joined (`autoJoin: plan-only`): shown, never read or run. */
  | "pending"
  /** `--offline`: the ref was not resolved. */
  | "unresolved"
  /** The entry's read failed or its file does not resolve. */
  | "unreadable"
  /** Held by a pod record but no longer in the fleet read. */
  | "departed"
  /** Records consulted: no pod holds it yet. */
  | "not provisioned"
  /** Records consulted: some pod holds it at another sha than the fleet's. */
  | "behind"
  | "in sync"
  /** Records not consulted: the entry reads cleanly. */
  | "ok";

interface FleetStatusPods {
  holding: number;
  /** Pods whose recorded sha equals the sha the fleet resolves to. */
  current: number;
  users: string[];
}

export interface FleetStatusRow {
  slug: string;
  url: string;
  ref: string;
  /** The commit the ref resolves to; `""` when not resolved (`--offline`, pending, departed). */
  sha: string;
  kind: "container" | "workspace";
  enabled: boolean;
  owner?: string;
  source: "explicit" | "discovered";
  /** In the fleet's entries (read, run). A discovered repository a `plan-only` rule found is not. */
  joined: boolean;
  sshPort: number | null;
  state: FleetStatusState;
  /** Carried or held while its `discover` listing cannot be read. */
  unreachable?: true;
  pods?: FleetStatusPods;
  /** ISO time the newest record holding this entry was written. */
  lastSync?: string;
  errors?: string[];
  /** The last drift result per stage, when `--drift-dir` was given (`fleet-drift.ts`). */
  drift?: FleetStatusDrift[];
}

export interface FleetStatusPod {
  project: string;
  user: string;
  members: number;
  selected: string | undefined;
  /** ISO time the record was last written. */
  syncedAt?: string;
}

export interface FleetStatus {
  fleet: string;
  host: string | null;
  offline: boolean;
  /** The host's pod records were consulted. */
  records: boolean;
  entries: FleetStatusRow[];
  discovery: DiscoveryRuleReport[];
  pods: FleetStatusPod[];
  warnings: string[];
}

export interface FleetStatusOptions {
  fleetPath: string;
  hostSpec?: { spec: HostSpec; source: string } | undefined;
  offline?: boolean | undefined;
  /** Consult the host's pod records (default: yes, unless offline). */
  records?: boolean | undefined;
}

/** Like `discoverScript`, plus the record file's modification time (`_syncedAt`, epoch seconds). */
export function statusScript(spec: HostSpec): string {
  const base = `${hostDir(spec)}/containers`;
  return `set -u
for d in ${shellQuote(base)}/*/; do
  [ -d "$d" ] || continue
  p=$(basename "$d")
  [ -f "$d/container.json" ] || continue
  m=$(stat -c %Y "$d/container.json" 2>/dev/null || echo 0)
  jq -c --arg m "$m" '. + {project: (.project // "'"$p"'"), _syncedAt: ($m | tonumber)}' "$d/container.json" 2>/dev/null || true
done
`;
}

const iso = (epoch: number | undefined): string | undefined =>
  epoch && epoch > 0 ? new Date(epoch * 1000).toISOString() : undefined;

function syncedAt(d: Discovered): number | undefined {
  const v = (d.record as unknown as { _syncedAt?: unknown } | undefined)
    ?._syncedAt;
  return typeof v === "number" ? v : undefined;
}

interface Held {
  slug: string;
  url: string;
  kind: "container" | "workspace";
  sha: string;
  user: string;
  syncedAt: number | undefined;
}

function heldBy(found: Discovered[]): Held[] {
  const out: Held[] = [];
  for (const d of found) {
    if (!d.record || !isPodRecord(d.record)) continue;
    const record: PodRecord = d.record;
    for (const m of record.repos ?? [])
      out.push({
        slug: m.slug,
        url: m.url,
        kind: m.kind,
        sha: m.fleet?.sha ?? "",
        user: record.user,
        syncedAt: syncedAt(d),
      });
  }
  return out;
}

function podsOf(found: Discovered[]): FleetStatusPod[] {
  const out: FleetStatusPod[] = [];
  for (const d of found) {
    if (!d.record || !isPodRecord(d.record)) continue;
    const at = iso(syncedAt(d));
    out.push({
      project: d.record.project,
      user: d.record.user,
      members: (d.record.repos ?? []).length,
      selected: d.record.selected || undefined,
      ...(at ? { syncedAt: at } : {}),
    });
  }
  return out.sort((a, b) => a.project.localeCompare(b.project));
}

/** Applies what the pods' records say to the rows. Pure. */
export function applyRecords(
  rows: FleetStatusRow[],
  found: Discovered[],
  discovery: readonly DiscoveryRuleReport[],
): { rows: FleetStatusRow[]; pods: FleetStatusPod[] } {
  const held = heldBy(found);
  const bySlug = new Map<string, Held[]>();
  for (const h of held) {
    const key = h.slug.toLowerCase();
    bySlug.set(key, [...(bySlug.get(key) ?? []), h]);
  }
  const out = rows.map((r) => {
    if (r.state === "pending" || r.state === "disabled") return r;
    const mine = bySlug.get(r.slug.toLowerCase()) ?? [];
    const current = mine.filter((h) => h.sha === r.sha).length;
    const last = Math.max(0, ...mine.map((h) => h.syncedAt ?? 0));
    const at = iso(last);
    const state: FleetStatusState =
      r.state === "unreadable"
        ? "unreadable"
        : mine.length === 0
          ? "not provisioned"
          : current === mine.length
            ? "in sync"
            : "behind";
    return {
      ...r,
      state,
      pods: {
        holding: mine.length,
        current,
        users: [...new Set(mine.map((h) => h.user))].sort(),
      },
      ...(at ? { lastSync: at } : {}),
    };
  });
  // Held by a pod, absent from the fleet's entries: a repository that left,
  // or one a failed listing cannot confirm.
  const listed = new Set(
    rows.filter((r) => r.joined).map((r) => r.slug.toLowerCase()),
  );
  const unreachableOrgs = new Set(
    discovery
      .filter((d) => d.status === "unreachable")
      .map((d) => d.org.toLowerCase()),
  );
  for (const [key, mine] of bySlug) {
    if (listed.has(key)) continue;
    const h = mine[0]!;
    const id = normaliseRepoUrl(h.url);
    const at = iso(Math.max(0, ...mine.map((x) => x.syncedAt ?? 0)));
    out.push({
      slug: h.slug,
      url: h.url,
      ref: "",
      sha: "",
      kind: h.kind,
      enabled: true,
      source: "discovered",
      joined: false,
      sshPort: null,
      state: "departed",
      ...(id && unreachableOrgs.has(id.owner.toLowerCase())
        ? { unreachable: true as const }
        : {}),
      pods: {
        holding: mine.length,
        current: 0,
        users: [...new Set(mine.map((x) => x.user))].sort(),
      },
      ...(at ? { lastSync: at } : {}),
    });
  }
  return { rows: out, pods: podsOf(found) };
}

/** Rows from the fleet file alone. */
function offlineRows(text: string, label: string): FleetStatus["entries"] {
  const parsed = parseFleetText(text, label);
  if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
  const ports = parsed.fleet.pod ? assignSshPorts(parsed.fleet) : undefined;
  return parsed.fleet.repos.map((r) => {
    const id = normaliseRepoUrl(r.url)!;
    return {
      slug: id.slug,
      url: id.url,
      ref: r.ref,
      sha: "",
      kind: isWorkspaceEntry(r) ? "workspace" : "container",
      enabled: r.enabled,
      ...(r.owner ? { owner: r.owner } : {}),
      source: "explicit" as const,
      joined: true,
      sshPort: ports?.get(id.slug) ?? null,
      state: r.enabled ? ("unresolved" as const) : ("disabled" as const),
    };
  });
}

export async function fleetStatus(
  opts: FleetStatusOptions,
  deps?: ContainerDeps,
): Promise<FleetStatus> {
  const fleetPath = path.resolve(opts.fleetPath);
  const offline = opts.offline === true;
  const warnings: string[] = [];
  if (offline || !deps) {
    const text = fs.readFileSync(fleetPath, "utf8");
    const parsed = parseFleetText(text, fleetPath);
    if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
    const n = parsed.fleet.discover?.length ?? 0;
    if (n)
      warnings.push(
        `${n} discover rule(s) not expanded (--offline): the repositories they list need GitHub`,
      );
    return {
      fleet: fleetPath,
      host: opts.hostSpec?.spec.id ?? null,
      offline: true,
      records: false,
      entries: offlineRows(text, fleetPath),
      discovery: [],
      pods: [],
      warnings,
    };
  }

  const read = await readFleetFile(fleetPath, {
    resolvers: { env: deps.env, fetchText: fetchTextVia(deps.fetch) },
    ...(opts.hostSpec ? { host: opts.hostSpec } : {}),
  });
  let rows: FleetStatusRow[] = [];
  for (const r of read.repos) {
    const dc = r.devcontainer;
    const unreadable = dc.status === "invalid";
    rows.push({
      slug: r.slug,
      url: r.url,
      ref: r.ref,
      sha: r.sha,
      kind: r.kind,
      enabled: true,
      ...(r.owner ? { owner: r.owner } : {}),
      source: r.source ?? "explicit",
      joined: true,
      sshPort: r.sshPort ?? null,
      state: unreadable ? "unreadable" : "ok",
      ...(r.retained ? { unreachable: true as const } : {}),
      ...(dc.status === "invalid" ? { errors: dc.errors } : {}),
    });
  }
  for (const slug of read.skipped) {
    const id = normaliseRepoUrl(slug)!;
    const entry = read.fleet.repos.find(
      (e) => normaliseRepoUrl(e.url)?.slug === slug,
    );
    rows.push({
      slug,
      url: id.url,
      ref: entry?.ref ?? "",
      sha: "",
      kind: entry && isWorkspaceEntry(entry) ? "workspace" : "container",
      enabled: false,
      ...(entry?.owner ? { owner: entry.owner } : {}),
      source: "explicit",
      joined: true,
      sshPort: null,
      state: "disabled",
    });
  }
  for (const d of read.discovery ?? [])
    for (const f of d.found)
      if (f.skipped === "pending")
        rows.push({
          slug: f.slug,
          url: f.url,
          ref: f.ref,
          sha: "",
          kind: "container",
          enabled: true,
          source: "discovered",
          joined: false,
          sshPort: null,
          state: "pending",
        });
  for (const d of read.discovery ?? [])
    if (d.status === "unreachable") warnings.push(renderDiscoveryLine(d));

  let pods: FleetStatusPod[] = [];
  const wantRecords = opts.records !== false;
  if (wantRecords) {
    const spec = read.host.spec;
    const opened = await openHostStack(spec, deps);
    const t = targetFromOutputs(spec, await opened.stack.outputs());
    const { target } = await resolveSshTarget(spec, deps, opened.secrets, t);
    const found = parseDiscovery(
      await deps.ssh.run(target, statusScript(spec), { log: deps.log }),
    );
    ({ rows, pods } = applyRecords(rows, found, read.discovery ?? []));
  }
  return {
    fleet: fleetPath,
    host: read.host.spec.id,
    offline: false,
    records: wantRecords,
    entries: rows,
    discovery: read.discovery ?? [],
    pods,
    warnings,
  };
}

/** The table `orchestrator fleet status` prints; entries are grouped by owner (unowned last), file order inside a group. */
export function renderFleetStatus(s: FleetStatus): string {
  const lines: string[] = [];
  lines.push(
    `fleet ${s.fleet}${s.host ? ` (host ${s.host})` : ""}: ${s.entries.length} entr${s.entries.length === 1 ? "y" : "ies"}${s.offline ? " — offline: refs and pods not consulted" : s.records ? `, ${s.pods.length} pod(s)` : " — pod records not consulted"}`,
  );
  const owners = [
    ...new Set(s.entries.filter((e) => e.owner).map((e) => e.owner!)),
  ].sort();
  const groups: (string | undefined)[] = [...owners, undefined];
  for (const g of groups) {
    const rows = s.entries.filter((e) => e.owner === g);
    if (rows.length === 0) continue;
    if (owners.length) lines.push("", g ? `owner ${g}` : "no owner");
    for (const e of rows) {
      const bits = [
        `${e.slug}@${e.ref || "-"}${e.sha ? ` → ${e.sha.slice(0, 7)}` : ""}`,
        e.kind === "workspace" ? "workspace" : "container",
        e.source,
        e.sshPort !== null ? `ssh :${e.sshPort}` : undefined,
        e.state,
        e.unreachable ? "UNREACHABLE listing" : undefined,
        e.pods
          ? `${e.pods.current}/${e.pods.holding} pod(s) current`
          : undefined,
        e.lastSync ? `last sync ${e.lastSync}` : undefined,
        e.drift?.length ? renderDrift(e.drift) : undefined,
      ].filter((x): x is string => x !== undefined);
      lines.push(`  ${bits.join(" · ")}`);
      for (const err of e.errors ?? []) lines.push(`      ${err}`);
    }
  }
  for (const d of s.discovery) lines.push("", renderDiscoveryLine(d));
  for (const w of s.warnings)
    if (!s.discovery.length) lines.push("", `warning: ${w}`);
  return lines.join("\n").replace(/^\n+/, "");
}
