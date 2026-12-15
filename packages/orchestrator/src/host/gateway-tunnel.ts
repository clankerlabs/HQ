import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { HostSpecSchema, type HostSpec } from "../schema/host.js";
import { gatewayTunnelName, type GatewayTunnelRole } from "./layout.js";
import { ingressProvider } from "../providers/ingress/index.js";

/** What this host does about its gateway's tunnel, as its ingress answers: `none` for an ingress with no tunnel to share. */
export function tunnelRole(spec: HostSpec): GatewayTunnelRole {
  return ingressProvider(spec).gatewayTunnelRole(spec);
}

/**
 * The tunnel a gateway CLUSTER shares (`gateway.cluster`), as the engine reads it from host specs.
 *
 * ONE gateway has ONE public name, and a name can point at ONE tunnel. Every host that serves the
 * gateway therefore runs a client of that tunnel, and Cloudflare sends each request to a client that
 * is up. Every host of the gateway names the same OWNER in `gateway.cluster.tunnelOwner`. The owner
 * (the host the field names, itself) creates the tunnel and the gateway's one DNS record. Every
 * other host is a REPLICA: it creates neither, and runs a client of the owner's tunnel. Left out, a
 * cluster keeps the gateway's name on each host's own tunnel, as a host with no cluster does. The credential travels nowhere: a
 * replica reads the tunnel's token from Cloudflare at converge time with the account token it holds
 * already, finding the tunnel by the gateway's name (`gatewayTunnelName`).
 *
 * The rules that need more than one spec (who the replicas of a host are, whether a fleet names a
 * valid owner) are here, over specs that are passed in or read from the folder the host specs live in.
 */

/** Every valid host spec in `dir` (`hosts/`), by file name order. A file that does not parse is not a host of any cluster: skipped. */
function readSpecs(dir: string): HostSpec[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .flatMap((f) => {
      try {
        const r = HostSpecSchema.safeParse(
          yaml.parse(fs.readFileSync(path.join(dir, f), "utf8")),
        );
        return r.success ? [r.data] : [];
      } catch {
        return [];
      }
    });
}

/** The replicas of `owner`: the hosts in `dir` that serve the same gateway and name `owner` as the owner of its tunnel. */
export function replicasOf(owner: HostSpec, dir: string): HostSpec[] {
  if (tunnelRole(owner) !== "owner") return [];
  return readSpecs(dir).filter(
    (s) =>
      s.id !== owner.id &&
      tunnelRole(s) === "replica" &&
      s.gateway!.cluster!.tunnelOwner === owner.id &&
      s.gateway!.host === owner.gateway!.host,
  );
}

/** What `host down` says to the owner of a tunnel while hosts still run a client of it. */
export function ownerDownRefusal(owner: HostSpec, up: HostSpec[]): string {
  const ids = up.map((r) => r.id);
  return (
    `orchestrator host down refuses: host ${owner.id} owns the tunnel of the gateway ${owner.gateway!.host}, ` +
    `and ${ids.length === 1 ? "this host still runs" : `these ${ids.length} hosts still run`} a client of it: ${ids.join(", ")}. ` +
    `Taking ${owner.id} down would delete the tunnel and the gateway's name under ${ids.length === 1 ? "it" : "them"}.\n` +
    `Run\n${ids.map((id) => `  orchestrator host down --host ${id} --yes`).join("\n")}\n` +
    `first, then \`orchestrator host down --host ${owner.id} --yes\` again.`
  );
}

/**
 * What is wrong with the tunnel ownership of the hosts of ONE fleet, read together: the hosts of one
 * gateway do not all name the same owner, the owner named is not a host of the fleet that serves that
 * gateway, or the hosts are not on one Cloudflare account. One line per problem, naming the hosts.
 */
export function gatewayTunnelProblems(
  hosts: Readonly<Record<string, HostSpec>>,
): string[] {
  const out: string[] = [];
  const all = Object.values(hosts);
  const byId = new Map(all.map((h) => [h.id, h]));
  const clustered = all.filter(
    (h) => h.gateway && !h.gateway.remote && h.gateway.cluster,
  );
  for (const g of [...new Set(clustered.map((h) => h.gateway!.host))].sort()) {
    const nodes = clustered.filter((h) => h.gateway!.host === g);
    const named = new Map(
      nodes.map((h) => [h.id, h.gateway!.cluster!.tunnelOwner]),
    );
    const owners = [...new Set([...named.values()])];
    if (owners.length === 1 && owners[0] === undefined) continue;
    if (owners.length > 1) {
      const list = nodes
        .map((h) => `${h.id} (${named.get(h.id) ?? "none"})`)
        .join(", ");
      out.push(
        `the hosts of the gateway ${g} do not name the same tunnel owner in \`gateway.cluster.tunnelOwner\`: ${list}. Every host of one gateway names the same host, or none names one`,
      );
      continue;
    }
    const ownerId = owners[0]!;
    const owner = byId.get(ownerId);
    if (!owner || !nodes.includes(owner)) {
      out.push(
        `the hosts of the gateway ${g} name ${ownerId} as the owner of its tunnel (\`gateway.cluster.tunnelOwner\`), which is not a host of this fleet that serves ${g} in a cluster (hosts: ${all.map((x) => x.id).join(", ")})`,
      );
      continue;
    }
    for (const h of nodes)
      if (h.ingress.accountId !== owner.ingress.accountId)
        out.push(
          `host ${h.id}: its Cloudflare account (\`ingress.accountId\`) is not ${ownerId}'s: a tunnel is found and run within one account, so the hosts of one gateway use the same one`,
        );
  }
  return out;
}

/** The lines `doctor` prints about a host's part in a gateway's tunnel (none for a host with no cluster). */
export function gatewayTunnelDoctorLine(spec: HostSpec): string | undefined {
  const role = tunnelRole(spec);
  if (role === "none" || !spec.gateway) return undefined;
  const name = gatewayTunnelName(spec.gateway.host);
  if (role === "owner")
    return `gateway ${spec.gateway.host}: this host owns the tunnel ${name} that the gateway's name points at, and runs a client of it beside its own; the other hosts of the gateway run a client of it too (\`gateway.cluster.tunnelOwner: ${spec.id}\`)`;
  const owner = spec.gateway.cluster!.tunnelOwner!;
  return `gateway ${spec.gateway.host}: this host runs a client of the tunnel ${name}, which ${owner} owns and writes the gateway's DNS record for; bring ${owner} up first (\`orchestrator host up --host ${owner}\`)`;
}
