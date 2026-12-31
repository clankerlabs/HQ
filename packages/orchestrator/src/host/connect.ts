import type { Fleet } from "../schema/fleet.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";
import type { HostRefResolvers, ResolvedHost } from "../fleet/host-ref.ts";
import { readFleet } from "../fleet/read.ts";
import { unreachableJoinErrors } from "../fleet/discover.ts";
import { parseDevcontainer } from "../fleet/parse-devcontainer.ts";
import { gatewayConnectDecls, type GatewayConnectDecl } from "./gateway.ts";

/**
 * What `host up|converge` reads from the FLEET beyond its repository list:
 * the connect-capable HTTP MCP servers (`agents.http[].connect`)
 * of every enabled container entry's dev-container file at its ref — the
 * gateway is the OAuth client for each, so the host converge must hand it
 * the list (`GATEWAY_CONNECT_SERVERS`), after the fleet file's own
 * `integrations[]`.
 *
 * This is the ONE online read a host-owner verb makes of a member's file,
 * and it is read the way the pod verbs read it (`fleet/read.ts`, cached per
 * run, `FACTORY_GITHUB_TOKEN` for a private repository). Two failures, told
 * apart on purpose:
 *
 *   - a file that was READ but does not resolve is THAT entry's problem (its
 *     own provision is refused the same way): a warning, and the entry
 *     declares no connect server until it is fixed;
 *   - a file that could NOT be read (the ref unresolved, no token for a
 *     private repository, GitHub down) is an ERROR, because configuring the
 *     gateway without a server it had yesterday — and recreating it — on a
 *     transient failure would be a silent change of what every developer
 *     can connect.
 */
export interface GatewayConnectRead {
  connect: GatewayConnectDecl[];
  warnings: string[];
  errors: string[];
  /** The fleet with its `discover` rules expanded — the repositories that gate sign-in. */
  fleet: Fleet;
}

export async function readGatewayConnect(
  fleet: Fleet,
  opts: {
    baseDir: string;
    label: string;
    host: ResolvedHost;
    resolvers?: HostRefResolvers;
  },
): Promise<GatewayConnectRead> {
  const parseFailed = new Set<string>();
  const read = await readFleet(fleet, {
    baseDir: opts.baseDir,
    label: opts.label,
    host: opts.host,
    ...(opts.resolvers ? { resolvers: opts.resolvers } : {}),
    parseDevcontainer: (input) => {
      const r = parseDevcontainer(input);
      if (r.status === "invalid") parseFailed.add(input.slug);
      return r;
    },
  });
  const warnings: string[] = [];
  // A rule that joined repositories and cannot be listed would narrow who may
  // sign in: the host verb stops instead.
  const errors: string[] = unreachableJoinErrors(read.discovery ?? []);
  const members: {
    slug: string;
    manifest: Pick<ResolvedManifest, "agents">;
  }[] = [];
  for (const repo of read.repos) {
    if (repo.kind !== "container") continue;
    const d = repo.devcontainer;
    if (d.status === "resolved") {
      members.push({ slug: repo.slug, manifest: d.manifest });
      continue;
    }
    const why = d.errors.join("; ");
    if (parseFailed.has(repo.slug))
      warnings.push(
        `${repo.slug}: its dev-container file does not resolve (${why}) — it declares no connect server until it is fixed`,
      );
    else
      errors.push(
        `${repo.slug}: its dev-container file could not be read (${why}) — the gateway's connect servers are built from every enabled entry's file, so the host verb stops here rather than configure the gateway without it`,
      );
  }
  const decls = gatewayConnectDecls(members, read.fleet.integrations);
  return {
    connect: decls.decls,
    warnings: [...warnings, ...decls.warnings],
    errors,
    fleet: read.fleet,
  };
}
