import * as path from "node:path";
import * as fs from "node:fs";
import { isCheckout, headSha, hqAt, entryDir, hqRelative } from "./hq.js";
import { resolveLayout } from "./layout.js";
import { fleetView } from "./placement.js";
import {
  parseFleetText,
  readFleet,
  resolveFleetHost,
  type FindLocalCheckout,
} from "./read.js";
import type { HostRefResolvers } from "../hostref.js";
import { podProjectName } from "../plan.js";
import { podApp } from "../providers/dns/pod-program.js";
import { appHostname, clusterIdentity } from "../schema/gateway-config.js";
import type { HostSpec } from "../schema/host.js";

/**
 * The cross-fleet check: what two TEAMS cannot share on one cloud account,
 * one tailnet or one DNS zone.
 *
 * A team is a fleet (one fleet file, its host or hosts, its gateway). Each
 * fleet is correct alone; two of them that name the same pod project, the same
 * tailnet device, the same public name, the same state stack or the same
 * gateway cluster prefix would overwrite each other's records the day both
 * run. Nothing inside one fleet can see that, so this reads several of them
 * and compares what each one writes.
 *
 * The comparison (`findCollisions`) is pure over `FleetFacts`: the fleets as
 * already read. The reader (`readFleetFacts`) is a thin layer over the fleet
 * file's own parser and host resolution; it calls no GitHub API for a
 * repository.
 *
 * What a host spec does not say is taken as shared, because the person asking
 * compares these fleets exactly because they run side by side: the tailnet
 * (a spec names no tailnet, only the OAuth client that joins one) and the
 * cloud account behind `machine`. What a spec does say can prove two things
 * apart, and then they are not reported: a different state home (another
 * Cloudflare account, another AWS region, this machine) for the state stacks
 * and the pod project, and no common name for DNS.
 */

/** The field names a host spec's gateway cluster block is read and reported under. */
const CLUSTER_PREFIX_FIELD = "gateway.cluster.bucket";
const CLUSTER_KEY_FIELD = "gateway.cluster.keyFrom";

/** What a gateway cluster keeps in its bucket, and the stored secret that encrypts it. */
export interface ClusterPrefix {
  /** The bucket, without a scheme (`hq` for `s3://hq/gw/`). */
  bucket: string;
  /** The prefix inside the bucket, without leading or trailing `/` (`gw`); empty = the whole bucket. */
  prefix: string;
  /** The name of the stored secret that holds the cluster key (`GATEWAY_CLUSTER_KEY`), without `secret:`. Empty = the spec names none. */
  keyRef: string;
}

/**
 * The gateway's cluster bucket, prefix and key reference as the host spec
 * writes them, or `undefined` when the spec has no cluster. Read defensively:
 * the block is looked up by name on the parsed spec, so a spec without it (or a
 * schema that does not know it) answers `undefined` and never throws.
 */
export function clusterPrefixOf(spec: HostSpec): ClusterPrefix | undefined {
  // One reading of the block for the preflight, the fleet check and this one: a bucket that
  // names no prefix gets the gateway's own public host name.
  const id = clusterIdentity(spec);
  if (id === undefined) return undefined;
  return {
    bucket: id.bucket,
    prefix: id.prefix.replace(/^\/+|\/+$/g, ""),
    keyRef: id.keyRef,
  };
}

/** One host of a fleet: the spec and where it was read from (a path, or the fleet file for an inline spec). */
export interface HostFacts {
  /** For messages: the host spec's file, or `<fleet file> (inline host)`. */
  file: string;
  spec: HostSpec;
  /** The gateway cluster the spec names, if any (`clusterPrefixOf`). */
  cluster?: ClusterPrefix | undefined;
}

/** A single-container entry's public name templates, as its dev-container file declares them. */
interface EntryNames {
  slug: string;
  /** The entry's dev-container file, as the fleet file names it. */
  devcontainerPath: string;
  default: string;
  port: string;
  /** `hostnames.zone` of the entry when it names one; else the host's first zone. */
  zone?: string | undefined;
}

/** A fleet as the comparison sees it. */
export interface FleetFacts {
  /** The fleet file, as the person named it. */
  file: string;
  pod?:
    | {
        hostnames: { default: string; port: string };
        tailscaleHostname: string;
      }
    | undefined;
  /** One host, or every host of a multi-host fleet. */
  hosts: HostFacts[];
  /** The entries' name templates (a fleet without `pod:` only). */
  entries: EntryNames[];
}

/** The host as the comparison reads it: its cluster block is read from the spec unless given. */
export function hostFacts(file: string, spec: HostSpec): HostFacts {
  const cluster = clusterPrefixOf(spec);
  return { file, spec, ...(cluster ? { cluster } : {}) };
}

export type CollisionKind =
  | "pod-project"
  | "tailnet-device"
  | "dns-name"
  | "gateway-origin"
  | "state-stack"
  | "host-id"
  | "name-prefix"
  | "cluster-prefix"
  | "cluster-key";

/** One side of a clash: the file that writes the value, the field it is written in, and the value. */
interface CollisionSide {
  file: string;
  field: string;
  value: string;
}

export interface Collision {
  kind: CollisionKind;
  a: CollisionSide;
  b: CollisionSide;
  /** What goes wrong, in one sentence. */
  detail: string;
  /** What to change. */
  fix: string;
}

const KIND_LABEL: Record<CollisionKind, string> = {
  "pod-project": "pod project name",
  "tailnet-device": "tailnet device name",
  "dns-name": "public name",
  "gateway-origin": "gateway origin",
  "state-stack": "state stack",
  "host-id": "host name",
  "name-prefix": "cloud resource prefix",
  "cluster-prefix": "gateway cluster prefix",
  "cluster-key": "gateway cluster key",
};

/** One line that names both files, both fields and what to change. */
export function describeCollision(c: Collision): string {
  const side = (s: CollisionSide) => `${s.file} (${s.field}: \`${s.value}\`)`;
  return `${KIND_LABEL[c.kind]}: ${side(c.a)} and ${side(c.b)}: ${c.detail} ${c.fix}`;
}

// ── the host's own names ──────────────────────────────────────────────────────

/** Where a host's state lives: two hosts with equal homes read and write one bucket (or one folder). */
function stateHome(spec: HostSpec): string {
  const r = spec.state.orchestrator;
  switch (r?.backend ?? "r2") {
    case "file":
      return "this machine";
    case "s3":
      return `s3 ${r?.region ?? ""}`;
    default:
      return `r2 account ${r?.accountId ?? ""}`;
  }
}

/** The app a host's stack is kept under (`<app>/<host id>`). */
function stateApp(spec: HostSpec): string {
  return spec.state.orchestrator?.app ?? "orchestrator-host";
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// ── names a fleet claims ──────────────────────────────────────────────────────

interface Claim {
  name: string;
  /** `origin`: a name people sign in at or are sent to; `dns`: any other public name. */
  kind: "origin" | "dns";
  file: string;
  field: string;
}

/** A template with its zone filled in; `{user}`, `{repo}` and `{port}` stay, so equal text is the same name for one login. */
const underZone = (template: string, zone: string): string =>
  template.replaceAll("{zone}", zone);

function claimsOf(fleet: FleetFacts): Claim[] {
  const out: Claim[] = [];
  for (const h of fleet.hosts) {
    const zone = h.spec.dns.zones[0];
    if (fleet.pod && zone !== undefined) {
      out.push({
        name: underZone(fleet.pod.hostnames.default, zone),
        kind: "dns",
        file: fleet.file,
        field: "pod.hostnames.default",
      });
      out.push({
        name: underZone(fleet.pod.hostnames.port, zone),
        kind: "dns",
        file: fleet.file,
        field: "pod.hostnames.port",
      });
    }
    for (const e of fleet.entries) {
      const entryZone = e.zone ?? zone;
      if (entryZone === undefined) continue;
      for (const key of ["default", "port"] as const)
        out.push({
          name: underZone(e[key], entryZone),
          kind: "dns",
          file: fleet.file,
          field: `${e.slug} (${e.devcontainerPath}) customizations.orchestrator.hostnames.${key}`,
        });
    }
    const gateway = h.spec.gateway;
    // A host with `gateway.remote` runs no gateway and publishes no record for
    // it: the name is another host's, so it is not one this host claims.
    if (gateway && !gateway.remote) {
      out.push({
        name: gateway.host,
        kind: "origin",
        file: h.file,
        field: "gateway.host",
      });
      if (zone !== undefined && appHostname(h.spec) !== gateway.host)
        out.push({
          name: appHostname(h.spec),
          kind: "origin",
          file: h.file,
          field: "dns.zones[0] (the app origin https://app.<zone>)",
        });
      if (gateway.tools)
        out.push({
          name: gateway.tools.host,
          kind: "origin",
          file: h.file,
          field: "gateway.tools.host",
        });
    }
  }
  return out;
}

// ── the comparison ────────────────────────────────────────────────────────────

/** The overlap of two cluster prefixes of one bucket: equal, or one inside the other. Empty = the whole bucket. */
function prefixesOverlap(a: string, b: string): boolean {
  const pa = a.split("/").filter((s) => s !== "");
  const pb = b.split("/").filter((s) => s !== "");
  const n = Math.min(pa.length, pb.length);
  return pa.slice(0, n).join("/") === pb.slice(0, n).join("/");
}

/**
 * What two gateway clusters cannot share. Pure over the bucket, prefix and key
 * reference of each: the same bucket is fine (each team its own prefix), a
 * prefix equal to or inside the other is one object space, and one stored key
 * is one trust domain.
 */
export function compareClusters(
  a: ClusterPrefix,
  b: ClusterPrefix,
): Extract<CollisionKind, "cluster-prefix" | "cluster-key">[] {
  if (a.bucket !== b.bucket) return [];
  const out: Extract<CollisionKind, "cluster-prefix" | "cluster-key">[] = [];
  if (prefixesOverlap(a.prefix, b.prefix)) out.push("cluster-prefix");
  if (a.keyRef !== "" && a.keyRef === b.keyRef) out.push("cluster-key");
  return out;
}

const clusterShow = (c: ClusterPrefix) =>
  `${c.bucket}/${c.prefix === "" ? "" : `${c.prefix}/`}`;

function comparePair(a: FleetFacts, b: FleetFacts): Collision[] {
  const out: Collision[] = [];

  // The pod's project and its tailnet device.
  if (a.pod && b.pod) {
    const project = (f: FleetFacts) =>
      podProjectName(f.pod!.hostnames.default, "{user}");
    if (same(project(a), project(b))) {
      // The project is the stage of the pod's records in the host's state
      // (`<app>-pods/<project>`), so it matters where two hosts share one.
      for (const ha of a.hosts) {
        const hb = b.hosts.find(
          (h) =>
            stateHome(h.spec) === stateHome(ha.spec) &&
            stateApp(h.spec) === stateApp(ha.spec),
        );
        if (!hb) continue;
        out.push({
          kind: "pod-project",
          a: {
            file: a.file,
            field: "pod.hostnames.default",
            value: a.pod.hostnames.default,
          },
          b: {
            file: b.file,
            field: "pod.hostnames.default",
            value: b.pod.hostnames.default,
          },
          detail: `both name a person's pod \`${project(a)}\`, the stage \`${podApp(stateApp(ha.spec))}/${project(a)}\` in the state of ${stateHome(ha.spec)}: a login in both teams would hold one pod record that two teams' provisions rewrite.`,
          fix: "Put each team's own literal in the template, for example `dev-{user}-acme.{zone}`.",
        });
        break;
      }
    }
    if (same(a.pod.tailscaleHostname, b.pod.tailscaleHostname))
      out.push({
        kind: "tailnet-device",
        a: {
          file: a.file,
          field: "pod.tailscale.hostname",
          value: a.pod.tailscaleHostname,
        },
        b: {
          file: b.file,
          field: "pod.tailscale.hostname",
          value: b.pod.tailscaleHostname,
        },
        detail:
          "both give a person's pod the same device name on a tailnet the two fleets share, and a device name is one device's.",
        fix: "Put each team's own literal in the name, for example `dev-{user}-acme`.",
      });
  }

  // Public names: one DNS name points one place.
  const seen = new Set<string>();
  const claimsB = claimsOf(b);
  for (const ca of claimsOf(a)) {
    for (const cb of claimsB) {
      if (!same(ca.name, cb.name)) continue;
      const key = [ca.file, ca.field, cb.file, cb.field, ca.name].join("\n");
      if (seen.has(key)) continue;
      seen.add(key);
      const origin = ca.kind === "origin" || cb.kind === "origin";
      out.push({
        kind: origin ? "gateway-origin" : "dns-name",
        a: { file: ca.file, field: ca.field, value: ca.name },
        b: { file: cb.file, field: cb.field, value: cb.name },
        detail: origin
          ? "both fleets answer, or send people to, one public origin, so two sign-ins and two sets of boards would meet on one name."
          : "both fleets write one DNS name, and a name points one place.",
        fix: origin
          ? "Give each team's gateway its own name (and its own first zone for the app origin)."
          : "Put each team's own literal in the template, or give the teams different zones.",
      });
    }
  }

  // Hosts: the state stack, the host's name, the cloud resource names, the cluster.
  for (const ha of a.hosts) {
    for (const hb of b.hosts) {
      const stackA = `${stateApp(ha.spec)}/${ha.spec.id}`;
      const stackB = `${stateApp(hb.spec)}/${hb.spec.id}`;
      const sameStack =
        stackA === stackB && stateHome(ha.spec) === stateHome(hb.spec);
      if (sameStack)
        out.push({
          kind: "state-stack",
          a: {
            file: ha.file,
            field: "state.orchestrator.app and id",
            value: stackA,
          },
          b: {
            file: hb.file,
            field: "state.orchestrator.app and id",
            value: stackB,
          },
          detail: `both fleets run on the host \`${ha.spec.id}\` in the state of ${stateHome(ha.spec)}: one host is one fleet's, and a converge from the other would rewrite its stack and its stored secrets.`,
          fix: "Give the second team its own host spec (its own `id`), or its own `state.orchestrator.app`.",
        });
      else if (same(ha.spec.id, hb.spec.id))
        out.push({
          kind: "host-id",
          a: { file: ha.file, field: "id", value: ha.spec.id },
          b: { file: hb.file, field: "id", value: hb.spec.id },
          detail: `both hosts are \`${ha.spec.id}\`: the id names the Tailscale device and the DNS ownership tag \`managed-by=factory/${ha.spec.id}\`, so each host would see the other's records and device as its own.`,
          fix: "Give each team's host its own `id`.",
        });
      if (
        !sameStack &&
        ha.spec.machine.provider === hb.spec.machine.provider &&
        same(ha.spec.namePrefix, hb.spec.namePrefix)
      )
        out.push({
          kind: "name-prefix",
          a: { file: ha.file, field: "namePrefix", value: ha.spec.namePrefix },
          b: { file: hb.file, field: "namePrefix", value: hb.spec.namePrefix },
          detail: `both name their ${ha.spec.machine.provider} resources \`${ha.spec.namePrefix}-…\` (the server, the key, the firewall): in one cloud account the second would find the first's.`,
          fix: "Give each team's host its own `namePrefix`.",
        });
      if (ha.cluster && hb.cluster) {
        for (const kind of compareClusters(ha.cluster, hb.cluster)) {
          if (kind === "cluster-prefix")
            out.push({
              kind,
              a: {
                file: ha.file,
                field: CLUSTER_PREFIX_FIELD,
                value: clusterShow(ha.cluster),
              },
              b: {
                file: hb.file,
                field: CLUSTER_PREFIX_FIELD,
                value: clusterShow(hb.cluster),
              },
              detail:
                "the two prefixes are one object space (equal, or one inside the other), so the two gateways would become one: one set of boards, one sign-in.",
              fix: "One bucket is fine; give each team its own prefix, for example `acme/` and `beta/`.",
            });
          else
            out.push({
              kind,
              a: {
                file: ha.file,
                field: CLUSTER_KEY_FIELD,
                value: ha.cluster.keyRef,
              },
              b: {
                file: hb.file,
                field: CLUSTER_KEY_FIELD,
                value: hb.cluster.keyRef,
              },
              detail:
                "both clusters read their data with the stored key of one name, and a bucket both can read is then open to both.",
              fix: "Store a separate 32-byte key for each team under its own name.",
            });
        }
      }
    }
  }
  return out;
}

/**
 * Every clash between every pair of the fleets, in the order the files were
 * given. Pure: nothing is read.
 */
export function findCollisions(fleets: readonly FleetFacts[]): Collision[] {
  const out: Collision[] = [];
  for (let i = 0; i < fleets.length; i++)
    for (let j = i + 1; j < fleets.length; j++)
      out.push(...comparePair(fleets[i]!, fleets[j]!));
  return out;
}

// ── the reader ────────────────────────────────────────────────────────────────

export interface FleetFactsRead {
  facts: FleetFacts;
  /** What could not be compared (an entry not checked out, a discover rule), one line each. */
  notes: string[];
}

/** A path as a person sees it: relative to the current folder when it is inside it, else as it is. */
function shown(file: string): string {
  if (!path.isAbsolute(file)) return file;
  const rel = path.relative(process.cwd(), file);
  return rel === "" || rel.startsWith("..") || path.isAbsolute(rel)
    ? file
    : rel;
}

/**
 * Reads one fleet file for the comparison: the fleet's own parser, the host
 * spec or specs it names, and (for a fleet without `pod:`) each entry's name
 * templates from its checkout next to the fleet file. No repository is fetched
 * from GitHub. Throws a message that names the file when it cannot be read.
 */
export async function readFleetFacts(
  fleetPath: string,
  opts: { resolvers?: HostRefResolvers } = {},
): Promise<FleetFactsRead> {
  const abs = path.resolve(fleetPath);
  const baseDir = path.dirname(abs);
  let source: string;
  try {
    source = (opts.resolvers?.readFile ?? ((p) => fs.readFileSync(p, "utf8")))(
      abs,
    );
  } catch (e) {
    throw new Error(`${fleetPath}: cannot read it (${(e as Error).message})`);
  }
  const parsed = parseFleetText(source, fleetPath);
  if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
  const fleet = parsed.fleet;
  const notes: string[] = [];

  const hosts: HostFacts[] = [];
  const names = fleet.hosts ? Object.keys(fleet.hosts) : [undefined];
  for (const name of names) {
    const view = name === undefined ? fleet : fleetView(fleet, name);
    let resolved;
    try {
      resolved = await resolveFleetHost(view, {
        baseDir,
        label: fleetPath,
        ...(opts.resolvers ? { resolvers: opts.resolvers } : {}),
      });
    } catch (e) {
      throw new Error(
        `${fleetPath}: cannot read its host${name ? ` \`${name}\`` : ""} (${(e as Error).message})`,
      );
    }
    hosts.push(
      hostFacts(
        resolved.source === `${fleetPath} (inline host)`
          ? resolved.source
          : shown(resolved.source),
        resolved.spec,
      ),
    );
  }

  const entries: EntryNames[] = [];
  if (!fleet.pod) {
    const { discover, ...listed } = fleet;
    if (discover?.length)
      notes.push(
        `${fleetPath}: ${discover.length} discover rule(s) not expanded: the repositories they list need GitHub, so their names are not compared`,
      );
    // The team's layout and the person's local file; the environment and the
    // flag name one HQ's checkouts and this reads several fleets.
    const layout = resolveLayout(baseDir, fleet.workspace);
    if (layout.status === "invalid")
      throw new Error(`${fleetPath}: ${layout.errors.join("; ")}`);
    const hq = hqAt(baseDir, listed.repos, undefined, layout.layout);
    const local: FindLocalCheckout = (repo) => {
      const dir = entryDir(hq, repo);
      const present = isCheckout(dir);
      return {
        dir: present ? dir : null,
        label: hqRelative(hq.root, dir),
        sha: present ? headSha(dir) : "",
      };
    };
    const read = await readFleet(listed, {
      baseDir,
      label: fleetPath,
      host: { spec: hosts[0]!.spec, source: hosts[0]!.file },
      local,
    });
    for (const r of read.repos) {
      const d = r.devcontainer;
      if (d.status === "resolved")
        entries.push({
          slug: r.slug,
          devcontainerPath: r.devcontainerPath,
          default: d.manifest.hostnames.default,
          port: d.manifest.hostnames.port,
          zone: d.manifest.hostnames.zone,
        });
      else if (d.status === "invalid")
        notes.push(
          `${fleetPath}: ${r.slug}: its public names are not compared (${d.errors[0] ?? "its dev-container file is not readable"})`,
        );
    }
  }

  return {
    facts: {
      file: fleetPath,
      ...(fleet.pod
        ? {
            pod: {
              hostnames: {
                default: fleet.pod.hostnames.default,
                port: fleet.pod.hostnames.port,
              },
              tailscaleHostname: fleet.pod.tailscale.hostname,
            },
          }
        : {}),
      hosts,
      entries,
    },
    notes,
  };
}
