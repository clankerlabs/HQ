import { dnsProvider } from "../providers/dns/index.ts";
import type { DnsTarget } from "../providers/dns/types.ts";
import {
  appHostname,
  appRoutedByTraefik,
  hostServesApp,
  podGateDefaults,
} from "../schema/gateway-config.ts";
import type { HostSpec } from "../schema/host.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import { gatewayTunnelRole } from "./layout.ts";

/**
 * The web app's public name (`app.<first dns zone>`) on a host that serves the app itself
 * (`gateway.app.serve: host`).
 *
 * It is written AFTER a converge whose app answered, never before: the name may be serving people from
 * somewhere else until that moment (a static site), and it moves only to an app that is there. For the same
 * reason it is an idempotent, tagged write like a pod's name and not a resource of the host's stack, which
 * is applied first. The rules of that write hold here too: one untagged CNAME is taken over, and what it
 * pointed at is printed so that it can be put back; a record tagged by anything else is left alone.
 */
interface AppRecordDeps {
  spec: HostSpec;
  secrets: Record<string, string>;
  fetch: FetchLike;
  log: (line: string) => void;
}

/** A provider that writes one record per name is one the engine can read a name from (Cloudflare). */
function writesNames(spec: HostSpec): boolean {
  return dnsProvider(spec).readHostRecord !== undefined;
}

export async function publishAppRecord(
  d: AppRecordDeps & { target: DnsTarget | undefined },
): Promise<void> {
  const { spec, target } = d;
  if (!spec.gateway || spec.gateway.remote) return;
  // One host of a cluster writes the name they share, as it does the gateway's.
  if (gatewayTunnelRole(spec) === "replica") return;
  const name = appHostname(spec);
  if (!hostServesApp(spec)) {
    try {
      await withdrawAppRecord(d);
    } catch (e) {
      // A host that serves no app asks nothing of its zone: not reading it is no reason to fail a converge.
      d.log(
        `::warning::app: the record of ${name} could not be read (${(e as Error).message})`,
      );
    }
    return;
  }
  // The tailnet device serves the app: there is no record to write.
  if (!appRoutedByTraefik(spec)) return;
  if (!writesNames(spec) || !target) {
    d.log(
      `app: this host serves the web app at ${podGateDefaults(spec).appOrigin} — ${name} must resolve to this host the way ${spec.gateway.host} does; the engine writes no record for it on this host (a wildcard record for the zone covers it)`,
    );
    return;
  }
  await writeName(d, target, name, {
    what: "app",
    lost: "so people do not reach the app this host serves",
    undo: "set `gateway.app.serve: external`, converge, and point it there again",
    done: `this host serves the web app at ${podGateDefaults(spec).appOrigin}`,
  });
}

/** One name of this host, by the rules above: `what` starts each line of it. */
async function writeName(
  d: AppRecordDeps,
  target: DnsTarget,
  name: string,
  say: { what: string; lost: string; undo: string; done: string },
): Promise<void> {
  const { spec } = d;
  const dns = dnsProvider(spec);
  const before = await dns.readHostRecord!(spec, d.secrets, d.fetch, name);
  const result = await dns.reconcile({
    spec,
    secrets: d.secrets,
    fetch: d.fetch,
    log: d.log,
    zone: zoneOf(spec, name),
    desired: [name],
    remove: [],
    target,
  });
  for (const f of result.refused)
    d.log(
      `::warning::${say.what}: ${name} has a record that is not this host's (${f.type}, comment "${f.comment}"): left as it is, ${say.lost}`,
    );
  if (result.refused.length) return;
  if (before && before.content !== target.content)
    d.log(
      `${say.what}: ${name} pointed at ${before.content} (${before.type}) until now; to go back, ${say.undo}`,
    );
  d.log(`${say.what}: ${say.done}`);
}

const zoneOf = (spec: HostSpec, name: string): string =>
  spec.dns.zones.find((z) => name === z || name.endsWith(`.${z}`)) ??
  spec.dns.zones[0]!;

/**
 * The public name of the tools server (`gateway.tools.host`), written after the converge that started it:
 * until then the server is not routed, so its first-time setup is never on a public address. `gone` is
 * the name an earlier converge routed and this one no longer does.
 */
export async function publishToolsRecord(
  d: AppRecordDeps & {
    target: DnsTarget | undefined;
    gone?: string | undefined;
  },
): Promise<void> {
  const { spec, target, gone } = d;
  if (gone && writesNames(spec)) await removeName(d, gone);
  const name = spec.gateway?.tools?.host;
  if (!name) return;
  if (!writesNames(spec) || !target) {
    d.log(
      `tools server: ${name} must resolve to this host the way ${spec.gateway!.host} does; the engine writes no record for it on this host (a wildcard record for the zone covers it)`,
    );
    return;
  }
  await writeName(d, target, name, {
    what: "tools server",
    lost: "so nobody reaches the tools server",
    undo: "drop `gateway.tools`, converge, and point it there again",
    done: `it answers at https://${name}`,
  });
}

/** The public name of the check cache (`gateway.checkCache.host`), written once the cache answers. */
export async function publishCheckCacheRecord(
  d: AppRecordDeps & {
    target: DnsTarget | undefined;
    ready: boolean;
    gone?: string | undefined;
  },
): Promise<void> {
  const { spec, target, gone } = d;
  if (gone && writesNames(spec)) await removeName(d, gone);
  const name = spec.gateway?.checkCache?.host;
  if (!name || !d.ready) return;
  if (!writesNames(spec) || !target) {
    d.log(
      `check cache: ${name} must resolve to this host; the engine writes no record for it on this host (a wildcard record for the zone covers it)`,
    );
    return;
  }
  await writeName(d, target, name, {
    what: "check cache",
    lost: "so no pipeline reaches the cache and every check runs",
    undo: "drop `gateway.checkCache`, converge, and point it there again",
    done: `it answers at https://${name}`,
  });
}

/** `host down`: the names this host wrote after a converge go with it. */
export async function removeHostNames(d: AppRecordDeps): Promise<void> {
  if (hostServesApp(d.spec)) await removeAppRecord(d);
  const tools = d.spec.gateway?.tools?.host;
  if (tools && writesNames(d.spec)) await removeName(d, tools);
  const cache = d.spec.gateway?.checkCache?.host;
  if (cache && writesNames(d.spec)) await removeName(d, cache);
}

/** Removes a name when its record is this host's. */
async function removeName(d: AppRecordDeps, name: string): Promise<void> {
  await dnsProvider(d.spec).reconcile({
    spec: d.spec,
    secrets: d.secrets,
    fetch: d.fetch,
    log: d.log,
    zone: zoneOf(d.spec, name),
    desired: [],
    remove: [name],
    target: undefined,
  });
}

/** A host that no longer serves the app gives its name up: only a record that is this host's and points at it. */
async function withdrawAppRecord(
  d: AppRecordDeps & { target: DnsTarget | undefined },
): Promise<void> {
  const { spec, target } = d;
  if (!writesNames(spec) || !target) return;
  const name = appHostname(spec);
  const now = await dnsProvider(spec).readHostRecord!(
    spec,
    d.secrets,
    d.fetch,
    name,
  );
  if (now?.content !== target.content) return;
  await removeAppRecord(d);
}

/** Remove the app's name when it is this host's (`host down`, or `app.serve` back to `external`). */
export async function removeAppRecord(d: AppRecordDeps): Promise<void> {
  const { spec } = d;
  if (!spec.gateway || spec.gateway.remote || !writesNames(spec)) return;
  if (gatewayTunnelRole(spec) === "replica") return;
  await removeName(d, appHostname(spec));
}
