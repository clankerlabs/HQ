/**
 * Publish or remove ONE developer's names for a host, and nothing else.
 *
 * Not a verb. `container provision` is this plus everything it does on the
 * host over ssh, and a mock cloud has no server to log in to; this
 * is the half a test against one can run for real: the per-developer DNS
 * program of a provider that declares names as resources.
 *
 *   node scripts/pod-dns-program.ts <host spec> publish <project> <address | tunnel:ID> <name>...
 *   node scripts/pod-dns-program.ts <host spec> remove  <project> [<name>...]
 *   node scripts/pod-dns-program.ts <host spec> sync    <address | tunnel:ID> <project>=<name>[,<name>]...
 *
 * `sync` publishes several developers' names in ONE process, one after the
 * other, the way the fleet sync does: their programs share one work folder.
 */
import {
  publishContainerDns,
  removeContainerDns,
} from "../src/container/dns.ts";
import { defaultDeps } from "../src/host/deps.ts";
import { loadHostSpec } from "../src/host/spec-file.ts";
import { stateFor } from "../src/infra/index.ts";
import { secretsProvider } from "../src/host/secrets.ts";
import { dnsProvider } from "../src/providers/dns/index.ts";

async function main(): Promise<void> {
  const [file, verb, project, ...rest] = process.argv.slice(2);
  if (
    !file ||
    !project ||
    (verb !== "publish" && verb !== "remove" && verb !== "sync")
  )
    throw new Error(
      "usage: pod-dns-program.ts <host spec> publish <project> <address> <name>... | remove <project> [<name>...] | sync <address> <project>=<name>[,<name>]...",
    );
  const deps = defaultDeps();
  const spec = loadHostSpec(file, deps.root);
  const zone = spec.dns.zones[0]!;
  // Only what the DNS provider asks of the store (a program gets no more).
  const provider = secretsProvider(spec, deps, stateFor(spec, deps.env));
  const secrets: Record<string, string> = {};
  const names = dnsProvider(spec)
    .preflightSecrets(spec)
    .map((s) => s.ref)
    .filter((r): r is string => !!r)
    .map((r) => r.replace(/^secret:/, ""));
  if (names.length) Object.assign(secrets, await provider.resolve(names));
  const common = {
    spec,
    secrets,
    fetch: deps.fetch,
    log: deps.log,
    deps,
  };
  const publish = (target: string, proj: string, hostnames: string[]) =>
    publishContainerDns({
      ...common,
      pod: { project: proj, zone, hostnames },
      tunnelId: target.startsWith("tunnel:")
        ? target.slice("tunnel:".length)
        : undefined,
      serverIp: target.startsWith("tunnel:") ? undefined : target,
    });
  if (verb === "sync") {
    // `project` is the target here: sync <target> <project>=<names>...
    for (const group of rest) {
      const [proj, list] = group.split("=");
      if (!proj || list === undefined)
        throw new Error(`sync: \`${group}\` is not <project>=<name>[,<name>]`);
      const result = await publish(
        project,
        proj,
        list.split(",").filter(Boolean),
      );
      console.log(JSON.stringify({ project: proj, ...result }));
    }
    return;
  }
  const result =
    verb === "publish"
      ? await publish(rest[0] ?? "", project, rest.slice(1))
      : await removeContainerDns({
          ...common,
          pod: { project, zone, hostnames: rest },
        });
  console.log(JSON.stringify(result));
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  process.exit(1);
});
