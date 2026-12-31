import { ingressProvider } from "../providers/ingress/index.ts";
import type { HostSpec } from "../schema/host.ts";
import { dnsProvider } from "../providers/dns/index.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import {
  assertNotReserved,
  type ContainerPlan,
  type PodPlan,
} from "../plan/plan.ts";
import { publicHostnames } from "./routes.ts";

/**
 * CONTAINER DNS: one proxied CNAME per public hostname, pointed at the
 * host's tunnel, written as idempotent, TAGGED API calls (docs/dns-ownership.md).
 * Not a program resource — N developers provisioning in parallel would
 * serialise on one stack and each provision would be an apply of the whole host.
 *
 * The safety is IN THE CODE, asserted before every PUT and every DELETE: a
 * record is ours iff its `comment` is this host's tag
 * (`managed-by=factory/<host>`, `layout.ts`). A record is never matched by
 * name alone, so a record that merely shares the name is never overwritten.
 *
 * ADOPTION: an untagged `dev-<user>` record is a CNAME under a name
 * we want, carrying NO ownership tag (a free-text comment, for example one
 * written by hand or by an earlier tool). On the
 * first provision it is UPDATED in place — tag added, content set — never
 * duplicated beside a second record. Adoption is deliberately narrow:
 *   - only a CNAME (an A/TXT record under the name is someone's real record);
 *   - only a comment that carries no `managed-by=` at all — a record tagged
 *     by ANOTHER host/tool is foreign and refused, exactly as before.
 * Removal never adopts: teardown deletes what is ours and reports the rest.
 */
export {
  isAdoptable,
  reconcileContainerDns,
} from "../providers/dns/cloudflare-records.ts";
export type { ContainerDnsResult } from "../providers/dns/types.ts";
import type { ContainerDnsResult, DnsTarget } from "../providers/dns/types.ts";
import {
  reconcilePodProgram,
  type PodProgramDeps,
} from "../providers/dns/pod-program.ts";

/**
 * What a publish or a removal is FOR: one container (its plan's public
 * hostnames) or a POD (the UNION of every member's public names,
 * `PodPlan.hostnames`, published ONCE at provision and never touched by a
 * switch — a switch moves the Traefik file, not a record — plus `prune`,
 * the names departed members held EXCLUSIVELY, removed with the same
 * tagged-only rule a teardown uses). A name in both `hostnames` and `prune`
 * stays: it is still someone's.
 */
export type DnsSubject =
  | { plan: ContainerPlan }
  | {
      pod: Pick<PodPlan, "zone" | "hostnames"> & { project?: string };
      prune?: string[] | undefined;
    };

/** The developer's project: the stage of a per-developer DNS program. */
function dnsProject(s: DnsSubject): string | undefined {
  return "pod" in s ? s.pod.project : s.plan.project;
}

/** What a DNS provider that declares names in a program needs from the caller. */
export type DnsProgramDeps = PodProgramDeps;

/** One developer's names through their own program (`podRecords: "program"`). */
async function reconcileInProgram(
  c: DnsSubject & {
    spec: HostSpec;
    secrets: Record<string, string>;
    fetch: FetchLike;
    log: (line: string) => void;
    deps?: DnsProgramDeps | undefined;
  },
  desired: string[],
  remove: string[],
  target: DnsTarget | undefined,
): Promise<ContainerDnsResult> {
  const project = dnsProject(c);
  if (!c.deps || !project)
    throw new Error(
      `dns.provider ${c.spec.dns.provider} keeps each developer's names in a program of their own: this verb did not say whose (no project) or how to run it`,
    );
  return reconcilePodProgram({
    spec: c.spec,
    secrets: c.secrets,
    fetch: c.fetch,
    log: c.log,
    project,
    zone: dnsZone(c),
    desired,
    remove,
    target,
    deps: c.deps,
  });
}

/** The names a publish writes, deduplicated in order. */
export function dnsDesired(s: DnsSubject): string[] {
  return "pod" in s ? uniq(s.pod.hostnames) : publicHostnames(s.plan);
}

/** The names a publish also removes (a pod's `prune`, minus anything still desired). */
export function dnsPrune(s: DnsSubject): string[] {
  if (!("pod" in s) || !s.prune?.length) return [];
  const keep = new Set(dnsDesired(s));
  return uniq(s.prune).filter((h) => !keep.has(h));
}

function dnsZone(s: DnsSubject): string {
  return "pod" in s ? s.pod.zone : s.plan.zone;
}

/**
 * The names a pod's previous record held that the current plan does not —
 * departed members' EXCLUSIVE names (a name another member still renders is
 * in `current` and survives). What fleet-sync passes as `prune`.
 */
export function departedHostnames(
  previous: readonly string[],
  current: readonly string[],
): string[] {
  const keep = new Set(current.map((h) => h.toLowerCase()));
  return uniq([...previous]).filter((h) => !keep.has(h.toLowerCase()));
}

function uniq(xs: readonly string[]): string[] {
  return [...new Set(xs)];
}

/**
 * The container-level entry points. `publish` on provision/sync, `remove`
 * on teardown/purge. Both no-op on `ingress: none` (no tunnel → no target →
 * no record) and log what was refused rather than failing: a foreign record
 * is the OWNER's to sort out, and the container is up regardless.
 */
export async function publishContainerDns(
  c: DnsSubject & {
    spec: HostSpec;
    tunnelId: string | undefined;
    /** The host's public address (the stack's `serverIp`): what a host serving the web itself points its names at. */
    serverIp?: string | undefined;
    secrets: Record<string, string>;
    fetch: FetchLike;
    log: (line: string) => void;
    /** For a provider whose names are program resources. */
    deps?: DnsProgramDeps | undefined;
  },
): Promise<ContainerDnsResult | undefined> {
  const target = ingressProvider(c.spec).dnsTarget(c.tunnelId, c.serverIp);
  if (!ingressProvider(c.spec).publishesNames || !target) {
    c.log("dns: host has no public ingress — no records to publish");
    return undefined;
  }
  const desired = dnsDesired(c);
  const prune = dnsPrune(c);
  // Belt and braces with planContainer/planPod: the gateway's record carries
  // this host's ownership tag, so without this a colliding name would be
  // ADOPTED here and deleted by removeContainerDns.
  assertNotReserved([...desired, ...prune], c.spec);
  // A program declares exactly the names held now; a pruned name is simply
  // no longer declared.
  if (dnsProvider(c.spec).podRecords(c.spec) === "program")
    return reconcileInProgram(c, desired, prune, target);
  const result = await dnsProvider(c.spec).reconcile({
    spec: c.spec,
    secrets: c.secrets,
    fetch: c.fetch,
    log: c.log,
    zone: dnsZone(c),
    desired,
    remove: prune,
    target,
  });
  for (const f of result.refused)
    c.log(
      `::warning::dns: ${f.name} (${f.type}, comment "${f.comment}") is not managed by this factory — left untouched; the hostname may not reach this container`,
    );
  return result;
}

export async function removeContainerDns(
  c: DnsSubject & {
    spec: HostSpec;
    secrets: Record<string, string>;
    fetch: FetchLike;
    log: (line: string) => void;
    /** For a provider whose names are program resources. */
    deps?: DnsProgramDeps | undefined;
  },
): Promise<ContainerDnsResult | undefined> {
  if (!ingressProvider(c.spec).publishesNames) return undefined;
  // A whole-pod removal takes the union AND anything still to prune.
  const remove = uniq([
    ...dnsDesired(c),
    ...("pod" in c ? (c.prune ?? []) : []),
  ]);
  assertNotReserved(remove, c.spec);
  if (dnsProvider(c.spec).podRecords(c.spec) === "program")
    return reconcileInProgram(c, [], remove, undefined);
  const result = await dnsProvider(c.spec).reconcile({
    spec: c.spec,
    secrets: c.secrets,
    fetch: c.fetch,
    log: c.log,
    zone: dnsZone(c),
    desired: [],
    remove,
    target: undefined,
  });
  for (const f of result.refused)
    c.log(
      `::warning::dns: ${f.name} is not managed by this factory — left in place`,
    );
  return result;
}
