import {
  egressHosts,
  readDockerfiles,
  readProviderPlugins,
} from "../egress/hosts.ts";
import { readImageSources } from "../egress/sources.ts";
import { initHost } from "../init/init-host.ts";
import { loadHostSpec } from "../host/spec-file.ts";
import { replicaRoot } from "../replica/replica.ts";
import type { HostSpec } from "../schema/host.ts";
import { engineDeps } from "./shared.ts";
import { flagString, UsageError, type VerbContext } from "./context.ts";
import {
  gatherWhere,
  renderWhere,
  sandboxOf,
  THIS_MACHINE_HOST,
  type WhereInput,
} from "../where/where.ts";
import { defaultWhereProbes } from "../where/where-probes.ts";

/**
 * `where [--host <id>] [--skip-hosts] [--json]`: what this place can do (where.ts), and which place
 * to use. It reads and asks; it changes nothing. The hosts it asks are `egress hosts`' list for
 * `--host`, else for the host `hq init host --profile docker` writes (the live run's), without a fleet's
 * repositories; in a cloud sandbox none are asked unless `--host` names a file. Exit 0 whatever is found: the report says what is absent; `--json` is for agents.
 */
export async function whereVerb(ctx: VerbContext): Promise<number> {
  const { io, flags } = ctx;
  if (ctx.args.length > 0)
    throw new UsageError(
      `where takes no words (got ${ctx.args.map((a) => `\`${a}\``).join(" ")})`,
    );
  let hosts: WhereInput["hosts"];
  const probes = io.where ?? defaultWhereProbes(io.env);
  const given = flagString(flags, "host");
  if (flags["skip-hosts"] === true) hosts = { skipped: "--skip-hosts" };
  else if (!given && sandboxOf(probes).is === "yes")
    // A sandbox's network is the platform's, and each refusal is a line in the session's log: asked only on request.
    hosts = {
      skipped:
        "this is a cloud sandbox: `hq sandbox setup --platform <name>` lists the hosts its environment has to allow, and `--host <id>` asks a host file's",
    };
  else {
    let spec: HostSpec;
    if (given) {
      try {
        spec = loadHostSpec(given, engineDeps(io).root);
      } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return 1;
      }
    } else {
      const r = initHost({ dir: ".", profile: "docker", dryRun: true });
      if (!r.ok || !r.spec) {
        for (const e of r.errors) io.err(`error: ${e}`);
        return 1;
      }
      spec = r.spec;
    }
    const list = egressHosts({
      spec,
      sources: readImageSources(replicaRoot()),
      dockerfiles: readDockerfiles(spec),
      plugins: readProviderPlugins(),
    });
    hosts = given
      ? { of: given, from: "host-file", list }
      : { of: THIS_MACHINE_HOST, from: "profile-default", list };
  }
  const report = await gatherWhere({
    probes,
    hosts,
  });
  io.out(
    flags.json === true ? JSON.stringify(report, null, 2) : renderWhere(report),
  );
  return 0;
}
