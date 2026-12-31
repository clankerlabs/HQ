import * as fs from "node:fs";
import * as path from "node:path";
import { resolveFleetFile } from "../fleet/fleet-file.ts";
import { parseFleetText } from "../fleet/read.ts";
import { hostVerb } from "./shared.ts";
import { flagString, type VerbContext } from "./context.ts";
import {
  egressHosts,
  fleetRepositories,
  readDockerfiles,
  readProviderPlugins,
} from "../egress/hosts.ts";
import { replicaRoot } from "../replica/replica.ts";
import { readImageSources } from "../egress/sources.ts";
import { readFeatureRequests } from "./features.ts";

/**
 * `egress hosts --host <id> [--fleet <file>] [--json]`: the hosts a host needs to reach
 * (egress/hosts.ts), one per line, ready to paste into an allowlist; `--json` adds why each is
 * there. The fleet file is the one a verb finds when given none; without one the repositories'
 * hosts are left out, and stderr says so.
 */
export async function egressHostsVerb(ctx: VerbContext): Promise<number> {
  const { io, flags } = ctx;
  const { spec } = hostVerb(
    ctx,
    "egress hosts needs --host <id> [--fleet <file>] [--devcontainer <file>] [--json]",
  );
  // The image downloads are the Features' the file asks for; without a file, every default Feature's.
  const devcontainer = flagString(flags, "devcontainer");
  const features = devcontainer
    ? readFeatureRequests(path.resolve(devcontainer)).map((r) => r.name)
    : undefined;
  const given = flagString(flags, "fleet");
  const fleetPath = path.resolve(resolveFleetFile(given));
  let fleet: ReturnType<typeof fleetRepositories> | undefined;
  if (fs.existsSync(fleetPath)) {
    const parsed = parseFleetText(
      fs.readFileSync(fleetPath, "utf8"),
      fleetPath,
    );
    if (!parsed.fleet) {
      for (const e of parsed.errors) io.err(`error: ${e}`);
      return 1;
    }
    fleet = fleetRepositories(parsed.fleet);
  } else if (given !== undefined) {
    io.err(`error: ${fleetPath} does not exist`);
    return 1;
  } else {
    io.err(
      `note: no fleet file at ${fleetPath}, so the repositories' hosts are not listed (pass --fleet <file>)`,
    );
  }
  const hosts = egressHosts({
    spec,
    sources: readImageSources(replicaRoot(), features),
    dockerfiles: readDockerfiles(spec),
    repositories: fleet?.repositories,
    discovers: fleet?.discovers,
    plugins: readProviderPlugins(),
  });
  if (flags.json === true)
    io.out(JSON.stringify({ host: spec.id, hosts }, null, 2));
  else for (const h of hosts) io.out(h.host);
  return 0;
}
