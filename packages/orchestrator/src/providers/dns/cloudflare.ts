import type { DnsTarget } from "./types.js";
import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import { dnsOwnerTag, gatewayTunnelRole } from "../../host/layout.js";
import type { ProviderContext } from "../context.js";
import {
  tunnelCnameTarget,
  type FetchLike,
} from "../ingress/cloudflare-tunnel.js";

/**
 * `dns.provider: cloudflare`. Two very different kinds of record, and the
 * split is the design (docs/byoc.md §DNS):
 *
 *   HOST records are Pulumi resources — today exactly one, the optional
 *   gateway hostname (`gateway.host`), `{ protect: true }`. They
 *   go through the DNS deletion gate (host/dns-gate.ts) on every `up`.
 *
 *   CONTAINER records (`dev-<user>.<zone>`, `<port>-dev-<user>.<zone>`) are
 *   NOT Pulumi resources. N developers provisioning in parallel would
 *   serialise on one stack and every provision would be a `pulumi up` of
 *   the host; instead they are idempotent API writes (`reconcileRecords`)
 *   that the container engine calls. The gate never sees them, so
 *   the safety is IN THE CODE: a record is touched only if it carries this
 *   host's ownership tag in its `comment`, asserted before every update and
 *   every delete, so a record that merely shares the name is never overwritten.
 */
export const RECORD_TTL_AUTO = 1;

/** One `{ protect: true }` CNAME to the tunnel, for a host FQDN this program owns. */
function hostRecord(
  ctx: ProviderContext,
  tunnelId: pulumi.Output<string>,
  args: { logicalName: string; fqdn: string; describedAs: string },
): cloudflare.DnsRecord {
  const { spec } = ctx;
  const zone = spec.dns.zones.find(
    (z) => args.fqdn === z || args.fqdn.endsWith(`.${z}`),
  );
  if (!zone)
    throw new Error(
      `host ${spec.id}: ${args.describedAs} ${args.fqdn} is under none of dns.zones`,
    );
  const zoneId = ctx.zoneIds[zone];
  if (!zoneId)
    throw new Error(
      `host ${spec.id}: zone id for ${zone} was not resolved on the runner`,
    );
  return new cloudflare.DnsRecord(
    args.logicalName,
    {
      zoneId,
      name: args.fqdn,
      type: "CNAME",
      content: tunnelId.apply(tunnelCnameTarget),
      proxied: true,
      ttl: RECORD_TTL_AUTO,
      comment: dnsOwnerTag(spec),
    },
    // Protected while the host exists; `host down` lifts it first.
    { protect: ctx.options.teardown !== true },
  );
}

/** The logical name of one developer name's record in that developer's program. */
export function podRecordName(hostname: string): string {
  return `dns-${hostname.toLowerCase()}`;
}

/**
 * One developer's names (`dns.records: program`): a record per name, in that
 * developer's own program. Not protected: the names leave with the developer.
 * The comment is still this host's ownership tag, so a person reading the
 * zone sees whose they are.
 */
export function declarePodRecords(
  ctx: ProviderContext,
  pod: { names: string[]; zone: string; target: DnsTarget },
): cloudflare.DnsRecord[] {
  const zoneId = ctx.zoneIds[pod.zone];
  if (!zoneId)
    throw new Error(
      `host ${ctx.spec.id}: zone id for ${pod.zone} was not resolved on the runner`,
    );
  return pod.names.map(
    (name) =>
      new cloudflare.DnsRecord(podRecordName(name), {
        zoneId,
        name,
        type: pod.target.type,
        content: pod.target.content,
        proxied: pod.target.proxied,
        ttl: RECORD_TTL_AUTO,
        comment: dnsOwnerTag(ctx.spec),
      }),
  );
}

/** `tunnelId` is the tunnel the gateway's name points at: the shared one of a cluster's owner, else the host's own. */
export function declareHostRecords(
  ctx: ProviderContext,
  tunnelId: pulumi.Output<string> | undefined,
): cloudflare.DnsRecord[] {
  const { spec, names } = ctx;
  const out: cloudflare.DnsRecord[] = [];
  // A host whose gateway runs elsewhere publishes no record for it: that host owns the name.
  // So does a replica of a gateway's tunnel: the owner's one record points at the shared tunnel.
  if (!spec.gateway || spec.gateway.remote) return out;
  if (gatewayTunnelRole(spec) === "replica") return out;
  if (!tunnelId)
    throw new Error(
      `host ${spec.id}: gateway.host needs \`ingress.provider: cloudflare-tunnel\` (the record is a CNAME to the tunnel)`,
    );
  out.push(
    hostRecord(ctx, tunnelId, {
      logicalName: names.gatewayRecord,
      fqdn: spec.gateway.host,
      describedAs: "gateway.host",
    }),
  );
  return out;
}

// ── Runner side ──────────────────────────────────────────────────────────────

const API = "https://api.cloudflare.com/client/v4";

interface CfRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
  comment?: string | null;
}

async function cfJson<T>(
  fetch: FetchLike,
  apiToken: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: {
    success?: boolean;
    result?: T;
    errors?: { message?: string }[];
  };
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      `Cloudflare ${method} ${path}: HTTP ${res.status}, non-JSON body`,
    );
  }
  if (!res.ok || !parsed.success) {
    throw new Error(
      `Cloudflare ${method} ${path}: HTTP ${res.status} ${(parsed.errors ?? []).map((e) => e.message).join("; ")}`,
    );
  }
  return parsed.result as T;
}

/** `GET /zones?name=` → id. Resolved on the runner so the program's inputs are plain strings. */
export async function resolveZoneId(args: {
  zone: string;
  apiToken: string;
  fetch: FetchLike;
}): Promise<string> {
  const zones = await cfJson<{ id: string; name: string }[]>(
    args.fetch,
    args.apiToken,
    "GET",
    `/zones?name=${encodeURIComponent(args.zone)}&status=active`,
  );
  const hit = zones.find((z) => z.name === args.zone);
  if (!hit)
    throw new Error(
      `Cloudflare zone ${args.zone} is not in this account (or the token cannot read it)`,
    );
  return hit.id;
}

/** The one record of a name: its type and content, or undefined when the zone holds none. */
export async function readRecord(args: {
  zoneId: string;
  name: string;
  apiToken: string;
  fetch: FetchLike;
}): Promise<{ type: string; content: string } | undefined> {
  const records = await cfJson<CfRecord[]>(
    args.fetch,
    args.apiToken,
    "GET",
    `/zones/${args.zoneId}/dns_records?name=${encodeURIComponent(args.name)}`,
  );
  const r = records.find((x) => x.name === args.name);
  return r ? { type: r.type, content: r.content } : undefined;
}

interface DesiredRecord {
  /** Fully-qualified name. */
  name: string;
  /** CNAME target (the tunnel). */
  target: string;
}

export interface ReconcileArgs {
  zoneId: string;
  /** Ownership tag; every record written carries it as `comment`, and nothing without it is touched. */
  ownerTag: string;
  desired: DesiredRecord[];
  /** Names that should NOT exist any more (teardown). Same ownership rule. */
  remove?: string[];
  apiToken: string;
  fetch: FetchLike;
  log?: (line: string) => void;
}

export interface ReconcileResult {
  created: string[];
  updated: string[];
  deleted: string[];
  unchanged: string[];
  /** Records that exist under a desired/removed name but are NOT ours — reported, never touched. */
  refused: { name: string; comment: string }[];
}

/** The in-code ownership assertion. Exported so the test pins it. */
export function assertOwned(record: CfRecord, ownerTag: string): boolean {
  return (record.comment ?? "") === ownerTag;
}

export async function reconcileRecords(
  a: ReconcileArgs,
): Promise<ReconcileResult> {
  const log = a.log ?? (() => {});
  const result: ReconcileResult = {
    created: [],
    updated: [],
    deleted: [],
    unchanged: [],
    refused: [],
  };
  const lookup = (name: string) =>
    cfJson<CfRecord[]>(
      a.fetch,
      a.apiToken,
      "GET",
      `/zones/${a.zoneId}/dns_records?name=${encodeURIComponent(name)}`,
    );

  for (const want of a.desired) {
    const existing = await lookup(want.name);
    const body = {
      type: "CNAME",
      name: want.name,
      content: want.target,
      proxied: true,
      ttl: RECORD_TTL_AUTO,
      comment: a.ownerTag,
    };
    const mine = existing.find((r) => assertOwned(r, a.ownerTag));
    const foreign = existing.filter((r) => !assertOwned(r, a.ownerTag));
    if (foreign.length) {
      // Someone else's record under this name: we neither update nor shadow it.
      for (const f of foreign)
        result.refused.push({ name: f.name, comment: f.comment ?? "" });
      log(
        `refusing ${want.name}: ${foreign.length} record(s) not tagged ${a.ownerTag}`,
      );
      continue;
    }
    if (mine) {
      if (
        mine.type === "CNAME" &&
        mine.content === want.target &&
        mine.proxied === true
      ) {
        result.unchanged.push(want.name);
      } else {
        await cfJson(
          a.fetch,
          a.apiToken,
          "PUT",
          `/zones/${a.zoneId}/dns_records/${mine.id}`,
          body,
        );
        result.updated.push(want.name);
        log(`updated CNAME ${want.name} → ${want.target}`);
      }
    } else {
      await cfJson(
        a.fetch,
        a.apiToken,
        "POST",
        `/zones/${a.zoneId}/dns_records`,
        body,
      );
      result.created.push(want.name);
      log(`created CNAME ${want.name} → ${want.target}`);
    }
  }

  for (const name of a.remove ?? []) {
    const existing = await lookup(name);
    for (const r of existing) {
      if (!assertOwned(r, a.ownerTag)) {
        result.refused.push({ name: r.name, comment: r.comment ?? "" });
        log(`refusing to delete ${name}: not tagged ${a.ownerTag}`);
        continue;
      }
      await cfJson(
        a.fetch,
        a.apiToken,
        "DELETE",
        `/zones/${a.zoneId}/dns_records/${r.id}`,
      );
      result.deleted.push(name);
      log(`deleted CNAME ${name}`);
    }
  }
  return result;
}
