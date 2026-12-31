import type { FetchLike } from "../ingress/cloudflare-tunnel.ts";
import { assertOwned, RECORD_TTL_AUTO } from "./cloudflare.ts";
import type { ContainerDnsResult } from "./types.ts";

/**
 * CONTAINER records on Cloudflare: one proxied CNAME per public hostname,
 * written as idempotent, TAGGED API calls (docs/dns-ownership.md). The safety is
 * IN THE CODE, asserted before every PUT and every DELETE: a record is ours iff
 * its `comment` is this host's tag. See `container/dns.ts` for the adoption rules.
 */
const OWNERSHIP_PREFIX = "managed-by=";

export interface CfRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied?: boolean;
  comment?: string | null;
}

/** Exported so the test pins the exact predicate. */
export function isAdoptable(record: CfRecord): boolean {
  return (
    record.type === "CNAME" &&
    !(record.comment ?? "").includes(OWNERSHIP_PREFIX)
  );
}

const API = "https://api.cloudflare.com/client/v4";

async function cf<T>(
  fetch: FetchLike,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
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
  if (!res.ok || !parsed.success)
    throw new Error(
      `Cloudflare ${method} ${path}: HTTP ${res.status} ${(parsed.errors ?? []).map((e) => e.message).join("; ")}`,
    );
  return parsed.result as T;
}

export interface ReconcileContainerDnsArgs {
  zoneId: string;
  ownerTag: string;
  /** Names that must exist as CNAMEs to `target`. */
  desired: string[];
  target: string;
  /** The record kind written for `desired`. Default: a proxied CNAME (a tunnel). */
  recordType?: "CNAME" | "A";
  proxied?: boolean;
  /** Names that must not exist any more (ours only). */
  remove?: string[];
  apiToken: string;
  fetch: FetchLike;
  log?: (line: string) => void;
}

export async function reconcileContainerDns(
  a: ReconcileContainerDnsArgs,
): Promise<ContainerDnsResult> {
  const log = a.log ?? (() => {});
  const r: ContainerDnsResult = {
    created: [],
    adopted: [],
    updated: [],
    unchanged: [],
    deleted: [],
    refused: [],
  };
  const lookup = (name: string) =>
    cf<CfRecord[]>(
      a.fetch,
      a.apiToken,
      "GET",
      `/zones/${a.zoneId}/dns_records?name=${encodeURIComponent(name)}`,
    );
  const recordType = a.recordType ?? "CNAME";
  const proxied = a.proxied ?? true;
  const body = (name: string) => ({
    type: recordType,
    name,
    content: a.target,
    proxied,
    ttl: RECORD_TTL_AUTO,
    comment: a.ownerTag,
  });

  for (const name of a.desired) {
    const existing = await lookup(name);
    const mine = existing.find((x) => assertOwned(x, a.ownerTag));
    const others = existing.filter((x) => !assertOwned(x, a.ownerTag));
    const foreign = others.filter((x) => !isAdoptable(x));
    if (foreign.length) {
      for (const f of foreign)
        r.refused.push({
          name: f.name,
          comment: f.comment ?? "",
          type: f.type,
        });
      log(
        `refusing ${name}: ${foreign.length} record(s) not tagged ${a.ownerTag}`,
      );
      continue;
    }
    if (mine) {
      if (
        mine.type === recordType &&
        mine.content === a.target &&
        mine.proxied === proxied
      ) {
        r.unchanged.push(name);
      } else {
        await cf(
          a.fetch,
          a.apiToken,
          "PUT",
          `/zones/${a.zoneId}/dns_records/${mine.id}`,
          body(name),
        );
        r.updated.push(name);
        log(`updated ${recordType} ${name} → ${a.target}`);
      }
      continue;
    }
    const untagged = others[0];
    if (untagged) {
      // ONE untagged CNAME under the name: adopt it in place. A second one
      // would be a Cloudflare state that cannot exist (one CNAME per name).
      await cf(
        a.fetch,
        a.apiToken,
        "PUT",
        `/zones/${a.zoneId}/dns_records/${untagged.id}`,
        body(name),
      );
      r.adopted.push(name);
      log(
        `adopted untagged CNAME ${name} (was "${untagged.comment ?? ""}") → ${a.target}, now ${a.ownerTag}`,
      );
      continue;
    }
    await cf(
      a.fetch,
      a.apiToken,
      "POST",
      `/zones/${a.zoneId}/dns_records`,
      body(name),
    );
    r.created.push(name);
    log(`created ${recordType} ${name} → ${a.target}`);
  }

  for (const name of a.remove ?? []) {
    const existing = await lookup(name);
    for (const x of existing) {
      if (!assertOwned(x, a.ownerTag)) {
        r.refused.push({
          name: x.name,
          comment: x.comment ?? "",
          type: x.type,
        });
        log(`refusing to delete ${name}: not tagged ${a.ownerTag}`);
        continue;
      }
      await cf(
        a.fetch,
        a.apiToken,
        "DELETE",
        `/zones/${a.zoneId}/dns_records/${x.id}`,
      );
      r.deleted.push(name);
      log(`deleted CNAME ${name}`);
    }
  }
  return r;
}
