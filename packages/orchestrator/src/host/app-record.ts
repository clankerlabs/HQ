import { dnsProvider } from "../providers/dns/index.js";
import type { DnsTarget } from "../providers/dns/types.js";
import {
  appHostname,
  appRoutedByTraefik,
  hostServesApp,
  podGateDefaults,
} from "../schema/gateway-config.js";
import type { HostSpec } from "../schema/host.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import { gatewayTunnelRole } from "./layout.js";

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
  const dns = dnsProvider(spec);
  const before = await dns.readHostRecord!(spec, d.secrets, d.fetch, name);
  const result = await dns.reconcile({
    spec,
    secrets: d.secrets,
    fetch: d.fetch,
    log: d.log,
    zone: spec.dns.zones[0]!,
    desired: [name],
    remove: [],
    target,
  });
  for (const f of result.refused)
    d.log(
      `::warning::app: ${name} has a record that is not this host's (${f.type}, comment "${f.comment}"): left as it is, so people do not reach the app this host serves`,
    );
  if (result.refused.length) return;
  if (before && before.content !== target.content)
    d.log(
      `app: ${name} pointed at ${before.content} (${before.type}) until now; to go back, set \`gateway.app.serve: external\`, converge, and point it there again`,
    );
  d.log(
    `app: this host serves the web app at ${podGateDefaults(spec).appOrigin}`,
  );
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
  await dnsProvider(spec).reconcile({
    spec,
    secrets: d.secrets,
    fetch: d.fetch,
    log: d.log,
    zone: spec.dns.zones[0]!,
    desired: [],
    remove: [appHostname(spec)],
    target: undefined,
  });
}
