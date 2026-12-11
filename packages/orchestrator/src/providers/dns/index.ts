import type { HostSpec } from "../../schema/host.js";
import { secretName } from "../../schema/refs.js";
import type { ProviderContext } from "../context.js";
import type { FetchLike } from "../ingress/cloudflare-tunnel.js";
import { dnsOwnerTag, gatewayTunnelRole } from "../../host/layout.js";
import {
  declareHostRecords as declareCloudflareHostRecords,
  declarePodRecords as declareCloudflarePodRecords,
  podRecordName,
  readRecord,
  resolveZoneId,
} from "./cloudflare.js";
import { RESOURCE_CLOUDFLARE_TOKEN } from "./resource-token.js";
import { reconcileContainerDns } from "./cloudflare-records.js";
import { declareRoute53Wildcards } from "./route53.js";
import { AWS_PROVIDER_KEY } from "../compute/aws.js";
import {
  CUSTOM_NAME_PREFIX,
  customEnv,
  customResourceName,
  customSecretRefs,
  declareCustomHostRecords,
  declareCustomPodRecords,
} from "../custom.js";
import type { ContainerDnsResult, DnsTarget } from "./types.js";

/** What a provider needs to write or remove the records of containers. */
interface ReconcileRequest {
  spec: HostSpec;
  secrets: Record<string, string>;
  fetch: FetchLike;
  log: (line: string) => void;
  zone: string;
  /** Names that must exist, pointing at `target`. */
  desired: string[];
  /** Names that must not exist any more (this host's own records only). */
  remove: string[];
  /** What the names point at (the ingress's answer); absent when removing only. */
  target: DnsTarget | undefined;
}

/**
 * THE DNS SEAM. Where the host's names are written is one of these objects; no
 * other file reaches a DNS vendor's API (`tests/no-vendor-branches.test.ts`).
 * Host records (the gateway's) are program resources; container records are
 * idempotent TAGGED API writes (`reconcile`): the safety is in the code, a
 * record is touched only if it carries this host's ownership tag.
 */
export interface DnsProvider {
  readonly id: HostSpec["dns"]["provider"];
  /** The secret references the provider needs, with why (preflight report). */
  preflightSecrets(spec: HostSpec): { ref: string | undefined; why: string }[];
  /**
   * What the PROGRAM's provider needs for DNS-related resources (the gateway
   * record, a bucket), as environment for the infrastructure binary. Joins the
   * one-value-per-variable check with the other seams (`providers/program-env.ts`).
   */
  programEnv(
    spec: HostSpec,
    get: (ref: string) => string | undefined,
  ): Record<string, string | undefined>;
  /** The infrastructure provider packages the program initialises for DNS (keys of `providerPins`). */
  providerKeys(spec: HostSpec): string[];
  /** RUNNER SIDE: the zone ids the program's host records need (zone name → id). */
  resolveZones(
    spec: HostSpec,
    secrets: Record<string, string>,
    fetch: FetchLike,
  ): Promise<Record<string, string>>;
  /** The host-level records of the program (the gateway's), if the provider writes any. */
  declareHostRecords(
    ctx: ProviderContext,
    target: {
      tunnelId: import("@pulumi/pulumi").Output<string> | undefined;
      /** The tunnel a gateway cluster shares, when this host owns it: the gateway's name points at it, not at the host's own. */
      gatewayTunnelId?: import("@pulumi/pulumi").Output<string> | undefined;
      serverIp: import("@pulumi/pulumi").Output<string> | undefined;
    },
  ): void;
  /**
   * RUNNER SIDE: what a host-level name (the gateway's) points at right now, read from the provider,
   * or undefined when there is no record. Absent for a provider that cannot be read (`manual`, ...).
   */
  readHostRecord?(
    spec: HostSpec,
    secrets: Record<string, string>,
    fetch: FetchLike,
    name: string,
  ): Promise<{ type: string; content: string } | undefined>;
  /** RUNNER SIDE: make the records match (or, with `desired` empty, remove them). */
  reconcile(r: ReconcileRequest): Promise<ContainerDnsResult>;
  /**
   * How one developer's names are written: `api` (this provider's `reconcile`
   * calls its vendor), `program` (resources of the developer's own small
   * program, `declarePodRecords`, applied by the infrastructure binary), or
   * `none` (a wildcard or the owner covers them; `reconcile` only says so).
   */
  podRecords(spec: HostSpec): "api" | "program" | "none";
  /** The host program holds a record of this provider that is protected against deletion (`host down` lifts it first). */
  protectsHostRecords(spec: HostSpec): boolean;
  /** PROGRAM SIDE, `podRecords: "program"`: one resource per name the developer holds now. */
  declarePodRecords?(
    ctx: ProviderContext,
    pod: { names: string[]; zone: string; target: DnsTarget },
  ): void;
  /** RUNNER SIDE, `podRecords: "program"`: what the developer's program needs around it. */
  podProgram?: PodProgramSupport;
}

/** What a provider that declares per-developer names in a program tells the runner. */
interface PodProgramSupport {
  /** The logical resource name of a hostname's record (so a plan step is reported by hostname). */
  recordName(hostname: string): string;
  /** The hostname a logical resource name is the record of (a deleted name is reported by hostname too). */
  hostnameOf(resource: string): string;
  /** The child's environment: where the provider package finds its credential. */
  env(
    spec: HostSpec,
    secrets: Readonly<Record<string, string>>,
    home: string,
  ): Record<string, string | undefined>;
  /** The secrets the program receives: only what DNS needs, never the host's store. */
  secrets(
    spec: HostSpec,
    secrets: Readonly<Record<string, string>>,
  ): Record<string, string>;
  /** Values resolved on the runner that the program needs as input (zone ids). */
  input?(
    spec: HostSpec,
    zone: string,
    secrets: Readonly<Record<string, string>>,
    fetch: FetchLike,
  ): Promise<{ zoneIds?: Record<string, string> }>;
  /**
   * Remove what an EARLIER way of writing left under these names (tagged API
   * records), so the program can create them. Only this host's own records are
   * touched. Returns the names it removed.
   */
  cleanupLegacy?(r: {
    spec: HostSpec;
    secrets: Readonly<Record<string, string>>;
    fetch: FetchLike;
    log: (line: string) => void;
    zone: string;
    names: string[];
  }): Promise<string[]>;
}

const cloudflare: DnsProvider = {
  id: "cloudflare",
  preflightSecrets: (spec) => [
    { ref: spec.dns.tokenFrom, why: "writes tagged records in dns.zones" },
  ],
  programEnv: (spec, get) =>
    spec.gateway || spec.resources.r2.length
      ? { CLOUDFLARE_API_TOKEN: get(spec.dns.tokenFrom) }
      : {},
  providerKeys: (spec) => (spec.gateway ? ["cloudflare"] : []),
  podRecords: (spec) => (spec.dns.records === "program" ? "program" : "api"),
  // A replica of a gateway's tunnel owns no record: the owner's stays untouched by it.
  protectsHostRecords: (spec) =>
    !!spec.gateway &&
    !spec.gateway.remote &&
    gatewayTunnelRole(spec) !== "replica",
  declarePodRecords: (ctx, pod) => {
    declareCloudflarePodRecords(ctx, pod);
  },
  podProgram: {
    recordName: podRecordName,
    hostnameOf: (resource) => resource.replace(/^dns-/, ""),
    // The records always go through an explicit provider built from the DNS
    // token (below), so the state home's own token is never what writes them;
    // a home that is not this vendor's still needs the package initialised.
    env: (spec, secrets, home) =>
      home === "cloudflare"
        ? {}
        : { CLOUDFLARE_API_TOKEN: secrets[secretName(spec.dns.tokenFrom)] },
    secrets: (spec, secrets) => {
      const token = secrets[secretName(spec.dns.tokenFrom)];
      const out: Record<string, string> = {};
      if (token) out[RESOURCE_CLOUDFLARE_TOKEN] = token;
      return out;
    },
    input: async (spec, zone, secrets, fetch) => {
      const apiToken = secrets[secretName(spec.dns.tokenFrom)];
      if (!apiToken)
        throw new Error(`dns.tokenFrom ${spec.dns.tokenFrom} is not resolved`);
      return {
        zoneIds: { [zone]: await resolveZoneId({ zone, apiToken, fetch }) },
      };
    },
    cleanupLegacy: async (r) => {
      const apiToken = r.secrets[secretName(r.spec.dns.tokenFrom)];
      if (!apiToken || !r.names.length) return [];
      const zoneId = await resolveZoneId({
        zone: r.zone,
        apiToken,
        fetch: r.fetch,
      });
      const done = await reconcileContainerDns({
        zoneId,
        ownerTag: dnsOwnerTag(r.spec),
        desired: [],
        target: "",
        remove: r.names,
        apiToken,
        fetch: r.fetch,
        log: r.log,
      });
      for (const f of done.refused)
        r.log(
          `::warning::dns: ${f.name} (${f.type}, comment "${f.comment}") is not this host's record — left in place; the name cannot be created until it is gone`,
        );
      return done.deleted;
    },
  },
  resolveZones: async (spec, secrets, fetch) => {
    const zoneIds: Record<string, string> = {};
    if (
      spec.gateway &&
      !spec.gateway.remote &&
      gatewayTunnelRole(spec) !== "replica"
    ) {
      const host = spec.gateway.host;
      const zone = spec.dns.zones.find(
        (z) => host === z || host.endsWith(`.${z}`),
      )!;
      zoneIds[zone] = await resolveZoneId({
        zone,
        apiToken: secrets[secretName(spec.dns.tokenFrom)]!,
        fetch,
      });
    }
    return zoneIds;
  },
  readHostRecord: async (spec, secrets, fetch, name) => {
    const apiToken = secrets[secretName(spec.dns.tokenFrom)];
    const zone = spec.dns.zones.find(
      (z) => name === z || name.endsWith(`.${z}`),
    );
    if (!apiToken || !zone) return undefined;
    const zoneId = await resolveZoneId({ zone, apiToken, fetch });
    return readRecord({ zoneId, name, apiToken, fetch });
  },
  declareHostRecords: (ctx, target) => {
    declareCloudflareHostRecords(
      ctx,
      target.gatewayTunnelId ?? target.tunnelId,
    );
  },
  reconcile: async (r) => {
    const apiToken = r.secrets[secretName(r.spec.dns.tokenFrom)];
    if (!apiToken)
      throw new Error(`dns.tokenFrom ${r.spec.dns.tokenFrom} is not resolved`);
    const zoneId = await resolveZoneId({
      zone: r.zone,
      apiToken,
      fetch: r.fetch,
    });
    return reconcileContainerDns({
      zoneId,
      ownerTag: dnsOwnerTag(r.spec),
      desired: r.desired,
      target: r.target?.content ?? "",
      ...(r.target
        ? { recordType: r.target.type, proxied: r.target.proxied }
        : {}),
      ...(r.remove.length ? { remove: r.remove } : {}),
      apiToken,
      fetch: r.fetch,
      log: r.log,
    });
  },
};

/**
 * `dns.provider: manual` — the engine writes NO record and holds no DNS
 * credential: the owner creates the names (typically one wildcard record per
 * zone, at any DNS host) and the engine says which, once per run. The gateway's
 * name needs nothing from the program either.
 */
const manual: DnsProvider = {
  id: "manual",
  preflightSecrets: () => [],
  programEnv: () => ({}),
  providerKeys: () => [],
  podRecords: () => "none",
  protectsHostRecords: () => false,
  resolveZones: async () => ({}),
  declareHostRecords: () => {},
  reconcile: async (r) => {
    if (r.desired.length)
      r.log(
        `dns: provider is manual — nothing written. Make sure ${
          r.desired.length > 1 ? "these names resolve" : "this name resolves"
        }${r.target ? ` to ${r.target.content} (${r.target.type})` : " to this host"} (one wildcard record for ${r.zone} covers them): ${r.desired.join(", ")}`,
      );
    if (r.remove.length)
      r.log(
        `dns: provider is manual — nothing removed. These names are no longer served: ${r.remove.join(", ")}`,
      );
    return {
      created: [],
      adopted: [],
      updated: [],
      unchanged: [],
      deleted: [],
      refused: [],
    };
  },
};

const NOTHING_CHANGED: ContainerDnsResult = {
  created: [],
  adopted: [],
  updated: [],
  unchanged: [],
  deleted: [],
  refused: [],
};

/** `dns.provider: route53` — one wildcard record per zone in the host program; nothing per name. */
const route53: DnsProvider = {
  id: "route53",
  preflightSecrets: () => [],
  programEnv: () => ({}),
  providerKeys: () => [AWS_PROVIDER_KEY],
  podRecords: () => "none",
  protectsHostRecords: () => false,
  resolveZones: async () => ({}),
  declareHostRecords: (ctx, target) =>
    declareRoute53Wildcards(ctx, target.serverIp),
  reconcile: async (r) => {
    if (r.desired.length)
      r.log(
        `dns: ${r.desired.length} name(s) are covered by the wildcard record of ${r.zone} — nothing written`,
      );
    return { ...NOTHING_CHANGED, unchanged: [...r.desired] };
  },
};

/**
 * `dns.provider: custom` — the owner's own module (providers/custom.ts). Its
 * host records are resources of the host program; with
 * `dns.custom.records: per-name` each developer's names are resources of that
 * developer's own program (dns/pod-program.ts), otherwise the module's wildcard
 * covers them.
 */
const custom: DnsProvider = {
  id: "custom",
  preflightSecrets: (spec) =>
    customSecretRefs(
      spec.dns.custom?.env ?? {},
      "writes records through your own provider module",
    ),
  programEnv: () => ({}),
  providerKeys: (spec) => Object.keys(spec.providers),
  podRecords: (spec) =>
    spec.dns.custom?.records === "per-name" ? "program" : "none",
  protectsHostRecords: () => false,
  podProgram: {
    recordName: customResourceName,
    hostnameOf: (resource) =>
      resource.startsWith(CUSTOM_NAME_PREFIX)
        ? resource.slice(CUSTOM_NAME_PREFIX.length)
        : resource,
    env: (spec, secrets) =>
      customEnv(spec.dns.custom?.env ?? {}, (ref) => secrets[secretName(ref)]),
    secrets: (spec, secrets) => {
      const wanted = new Set(
        Object.values(spec.dns.custom?.env ?? {}).map((ref) => secretName(ref)),
      );
      return Object.fromEntries(
        Object.entries(secrets).filter(([k]) => wanted.has(k)),
      );
    },
  },
  resolveZones: async () => ({}),
  declareHostRecords: (ctx, target) =>
    declareCustomHostRecords(ctx, { serverIp: target.serverIp }),
  declarePodRecords: (ctx, pod) => declareCustomPodRecords(ctx, pod),
  reconcile: async (r) => {
    if (r.desired.length)
      r.log(
        `dns: ${r.desired.length} name(s) are covered by the records your provider module keeps for ${r.zone} — nothing written`,
      );
    return { ...NOTHING_CHANGED, unchanged: [...r.desired] };
  },
};

const PROVIDERS: Record<HostSpec["dns"]["provider"], DnsProvider> = {
  cloudflare,
  route53,
  custom,
  manual,
};

export function dnsProvider(spec: HostSpec): DnsProvider {
  return PROVIDERS[spec.dns.provider];
}
