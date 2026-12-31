import { loadComposeFiles } from "../devcontainer/compose.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import { dnsProvider } from "../providers/dns/index.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import type { ResolvedManifest } from "../schema/resolved.ts";
import { isExistingUpstash, type HostSpec } from "../schema/host.ts";
import {
  parseHostRef,
  resolveHostRef,
  type HostRefResolvers,
} from "../fleet/host-ref.ts";
import {
  assignSshPorts,
  detectFileKind,
  isIsolatedEntry,
  isWorkspaceEntry,
  memberName,
  normaliseRepoUrl,
  podFleetWarnings,
  POD_FRONT_DOOR_PORT,
  type Fleet,
  type FleetPod,
} from "../schema/fleet.ts";
import {
  parseFleetText,
  readFleet,
  type FindLocalCheckout,
  type FleetRead,
  type FleetRepoResolved,
} from "../fleet/read.ts";
import {
  entryDir,
  headSha,
  hqRelative,
  hqAt,
  isCheckout,
} from "../fleet/hq.ts";
import { resolveLayout } from "../fleet/layout.ts";
import { declaredHostnames } from "../fleet/parse-devcontainer.ts";
import {
  fleetHostNames,
  fleetOneHost,
  fleetView,
  isMultiHost,
} from "../fleet/placement.ts";
import {
  renderDiscoveryLine,
  type DiscoveryRuleReport,
} from "../fleet/discover.ts";
import { renderTemplate } from "../schema/template.ts";
import {
  isDevcontainerPath,
  readDevcontainer,
  type ReadDevcontainerOptions,
} from "../devcontainer/read.ts";
import { repositoryOf } from "../devcontainer/repository.ts";
import type { ImageBuild } from "../devcontainer/ordinary.ts";
import {
  checkHostRequirements,
  sumPod,
  type HostRequirements,
} from "../schema/host-requirements.ts";
import { gatewayFleetWarnings } from "../host/gateway.ts";
import {
  clusterFleetProblems,
  gatewayIdentityFleetProblems,
} from "../schema/gateway-config.ts";
import { gatewayTunnelProblems } from "../host/gateway-tunnel.ts";
import {
  experimentalFleetNotes,
  experimentalHostNotes,
} from "./experimental.ts";
import { tailnetPolicyWarnings } from "../setup/tailnet-policy.ts";
import { ungatedPorts, ungatedPortsMessage } from "../container/routes.ts";
import { ISOLATED_MEMBERS_MAX } from "../container/egress.ts";
import {
  localHostFleetWarnings,
  localHostLimitErrors,
} from "../container/admission.ts";
import {
  POD_RESERVED_SERVICE_NAMES,
  POD_ROOT_FILE_NAMES,
  podWorkspacePath,
} from "../plan/plan.ts";
import { FLEET_FILE } from "../fleet/fleet-file.ts";
import { isLoopbackName } from "../schema/origin.ts";
import { isMachineImage } from "../schema/safe.ts";
import { ISOLATED_CACHE_REFUSAL } from "../schema/cache.ts";

/**
 * `orchestrator validate` — the whole thing, in one call, so the CLI, the reusable
 * workflow's preflight step and the tests all run the SAME checks.
 *
 * Three layers, in order, each only if the previous passed:
 *   1. the devcontainer reader — standard fields, templates, keyset;
 *   2. the host spec behind `host.ref` (`host-ref.ts`) — shape;
 *   3. the CROSS-CHECKS below — the refusals that need both files.
 *
 * Errors fail the run. Warnings do not: they are the cases where the config
 * is legal but probably not what the author meant, and refusing would make
 * a Tailscale-only host (`ingress: none`) unable to declare a port at all.
 */
export interface ValidationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /**
   * Plain notes that change nothing: a key the spec uses that has never run on real infrastructure
   * (`experimental.ts`). Set by `validateFile`; never counted as a warning.
   */
  notes?: string[];
  manifest?: ResolvedManifest;
  host?: HostSpec;
  hostSource?: string;
  /** The zone the container's hostnames render under (after defaulting). */
  zone?: string;
}

export interface ValidateOptions {
  /** Override `host.ref` (the workflow's `host` input names a host; the manifest's ref is the default). */
  hostRef?: string;
  /**
   * An ALREADY-LOADED host spec (`--host <id>` → `hosts/<id>.yml` under
   * FACTORY_ROOT, or a path to a .yml — the forms every verb accepts).
   * Wins over `hostRef` and the manifest's ref: no resolution runs, only the
   * cross-checks. `hostSource` is what the report says it came from.
   */
  hostSpec?: { spec: HostSpec; source: string };
  /** When true, `repo:`/`stack:` refs are NOT fetched; host checks are skipped with a warning. */
  offline?: boolean;
  /**
   * A fleet file only: read every repository from its checkout NEXT to the
   * fleet file (`../<name>` unless the layout says another place, fleet/hq.ts) instead of from GitHub at its ref
   * — the check for a change that spans repositories and is not pushed yet.
   */
  siblings?: boolean;
  /** `--workspace-root`, with `--siblings`: where the checkouts are for this run (`fleet/layout.ts`). */
  workspaceRoot?: string;
  resolvers?: HostRefResolvers;
  /**
   * devcontainer.json only: what the file cannot carry — the fleet entry's
   * `access` block and repo identity.
   */
  access?: ReadDevcontainerOptions["access"];
  repo?: ReadDevcontainerOptions["repo"];
}

/** The cross-file refusals. Pure, so the tests can feed it hand-built pairs. */
export function crossCheck(
  manifest: ResolvedManifest,
  host: HostSpec,
): { errors: string[]; warnings: string[]; zone: string } {
  const errors: string[] = [];
  const warnings: string[] = [];

  // hostnames.zone must be one the host can write. A
  // zone outside dns.zones[] is a record the DNS provider would refuse — or,
  // worse, write into a zone the token happens to reach.
  const zone = manifest.hostnames.zone ?? host.dns.zones[0]!;
  if (!host.dns.zones.includes(zone)) {
    errors.push(
      `hostnames.zone: \`${zone}\` is not one of host \`${host.id}\`'s dns.zones [${host.dns.zones.join(", ")}]`,
    );
  }

  // ingress: none + public ports → warning. Legal (Tailscale-only hosts
  // still run the services), but every `public: true` is a hostname nobody
  // can reach.
  // A loopback zone is served on this machine by design: nobody else is meant to reach it.
  if (host.ingress.provider === "none" && !isLoopbackName(zone)) {
    const pub = manifest.ports.filter((p) => p.public).map((p) => p.name);
    if (pub.length)
      warnings.push(
        `ports [${pub.join(", ")}] are \`public: true\` but host \`${host.id}\` has \`ingress.provider: none\` — they will be reachable only ${usesPrivateNetwork(host) ? `over ${host.access.provider}` : "through the engine (no ingress and no private network)"}`,
      );
  }

  // Mosh over the tailnet needs no firewall rule (the default);
  // only a host reached on its public address needs the range.
  if (
    manifest.features.mosh &&
    host.machine.firewall.mosh === false &&
    !usesPrivateNetwork(host)
  ) {
    warnings.push(
      `features.mosh is on but host \`${host.id}\` has \`machine.firewall.mosh: false\` and \`access.provider: ${host.access.provider}\` — mosh has no public port to connect to`,
    );
  }

  if (manifest.access.tailscale && !usesPrivateNetwork(host)) {
    warnings.push(
      `access.tailscale is set but host \`${host.id}\` uses \`access.provider: ${host.access.provider}\` — the block is ignored`,
    );
  }

  // A create-form Upstash entry is created by `host up` with the Upstash
  // MANAGEMENT credential — a key the owner must hold beyond the database's
  // own REST token. Whether the secrets provider actually has it cannot be
  // known offline (the blob lives in a stack file this check never opens),
  // so this is a warning naming the two names and the alternative, not a
  // refusal; a provision that needs them fails by name at resolve time.
  for (const db of host.resources.upstash) {
    if (isExistingUpstash(db)) continue;
    warnings.push(
      `resources.upstash[${db.name}] on host \`${host.id}\` is the CREATE form: \`host up\` needs the Upstash management credential ${db.credentialsFrom.email} / ${db.credentialsFrom.apiKey} in the secrets provider (not verifiable offline). A database you already run is \`existing: { restUrlFrom, restTokenFrom }\` and needs no management key`,
    );
  }

  // Manifest resources must be PROVIDED by the host: `container provision`
  // refuses a name the host spec lacks (container/resources.ts), but only
  // at provision time, on the runner. Say it here, where the two files are
  // side by side. A warning, not an error: the host a caller provisions
  // against may be pinned at another ref than the one validated here.
  for (const r of manifest.resources.r2)
    if (!host.resources.r2.some((b) => b.name === r.name))
      warnings.push(
        `resources.r2[${r.name}]: host \`${host.id}\` provides no r2 bucket named \`${r.name}\` — \`container provision\` will refuse this manifest against it`,
      );
  for (const r of manifest.resources.upstash)
    if (!host.resources.upstash.some((db) => db.name === r.name))
      warnings.push(
        `resources.upstash[${r.name}]: host \`${host.id}\` provides no upstash database named \`${r.name}\` — \`container provision\` will refuse this manifest against it`,
      );

  // An image under `localhost/` is built on the machine and never pulled: no token to ask for.
  if (
    manifest.image.ref &&
    !isMachineImage(manifest.image.ref) &&
    !manifest.image.pull &&
    !host.image?.pull
  ) {
    warnings.push(
      `image.ref \`${manifest.image.ref}\` has no pull token (manifest \`image.pull\` or host \`image.pull\`) — fine only if the image is public`,
    );
  }

  return { errors, warnings, zone };
}

export async function validateContainerFile(
  containerPath: string,
  opts: ValidateOptions = {},
): Promise<ValidationReport> {
  const abs = path.resolve(containerPath);
  if (!isDevcontainerPath(abs)) {
    return {
      ok: false,
      errors: [
        `${abs} is not a devcontainer.json file; repo configuration must use the standard .devcontainer/devcontainer.json format`,
      ],
      warnings: [],
    };
  }
  let text: string;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (e) {
    return {
      ok: false,
      errors: [`cannot read ${abs}: ${(e as Error).message}`],
      warnings: [],
    };
  }
  return validateDevcontainerText(text, {
    ...opts,
    baseDir: path.dirname(abs),
    label: abs,
  });
}

/**
 * Layers 2 and 3 for the devcontainer reader: resolve the host (an
 * already-loaded spec, `--host <ref>`, or the caller's host reference) and run the
 * cross-checks. `extraCross` lets the devcontainer reader add the one
 * check only it has (`hostRequirements`) without a second copy of the
 * resolution logic.
 */
async function finishWithHost(
  manifest: ResolvedManifest,
  warnings: string[],
  opts: ValidateOptions & { baseDir: string; label: string },
  extraCross?: (host: HostSpec) => { errors: string[]; warnings: string[] },
): Promise<ValidationReport> {
  const finish = (host: HostSpec, source: string): ValidationReport => {
    const cross = crossCheck(manifest, host);
    const extra = extraCross?.(host) ?? { errors: [], warnings: [] };
    warnings.push(...cross.warnings, ...extra.warnings);
    const errors = [...cross.errors, ...extra.errors];
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      manifest,
      host,
      hostSource: source,
      zone: cross.zone,
    };
  };

  if (opts.hostSpec) return finish(opts.hostSpec.spec, opts.hostSpec.source);

  const ref = opts.hostRef ?? manifest.host.ref;
  let parsedRef;
  try {
    parsedRef = parseHostRef(ref);
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings, manifest };
  }
  if (opts.offline && parsedRef.kind !== "file") {
    warnings.push(
      `host.ref \`${ref}\` needs the network; host cross-checks skipped (--offline)`,
    );
    return { ok: true, errors: [], warnings, manifest };
  }

  let resolved;
  try {
    resolved = await resolveHostRef(ref, {
      baseDir: opts.baseDir,
      ...(opts.resolvers ? { resolvers: opts.resolvers } : {}),
    });
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings, manifest };
  }
  return finish(resolved.spec, resolved.source);
}

// ── devcontainer.json ────────────────────────────────────────

/**
 * The host for a devcontainer.json comes from the CALLER, never the file:
 * `--host <ref>` verbatim, or the id/path form already loaded — in which
 * case the resolved manifest's `host.ref` (a required string in the frozen
 * contract, and informational once the spec is in hand) is `./hosts/<id>.yml`.
 */
function devcontainerHostRef(opts: ValidateOptions): string | undefined {
  if (opts.hostRef) return opts.hostRef;
  if (opts.hostSpec) return `./hosts/${opts.hostSpec.spec.id}.yml`;
  return undefined;
}

export async function validateDevcontainerText(
  source: string | Record<string, unknown>,
  opts: ValidateOptions & { baseDir: string; label: string },
): Promise<ValidationReport> {
  const read = readDevcontainer(source, {
    label: opts.label,
    hostRef: devcontainerHostRef(opts),
    ...(opts.access !== undefined ? { access: opts.access } : {}),
    ...(opts.repo !== undefined
      ? { repo: opts.repo }
      : typeof source === "string" && isDevcontainerPath(opts.label)
        ? { repo: repositoryOf(opts.label, source) }
        : {}),
    ...(typeof source === "string"
      ? { path: opts.label, files: await loadComposeFiles(source, opts.label) }
      : {}),
    imageNamespace: opts.hostSpec?.spec.image?.namespace,
  });
  if (!read.ok)
    return { ok: false, errors: read.errors, warnings: read.warnings };
  const req = read.hostRequirements;
  const report = await finishWithHost(
    read.manifest,
    [...read.warnings],
    opts,
    req ? (host) => checkHostRequirements(req, host) : undefined,
  );
  return read.builds
    ? { ...report, notes: [builtImageNote(read.builds)] }
    : report;
}

/** What `validate` says of a file whose image is still to be built. */
function builtImageNote(b: ImageBuild): string {
  return `it runs \`${b.ref}\`, which \`hq devcontainer build\` makes: ${b.reasons.join("; ")}`;
}

// ── the fleet file (version: 1) ──────────────────────────────────────────

const pick = (id: { url: string; slug: string }) => ({
  url: id.url,
  slug: id.slug,
});

/** One row of the fleet report — the `--json` shape the workflow reads. */
interface FleetRepoRow {
  url: string;
  slug: string;
  ref: string;
  sha: string;
  /** `null` for a workspace entry (it has no file). */
  devcontainerPath: string | null;
  /** A container member or a workspace clone. */
  kind: "container" | "workspace";
  /** The member's sshd port in the developer's pod; `null` for a workspace or a single-container fleet. */
  sshPort: number | null;
  /** The entry's `owner` (a team slug), only when the fleet file names one. */
  owner?: string;
  /** `pod.isolated`: the member runs in its own network namespace (present only when true). */
  isolated?: true;
  /** Written in the fleet file, or expanded from a `discover` rule. */
  source: "explicit" | "discovered";
}

export interface FleetValidationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** As `ValidationReport.notes`: the images still to be built, and the experimental keys the fleet file and its hosts use. */
  notes?: string[];
  fleet?: Fleet;
  host?: HostSpec;
  hostSource?: string;
  /** A multi-host fleet: every host's spec by name (`host` is the first). */
  hosts?: Record<string, HostSpec>;
  /** Per enabled repo, once read: the ref, the sha it resolved to, the path that was found. Never the file text. */
  repos?: FleetRepoRow[];
  /** `enabled: false` entries, by slug. */
  skipped?: string[];
  /** The full read, for callers that go on to use the file text. */
  read?: FleetRead;
  /** What each `discover` rule found (online reads only), with the one-line summaries `validate`/`plan` print. */
  discovery?: DiscoveryRuleReport[];
}

/** The report rows for a fleet's enabled entries BEFORE any read (`--offline`): refs unresolved, ports assigned. */
function offlineRows(fleet: Fleet): FleetRepoRow[] {
  const ports = fleet.pod ? assignSshPorts(fleet) : undefined;
  return fleet.repos
    .filter((r) => r.enabled)
    .map((r) => {
      const id = normaliseRepoUrl(r.url)!;
      return {
        ...pick(id),
        ref: r.ref,
        sha: "",
        devcontainerPath: isWorkspaceEntry(r)
          ? null
          : (r.devcontainer as string),
        kind: isWorkspaceEntry(r) ? "workspace" : "container",
        sshPort: ports?.get(id.slug) ?? null,
        ...(r.owner ? { owner: r.owner } : {}),
        ...(isIsolatedEntry(r) && !isWorkspaceEntry(r)
          ? { isolated: true as const }
          : {}),
        source: "explicit" as const,
      };
    });
}

function readRow(r: FleetRepoResolved): FleetRepoRow {
  return {
    url: r.url,
    slug: r.slug,
    ref: r.ref,
    sha: r.sha,
    devcontainerPath: r.kind === "workspace" ? null : r.devcontainerPath,
    kind: r.kind,
    sshPort: r.sshPort ?? null,
    ...(r.owner ? { owner: r.owner } : {}),
    ...(r.isolated ? { isolated: true as const } : {}),
    source: r.source ?? "explicit",
  };
}

/**
 * Same options as the manifest path (`ValidateOptions`), same meanings:
 * `hostSpec` is an already-loaded spec that wins over everything, `hostRef`
 * overrides the file's `host:`, and `offline` makes NO GitHub call at all —
 * repos are listed unresolved with a warning, and a `repo:`/`stack:` host is
 * skipped with a warning.
 */
export async function validateFleetText(
  text: string,
  opts: ValidateOptions & { baseDir: string; label: string },
): Promise<FleetValidationReport> {
  const parsed = parseFleetText(text, opts.label);
  if (!parsed.fleet) return { ok: false, errors: parsed.errors, warnings: [] };
  const multi = parsed.fleet;
  // Several hosts: each host is validated as the one-host fleet it is, and the
  // report says which host every line is about. An explicit host (`--host`) is
  // one host and ends the placement.
  if (isMultiHost(multi) && !opts.hostSpec && !opts.hostRef) {
    const reports: FleetValidationReport[] = [];
    const hosts: Record<string, HostSpec> = {};
    for (const name of fleetHostNames(multi)) {
      const r = await validateFleetParsed(fleetView(multi, name), opts);
      reports.push(r);
      if (r.host) hosts[name] = r.host;
    }
    const first = reports[0]!;
    const named = (r: FleetValidationReport, i: number, list: string[]) =>
      list.map((l) => `host ${fleetHostNames(multi)[i]}: ${l}`);
    const shared = [
      ...sharedWildcardZones(hosts),
      ...clusterFleetProblems(hosts),
      ...gatewayIdentityFleetProblems(hosts),
      ...gatewayTunnelProblems(hosts),
    ];
    return {
      ...first,
      ok: reports.every((r) => r.ok) && shared.length === 0,
      errors: [...reports.flatMap((r, i) => named(r, i, r.errors)), ...shared],
      warnings: reports.flatMap((r, i) => named(r, i, r.warnings)),
      notes: reports.flatMap((r, i) => named(r, i, r.notes ?? [])),
      fleet: multi,
      hosts,
    };
  }
  const single = isMultiHost(multi) ? fleetOneHost(multi) : multi;
  return validateFleetParsed(single, opts);
}

/**
 * Two hosts of one fleet may not both answer for a zone when one of them covers
 * it with a wildcard record (`podRecords: none`): the wildcard would send the
 * other host's pods to the wrong address. Per-name records are fine, each pod's
 * names are its own; a wildcard host needs a zone of its own.
 */
function sharedWildcardZones(hosts: Record<string, HostSpec>): string[] {
  const names = Object.keys(hosts);
  const out: string[] = [];
  for (const a of names) {
    const specA = hosts[a]!;
    if (dnsProvider(specA).podRecords(specA) !== "none") continue;
    for (const b of names) {
      if (b === a) continue;
      const specB = hosts[b]!;
      // Two wildcard hosts are one finding, not two.
      if (dnsProvider(specB).podRecords(specB) === "none" && b < a) continue;
      const clash = specA.dns.zones.filter((z) => specB.dns.zones.includes(z));
      if (clash.length)
        out.push(
          `hosts ${a} and ${b} both name zone ${clash.join(", ")}, and ${a} covers it with a wildcard record that would answer for ${b}'s pods: give each host a zone of its own`,
        );
    }
  }
  return out;
}

async function validateFleetParsed(
  parsedFleet: Fleet,
  opts: ValidateOptions & { baseDir: string; label: string },
): Promise<FleetValidationReport> {
  let fleet = parsedFleet;
  const warnings: string[] = [];
  if (opts.hostRef) {
    // The override is a ref STRING; the schema's own check is what refuses a
    // malformed one, so route it through the same parser rather than trust
    // a CLI flag more than the file.
    try {
      parseHostRef(opts.hostRef);
    } catch (e) {
      return { ok: false, errors: [(e as Error).message], warnings, fleet };
    }
    fleet = { ...fleet, host: opts.hostRef };
  }
  const enabled = fleet.repos.filter((r) => r.enabled);
  const skipped = fleet.repos
    .filter((r) => !r.enabled)
    .map((r) => normaliseRepoUrl(r.url)!.slug);
  // An HQ with no server yet: nothing to check the repositories against, and the file itself is sound.
  const noHost =
    fleet.host === undefined && fleet.hosts === undefined && !opts.hostSpec;
  if (noHost)
    warnings.push(
      `${opts.label} names no server yet (\`hq setup host\` makes one): what a host has to allow is checked once it does`,
    );
  if (opts.offline || noHost) {
    // Offline: no GitHub call at all, so no repo is READ — the report lists
    // what WOULD be read and says so. The host still resolves when it is a
    // file or inline; a network form is skipped like the manifest path does.
    if (opts.offline)
      warnings.push(
        `${enabled.length} repo(s) not fetched (--offline): refs unresolved, dev-container files unread`,
      );
    if (fleet.discover?.length)
      warnings.push(
        `${fleet.discover.length} discover rule(s) not expanded (--offline): the repositories they list need GitHub`,
      );
    // The fleet-file-only pod notes (per-entry `access.tailscale` in a pod
    // fleet) need no read, so both paths say them — the fleet file's
    // "zero warnings" must hold offline and online.
    warnings.push(...podFleetWarnings(fleet));
    let host: HostSpec | undefined;
    let hostSource: string | undefined;
    if (opts.hostSpec) {
      host = opts.hostSpec.spec;
      hostSource = opts.hostSpec.source;
    } else if (fleet.host === undefined) {
      // Said above, or a fleet of several hosts read as one.
    } else if (typeof fleet.host !== "string") {
      host = fleet.host;
      hostSource = `${opts.label} (inline host)`;
    } else {
      const kind = parseHostRef(fleet.host).kind;
      if (kind === "file") {
        try {
          const r = await resolveHostRef(fleet.host, {
            baseDir: opts.baseDir,
            ...(opts.resolvers ? { resolvers: opts.resolvers } : {}),
          });
          host = r.spec;
          hostSource = r.source;
        } catch (e) {
          return { ok: false, errors: [(e as Error).message], warnings, fleet };
        }
      } else {
        warnings.push(
          `host \`${fleet.host}\` needs the network; not resolved (--offline)`,
        );
      }
    }
    warnings.push(...gatewayFleetWarnings(fleet, host));
    if (host) warnings.push(...tailnetPolicyWarnings(host));
    if (host) warnings.push(...localHostFleetWarnings(host, fleet));
    return {
      ok: true,
      errors: [],
      warnings,
      fleet,
      ...(host ? { host } : {}),
      ...(hostSource ? { hostSource } : {}),
      repos: offlineRows(fleet),
      skipped,
    };
  }

  // `--siblings`: the same read and the same cross-checks, with each
  // repository's files taken from the directory next to the fleet file. A
  // `discover` rule lists repositories through GitHub, so it is not expanded.
  let local: FindLocalCheckout | undefined;
  if (opts.siblings) {
    if (fleet.discover?.length) {
      warnings.push(
        `${fleet.discover.length} discover rule(s) not expanded (--siblings): the repositories they list need GitHub`,
      );
      const { discover: _discover, ...listed } = fleet;
      fleet = listed;
    }
    const layout = resolveLayout(opts.baseDir, fleet.workspace, {
      flag: opts.workspaceRoot,
      env: opts.resolvers?.env ?? process.env,
    });
    if (layout.status === "invalid")
      return { ok: false, errors: layout.errors, warnings, fleet };
    const hq = hqAt(opts.baseDir, fleet.repos, undefined, layout.layout);
    local = (repo) => {
      const dir = entryDir(hq, repo);
      const present = isCheckout(dir);
      return {
        dir: present ? dir : null,
        label: hqRelative(hq.root, dir),
        sha: present ? headSha(dir) : "",
      };
    };
    for (const r of fleet.repos) {
      if (!r.enabled || !isWorkspaceEntry(r)) continue;
      const at = local(r);
      if (at.dir === null)
        warnings.push(
          `${normaliseRepoUrl(r.url)!.slug}: not checked out at ${at.label} (a workspace clone: it has no file to check)`,
        );
    }
  }

  let read: FleetRead;
  try {
    read = await readFleet(fleet, {
      baseDir: opts.baseDir,
      label: opts.label,
      ...(opts.resolvers ? { resolvers: opts.resolvers } : {}),
      ...(opts.hostSpec ? { host: opts.hostSpec } : {}),
      ...(local ? { local } : {}),
    });
  } catch (e) {
    return { ok: false, errors: [(e as Error).message], warnings, fleet };
  }
  // The same cross-file refusals a single manifest gets (zone in the host's
  // list, …), per resolved repo, plus what only a fleet can say: for a
  // single-container fleet, two entries whose templates render the SAME
  // name for a user mean a developer holds ONE of them on this host; for
  // a POD fleet, the one-namespace refusals (`podCrossCheck`).
  warnings.push(...podFleetWarnings(read.fleet));
  warnings.push(...gatewayFleetWarnings(read.fleet, read.host.spec));
  warnings.push(...tailnetPolicyWarnings(read.host.spec));
  warnings.push(...localHostFleetWarnings(read.host.spec, read.fleet));
  for (const d of read.discovery ?? [])
    if (d.status === "unreachable")
      warnings.push(
        `${renderDiscoveryLine(d)} (a failed listing never removes a member)`,
      );
  const errors = fleetCrossCheck(read, warnings);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    fleet,
    host: read.host.spec,
    hostSource: read.host.source,
    repos: read.repos.map(readRow),
    skipped: read.skipped,
    read,
    ...(read.discovery ? { discovery: read.discovery } : {}),
    notes: read.repos.flatMap((r) =>
      r.kind === "container" &&
      r.devcontainer.status === "resolved" &&
      r.devcontainer.builds
        ? [`${r.slug}: ${builtImageNote(r.devcontainer.builds)}`]
        : [],
    ),
  };
}

/** Pure, so the tests can feed it a hand-built read. Pushes warnings, returns errors. Routes on `read.pod`. */
export function fleetCrossCheck(read: FleetRead, warnings: string[]): string[] {
  if (read.pod) return podCrossCheck(read, read.pod, warnings);
  const errors: string[] = [];
  const host = read.host.spec;
  const seen = new Map<string, string>();
  for (const r of read.repos) {
    if (r.devcontainer.status !== "resolved") {
      // An unreadable or invalid entry is the fleet's error, by repo.
      errors.push(...r.devcontainer.errors);
      warnings.push(...r.devcontainer.warnings);
      continue;
    }
    const m = r.devcontainer.manifest;
    const cc = crossCheck(m, host);
    for (const e of cc.errors) errors.push(`${r.slug}: ${e}`);
    for (const w of cc.warnings) warnings.push(`${r.slug}: ${w}`);
    // A template with `{repo}` renders a different name per repo and cannot
    // collide across entries; only a repo-less template (`dev-{user}`) can.
    const key = `${m.hostnames.default}@${cc.zone}`;
    const other = m.hostnames.default.includes("{repo}")
      ? undefined
      : seen.get(key);
    if (other)
      warnings.push(
        `${r.slug}: hostnames.default \`${m.hostnames.default}\` is also ${other}'s — one developer holds ONE of these two on host \`${host.id}\` (one domain per developer); provisioning the second refuses until the first is torn down`,
      );
    else seen.set(key, r.slug);
  }
  return errors;
}

/**
 * The ports the pod's members all share besides their own: the front door
 * and the image-provided / sidecar services (`entrypoint.sh` binds Postgres
 * on 5432, the Redis sidecars 6379/8079, the object store 9000 — one
 * namespace, so one of each).
 *
 * 9001 was here too while the store was MinIO, whose console was a second
 * listener: the gateway that replaced it (pod/build.ts `S3_IMAGE`)
 * binds exactly one port, so 9001 is a developer's to use again. A reserved
 * port nothing binds is a refusal with no failure behind it.
 */
const POD_FIXED_PORTS: Readonly<Record<number, string>> = {
  [POD_FRONT_DOOR_PORT]: "the pod's front door (ssh)",
  5432: "the image's Postgres",
  6379: "the container-local Redis",
  8079: "the Redis REST proxy",
  9000: "the container-local object store",
};

/**
 * The pod refusals — one network namespace per
 * developer, so anything two members would both bind, or both be named,
 * is refused HERE rather than found as EADDRINUSE in a tmux window:
 *
 *   errors    two members with `services.postgres`, `services.redis` or
 *             `services.s3`; a declared port on a fixed port (the one
 *             `services.s3.public` names excepted); a public port NAME in
 *             two members (its hostname routes for every member at once);
 *             any declared port number (public, path-routed or private) in
 *             two members; a port equal to any member's `sshPort`; an
 *             `sshPort` on a fixed port; `repo.name` reserved (`net`, the
 *             sidecar suffixes), all-digit, or duplicated (workspace names
 *             included); a service named like a public port; a member
 *             whose file DECLARES `hostnames` different from the pod's;
 *             `pod.default` naming a workspace.
 *   warnings  `features.innerDocker` on a member of the shared namespace (no
 *             inner Docker there — one namespace, no nested runtime); the
 *             members' summed `hostRequirements` over the host.
 *
 * A member with `pod.isolated` has a network namespace of its own, so the
 * "one namespace" rules above do not bind it: its ports, its Postgres and its
 * fixed ports are its own (5432/6379 are free to it, inner Docker may run),
 * and only the names and the public hostnames, which Traefik answers for the
 * whole pod, stay unique. It also needs what its namespace is built on: the
 * egress proxy on (its only exit), and no `features.mosh` (no tailnet device).
 *
 * The single-container "one developer holds ONE of these two" warning does
 * not apply: every member IS on the pod's apex — that is the point.
 */
function podCrossCheck(
  read: FleetRead,
  pod: FleetPod,
  warnings: string[],
): string[] {
  // A host that is this machine needs the fleet's ceilings (`pod.limits`); a server may leave them out.
  const errors: string[] = localHostLimitErrors(read.host.spec, pod.limits);
  const host = read.host.spec;
  const zone = host.dns.zones[0]!;
  const names = new Map<string, string>(); // service/workspace name → slug
  const ports = new Map<number, string>(); // port number → slug
  const composePorts = new Map<number, string>(); // the ones a compose file's service listens on
  const sshPorts = new Map<number, string>();
  const publicPortNames = new Map<string, string>(); // port NAME → slug
  // `portScope: member`: a port NAME is per member and the hostname is what
  // must stay unique (the pod's `port` template carries `{repo}`).
  const memberScope = pod.hostnames.portScope === "member";
  const publicHosts = new Map<string, string>(); // rendered port hostname → "slug (port)"
  const postgres = new Map<number, string[]>(); // cluster port → members
  // With siblings on, every member's tree is mounted in every member: one
  // uid is what makes that safe, so every member declares the same user.
  const repoUsers = new Map<string, string>(); // repo.user → first slug
  const redis: string[] = [];
  const s3: string[] = [];
  const members: { slug: string; req?: HostRequirements | undefined }[] = [];
  const isolatedSlugs: string[] = []; // members in their own network namespace

  const takeName = (name: string, slug: string, what: string) => {
    if (POD_RESERVED_SERVICE_NAMES.includes(name as "net"))
      errors.push(
        `${slug}: ${what} \`${name}\` is reserved in a pod (\`${POD_RESERVED_SERVICE_NAMES.join("`, `")}\` are the pod's own services) — set \`customizations.orchestrator.repo.name\` to another name`,
      );
    else if (
      (POD_ROOT_FILE_NAMES as readonly string[]).includes(name.toLowerCase())
    )
      errors.push(
        `${slug}: ${what} \`${name}\` is a file of the pod's shared root (\`${podWorkspacePath(name)}\` holds ${POD_ROOT_FILE_NAMES.join(", ")}) — set \`customizations.orchestrator.repo.name\` to another name`,
      );
    else if (/^\d+$/.test(name))
      errors.push(
        `${slug}: ${what} \`${name}\` is all digits — compose would read it as a number; set \`customizations.orchestrator.repo.name\``,
      );
    const other = names.get(name);
    if (other)
      errors.push(
        `${slug}: ${what} \`${name}\` is also ${other}'s — every member and workspace of a pod has its own name (\`customizations.orchestrator.repo.name\` on a member)`,
      );
    else names.set(name, slug);
  };

  for (const r of read.repos) {
    // A read that FAILED (a ref that does not resolve, a 404) carries its
    // error whatever its kind: a workspace entry with an empty sha must
    // never reach the record.
    if (r.devcontainer.status === "invalid") {
      errors.push(...r.devcontainer.errors);
      warnings.push(...r.devcontainer.warnings);
      continue;
    }
    if (r.kind === "workspace") {
      takeName(memberName(r.url), r.slug, "workspace");
      continue;
    }
    if (r.devcontainer.status !== "resolved") {
      errors.push(...r.devcontainer.errors);
      warnings.push(...r.devcontainer.warnings);
      continue;
    }
    const m = r.devcontainer.manifest;
    const isolated = r.isolated === true;
    if (isolated) {
      isolatedSlugs.push(r.slug);
      if (m.egress?.proxy?.enabled === false)
        errors.push(
          `${r.slug}: \`pod.isolated\` needs the egress proxy — an isolated member's only way out is the pod's proxy, so \`egress.proxy.enabled: false\` cannot be combined with it`,
        );
      if (m.cache?.length) errors.push(`${r.slug}: ${ISOLATED_CACHE_REFUSAL}`);
      if (m.features.mosh)
        errors.push(
          `${r.slug}: \`features.mosh\` needs the pod's tailnet device, which an isolated member (\`pod.isolated\`) does not have — reach it with ssh through the pod's jump host, or drop \`pod.isolated\``,
        );
      const def = m.ports.find((p) => p.default);
      if (def)
        warnings.push(
          `${r.slug}: an isolated member is never selected, so its default port (${def.port}, \`${def.name}\`) is not published at the apex; its other public ports keep their own hostnames`,
        );
    }
    warnings.push(...r.devcontainer.warnings.map((w) => `${r.slug}: ${w}`));
    const cc = crossCheck(m, host);
    for (const e of cc.errors) errors.push(`${r.slug}: ${e}`);
    for (const w of cc.warnings) warnings.push(`${r.slug}: ${w}`);
    // A routed port on a host with no gateway would be OPEN TO ANYONE: a
    // pod's routes are rendered ungated there (routes.ts `gated`), because
    // the sign-in gate is the gateway's. Refused, naming the explicit way
    // out (`auth: none`). A single container needs no rule: its routes are
    // gated, so without a gateway Traefik drops them (fail closed), except
    // under the loopback zone, which nobody but the machine reaches.
    const ungated = ungatedPorts(m, host);
    if (ungated.length)
      errors.push(`${r.slug}: ${ungatedPortsMessage(host.id, ungated)}`);
    const req = r.devcontainer.hostRequirements;
    if (req) {
      const hr = checkHostRequirements(req, host);
      for (const e of hr.errors) errors.push(`${r.slug}: ${e}`);
      for (const w of hr.warnings) warnings.push(`${r.slug}: ${w}`);
    }
    // An unstarted on-demand member runs nothing: it adds to the budget only
    // once a developer starts it (`planPod` re-checks the running set).
    if (r.start !== "on-demand") members.push({ slug: r.slug, req });
    if (isolated && r.start === "on-demand")
      errors.push(
        `${r.slug}: \`pod.isolated\` cannot be \`pod.start: on-demand\` — \`select\` is what starts an on-demand member, and an isolated one is never selected`,
      );

    takeName(m.repo.name, r.slug, "service");

    // The pod's templates name every member; a file that says otherwise
    // would be routed under names it never gets (absent = the pod's).
    const declared = declaredHostnames(r.devcontainerText);
    if (declared) {
      const diffs: string[] = [];
      if (
        declared.default !== undefined &&
        declared.default !== pod.hostnames.default
      )
        diffs.push(
          `\`hostnames.default: ${declared.default}\` (the pod's: \`${pod.hostnames.default}\`)`,
        );
      if (declared.port !== undefined && declared.port !== pod.hostnames.port)
        diffs.push(
          `\`hostnames.port: ${declared.port}\` (the pod's: \`${pod.hostnames.port}\`)`,
        );
      if (declared.zone !== undefined && declared.zone !== zone)
        diffs.push(
          `\`hostnames.zone: ${declared.zone}\` (the pod's: \`${zone}\`)`,
        );
      if (diffs.length)
        errors.push(
          `${r.slug}: its dev-container file declares ${diffs.join(", ")} — in a pod the fleet's \`pod.hostnames\` name every member (the selected repo answers at the apex); remove the block from \`customizations.orchestrator\` or match the pod's`,
        );
    }

    if (m.services.postgres && !isolated) {
      const port = m.services.postgres.port ?? 5432;
      postgres.set(port, [...(postgres.get(port) ?? []), r.slug]);
    }
    if (pod.siblings) {
      const first = repoUsers.get(m.repo.user);
      if (first === undefined) repoUsers.set(m.repo.user, r.slug);
    }
    if (m.services.redis && !isolated) redis.push(r.slug);
    if (m.services.s3 && !isolated) s3.push(r.slug);
    if (m.features.innerDocker && !isolated)
      warnings.push(
        `${r.slug}: \`features.innerDocker\` is unavailable in a pod (one shared network namespace, no nested runtime) — the member runs without inner Docker`,
      );

    if (r.sshPort !== undefined) {
      const fixed = POD_FIXED_PORTS[r.sshPort];
      if (fixed)
        errors.push(
          `${r.slug}: \`pod.sshPort: ${r.sshPort}\` is ${fixed} — pick another port (the positional default is 2200 + the entry's position)`,
        );
      const other = sshPorts.get(r.sshPort);
      if (other)
        errors.push(
          `${r.slug}: ssh port ${r.sshPort} is also ${other}'s — every member of a pod has its own sshd port`,
        );
      else sshPorts.set(r.sshPort, r.slug);
    }

    // What its compose file's services listen on, in the network every member shares.
    const beside = new Set((m.services.compose ?? []).flatMap((s) => s.ports));
    if (!isolated)
      for (const port of beside) {
        const other = ports.get(port);
        if (other)
          errors.push(
            `${r.slug}: a service of its compose file listens on ${port}, which ${other} uses too — the members of a pod share one network namespace: give it another port, or give one of the two repositories \`pod.isolated: true\``,
          );
        else {
          ports.set(port, r.slug);
          composePorts.set(port, r.slug);
        }
      }

    for (const p of m.ports) {
      if (isolated) {
        // Its own namespace: only its own sshd can collide with a port.
        if (r.sshPort === p.port)
          errors.push(
            `${r.slug}: port ${p.port} (\`${p.name}\`) is this member's own ssh port — pin \`pod.sshPort\` elsewhere`,
          );
      } else {
        if (p.assumed) continue;
        const other = ports.get(p.port);
        if (other && !(other === r.slug && beside.has(p.port)))
          errors.push(
            `${r.slug}: port ${p.port} (\`${p.name}\`) is also declared by ${other} — the members of a pod share one network namespace, so every declared port number must be unique across the fleet (public, path-routed and private alike)`,
          );
        else ports.set(p.port, r.slug);
        // A fixed port is a listener some service binds in the shared
        // namespace; an app port on it is EADDRINUSE at first start — unless
        // it is THE port that publishes this member's own object store.
        const fixed = POD_FIXED_PORTS[p.port];
        if (fixed && m.services.s3?.public !== p.name && !beside.has(p.port))
          errors.push(
            `${r.slug}: port ${p.port} (\`${p.name}\`) is ${fixed} — the members of a pod share one network namespace; declare another port`,
          );
      }
      if (p.public && !p.default && !p.pathRouted && memberScope) {
        // Rendered for a placeholder developer: collisions do not depend on who.
        const host = renderTemplate(pod.hostnames.port, {
          user: "user",
          repo: m.repo.name,
          zone,
          port: p.name,
        }).toLowerCase();
        const o = publicHosts.get(host);
        if (o)
          errors.push(
            `${r.slug}: public port \`${p.name}\` renders to \`${host}\`, the hostname of ${o} — with \`portScope: member\` put \`{repo}\` in \`pod.hostnames.port\` so each member's ports get their own names`,
          );
        else publicHosts.set(host, `${r.slug} (\`${p.name}\`)`);
      } else if (p.public && !p.default && !p.pathRouted) {
        const o = publicPortNames.get(p.name);
        if (o && o !== r.slug)
          errors.push(
            `${r.slug}: public port name \`${p.name}\` is also ${o}'s — every member's port hostnames route at once (\`${p.name}-…\` would be two members' name), so a public port name belongs to ONE member of a pod; relabel one`,
          );
        else publicPortNames.set(p.name, r.slug);
      }
    }
  }

  // Cross-member checks, once everything is collected.
  for (const [port, slug] of composePorts) {
    const by =
      postgres.get(port)?.[0] ??
      (port === 6379 || port === 8079
        ? redis[0]
        : port === 9000
          ? s3[0]
          : undefined);
    if (by)
      errors.push(
        `${slug}: a service of its compose file listens on ${port}, and so does a built-in service of ${by} — one network namespace, so one of the two has to move or go`,
      );
  }
  for (const [port, slug] of ports) {
    const holder = sshPorts.get(port);
    if (holder)
      errors.push(
        `${slug}: port ${port} is ${holder}'s ssh port in the pod — declare another port or pin \`pod.sshPort\` elsewhere`,
      );
  }
  for (const [name, slug] of names) {
    const portOwner = memberScope ? undefined : publicPortNames.get(name);
    if (portOwner)
      errors.push(
        `${slug}: the name \`${name}\` is also a public port's name (${portOwner}'s) — a member's service name and a public port's name share one label space in the pod's routes; rename one (\`customizations.orchestrator.repo.name\`, or the port's label)`,
      );
  }
  for (const [port, slugs] of postgres) {
    if (slugs.length > 1)
      errors.push(
        `\`services.postgres\` is on in ${slugs.length} members [${slugs.join(", ")}] on port ${port} — the pod is one network namespace, so each member's Postgres needs its own port: set \`services.postgres.port\` in all but one (the default is 5432)`,
      );
    if (port !== 5432) {
      const fixed = POD_FIXED_PORTS[port];
      if (fixed)
        errors.push(
          `${slugs[0]}: \`services.postgres.port: ${port}\` is ${fixed} — pick another port`,
        );
      const app = ports.get(port);
      if (app)
        errors.push(
          `${slugs[0]}: \`services.postgres.port: ${port}\` is also a port ${app} declares — one network namespace, so pick another`,
        );
      const ssh = sshPorts.get(port);
      if (ssh)
        errors.push(
          `${slugs[0]}: \`services.postgres.port: ${port}\` is ${ssh}'s ssh port in the pod — pick another`,
        );
    }
  }
  if (redis.length > 1)
    errors.push(
      `\`services.redis\` is on in ${redis.length} members [${redis.join(", ")}] — the pod is one network namespace and the sidecars bind 6379/8079, so ONE member per pod may run it`,
    );
  if (pod.siblings && repoUsers.size > 1)
    errors.push(
      `\`pod.siblings\` mounts every member's checkout in every member, which needs ONE user across the pod — the members declare ${[...repoUsers.entries()].map(([u, s]) => `\`${u}\` (${s})`).join(" and ")}; align \`remoteUser\`, or set \`pod.siblings: false\``,
    );
  if (s3.length > 1)
    errors.push(
      `\`services.s3\` is on in ${s3.length} members [${s3.join(", ")}] — the pod is one network namespace and the object store binds 9000, so ONE member per pod may run it`,
    );
  if (isolatedSlugs.length > ISOLATED_MEMBERS_MAX)
    errors.push(
      `${isolatedSlugs.length} members are \`pod.isolated\` [${isolatedSlugs.join(", ")}] — a pod addresses at most ${ISOLATED_MEMBERS_MAX}`,
    );
  if (
    isolatedSlugs.length &&
    read.repos.every(
      (r) =>
        r.kind !== "container" ||
        r.devcontainer.status !== "resolved" ||
        r.isolated === true,
    )
  )
    errors.push(
      "every container entry is `pod.isolated` — the pod's apex and `:22` front door need at least one member in the shared namespace",
    );
  if (pod.default !== undefined) {
    const want = normaliseRepoUrl(pod.default)?.slug;
    const entry = read.repos.find((r) => r.slug === want);
    if (entry?.kind === "container" && entry.isolated === true)
      errors.push(
        `\`pod.default\` names \`${want}\`, an isolated member (\`pod.isolated: true\`) — the apex is a shared-namespace member's; name another entry`,
      );
    if (entry?.kind === "workspace")
      errors.push(
        `\`pod.default\` names \`${want}\`, a workspace entry — a workspace has no container to show; name a container entry`,
      );
  }
  const budget = sumPod(members, host).warnings;
  // `pod.enforceBudget` turns the summed-requirements note into a refusal.
  if (pod.enforceBudget)
    errors.push(...budget.map((w) => `\`pod.enforceBudget\` is on — ${w}`));
  else warnings.push(...budget);
  return errors;
}

// ── one entry point: fleet or devcontainer ────────────────────────────────

export type FileValidationReport =
  | ({ kind: "unknown" } & ValidationReport)
  | ({ kind: "devcontainer" } & ValidationReport)
  | ({ kind: "fleet" } & FleetValidationReport);

/** The notes of a fleet report: its own keys, then each host's (named when there are several). */
function fleetNotes(report: FleetValidationReport): string[] {
  const out = [...(report.notes ?? [])];
  if (report.fleet) out.push(...experimentalFleetNotes(report.fleet));
  if (report.hosts)
    for (const [name, host] of Object.entries(report.hosts))
      out.push(...experimentalHostNotes(host, name));
  else if (report.host) out.push(...experimentalHostNotes(report.host));
  return out;
}

/**
 * `orchestrator validate <file>` accepts only a host fleet YAML file or a
 * standard devcontainer JSON file. Per-repository YAML formats are refused.
 */
export async function validateFile(
  filePath: string,
  opts: ValidateOptions = {},
): Promise<FileValidationReport> {
  const abs = path.resolve(filePath);
  let text: string;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (e) {
    return {
      kind: "unknown",
      ok: false,
      errors: [`cannot read ${abs}: ${(e as Error).message}`],
      warnings: [],
    };
  }
  if (isDevcontainerPath(abs)) {
    const report = await validateDevcontainerText(text, {
      ...opts,
      baseDir: path.dirname(abs),
      label: abs,
    });
    if (opts.siblings)
      report.warnings.push(
        "--siblings is a fleet file's option (it reads the fleet's repositories from the directories next to it); ignored for a dev-container file",
      );
    return {
      kind: "devcontainer",
      ...report,
      notes: [
        ...(report.notes ?? []),
        ...(report.host ? experimentalHostNotes(report.host) : []),
      ],
    };
  }
  let raw: unknown;
  try {
    raw = yaml.parse(text);
  } catch (e) {
    return {
      kind: "unknown",
      ok: false,
      errors: [`${abs} is not valid YAML: ${(e as Error).message}`],
      warnings: [],
    };
  }
  const kind = detectFileKind(raw);
  if (kind === "fleet") {
    const report = await validateFleetText(text, {
      ...opts,
      baseDir: path.dirname(abs),
      label: abs,
    });
    return { kind, ...report, notes: fleetNotes(report) };
  }
  return {
    kind: "unknown",
    ok: false,
    errors: [
      `${abs} is not a supported configuration file; use ${FLEET_FILE} for a fleet or .devcontainer/devcontainer.json for a repository`,
    ],
    warnings: [],
  };
}
