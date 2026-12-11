import type { Automation, ExportedResource } from "../../host/engine.js";
import type { HostSpec } from "../../schema/host.js";
import { stateFor } from "../../infra/state.js";
import { engineModule } from "../../infra/workdir.js";
import { customModules, resolveModule, specDirOf } from "../custom.js";
import type { FetchLike } from "../ingress/cloudflare-tunnel.js";
import { dnsProvider } from "./index.js";
import type { ContainerDnsResult, DnsTarget } from "./types.js";

/**
 * PER-DEVELOPER NAMES AS RESOURCES. A DNS provider that says
 * `podRecords: "program"` has one developer's names declared in that
 * developer's own small program, applied by the same infrastructure binary as
 * the host: any DNS vendor with a provider package works, with no API client
 * of ours. The state is per developer (`<host app>-pods` / `<project>`), so
 * provisions do not serialise on the host and never apply it.
 *
 * The program declares exactly the names held NOW. A name that is gone is
 * deleted by the apply; a removal with nothing left removes the stage's
 * records. A provider that wrote these names another way
 * (`podProgram.cleanupLegacy`) has those records removed just before the
 * program creates the name, and on a removal — so a host moves from the old
 * way to this one by provisioning, one developer at a time.
 */
export interface PodProgramDeps {
  automation: Automation;
  env: NodeJS.ProcessEnv;
  /** The folder that holds `hosts/` (a module path's fallback base). */
  root: string;
}

export interface PodProgramRequest {
  spec: HostSpec;
  secrets: Record<string, string>;
  fetch: FetchLike;
  log: (line: string) => void;
  /** The developer's project (`dev-alice`): the stage. */
  project: string;
  zone: string;
  desired: string[];
  /** Names being given up (a removal, or a departed member's): legacy records under them go too. */
  remove: string[];
  target: DnsTarget | undefined;
  deps: PodProgramDeps;
}

const INFRASTRUCTURE = /^pulumi:(pulumi:Stack|providers:)/;

/** The app the per-developer programs of a host are kept under. */
export function podApp(hostApp: string): string {
  return `${hostApp}-pods`;
}

const logical = (urn: string) => urn.split("::").pop() ?? "";

function held(resources: readonly ExportedResource[]): string[] {
  return resources
    .filter((r) => !INFRASTRUCTURE.test(r.type))
    .map((r) => logical(r.urn));
}

export async function reconcilePodProgram(
  r: PodProgramRequest,
): Promise<ContainerDnsResult> {
  const { spec, deps } = r;
  const provider = dnsProvider(spec);
  const support = provider.podProgram;
  if (!support)
    throw new Error(
      `dns.provider ${provider.id} declares no per-developer records in a program`,
    );
  const base = stateFor(spec, deps.env);
  await base.prepare?.({ fetch: r.fetch });
  const app = podApp(base.app);
  const modules = customModules(spec);
  const extra = (await support.input?.(spec, r.zone, r.secrets, r.fetch)) ?? {};
  const stack = await deps.automation.open({
    stackName: `${app}/${r.project}`,
    envVars: {
      ...support.env(spec, r.secrets, base.home),
      ...base.env(),
    },
    entry: {
      app,
      stage: r.project,
      home: base.home,
      module: engineModule("./pod-dns-entry.ts"),
      exportName: "orchestratorPodDns",
      // A stage per developer, opened one after another: one install for all.
      sharedWorkdir: true,
      providerKeys: provider.providerKeys(spec).length
        ? provider.providerKeys(spec)
        : [provider.id],
      extraProviders: spec.providers,
      ...(modules.dns
        ? {
            bundles: {
              dns: resolveModule(modules.dns, specDirOf(spec, deps.root)),
            },
          }
        : {}),
      input: {
        spec,
        zone: r.zone,
        names: r.desired,
        target: r.target,
        ...extra,
      },
      secrets: support.secrets(spec, r.secrets),
    },
  });

  const result: ContainerDnsResult = {
    created: [],
    adopted: [],
    updated: [],
    unchanged: [],
    deleted: [],
    refused: [],
  };
  // A resource's logical name back to the hostname it is the record of.
  const known = [...new Set([...r.desired, ...r.remove])];
  const hostnameOf = (resource: string): string =>
    known.find((n) => support.recordName(n) === resource) ??
    support.hostnameOf(resource);
  const cleanup = async (names: string[]): Promise<string[]> =>
    names.length && support.cleanupLegacy
      ? support.cleanupLegacy({
          spec,
          secrets: r.secrets,
          fetch: r.fetch,
          log: r.log,
          zone: r.zone,
          names,
        })
      : [];
  const before = held((await stack.export()).resources);

  if (!r.desired.length || !r.target) {
    // Nothing to hold: remove the stage's records, and anything an earlier
    // way of writing left under the names being given up.
    if (before.length) {
      await stack.destroy();
      result.deleted = before.map(hostnameOf);
    }
    const legacy = await cleanup(r.remove);
    result.deleted = [...new Set([...result.deleted, ...legacy])];
    if (result.deleted.length)
      r.log(
        `dns: removed ${result.deleted.length} record(s) of ${r.project}: ${result.deleted.join(", ")}`,
      );
    return result;
  }

  const { steps } = await stack.preview();
  const touched = new Map<string, string>();
  for (const [op, type, urn] of steps) {
    if (INFRASTRUCTURE.test(type)) continue;
    touched.set(hostnameOf(logical(urn)), op);
  }
  // A name the program is about to create may still be held by a record the
  // earlier way wrote: this host's own, removed so the create can succeed.
  const creating = [...touched].filter(([, op]) => op === "create");
  const replaced = await cleanup([
    ...creating.map(([name]) => name),
    ...r.remove,
  ]);
  if (replaced.length)
    r.log(
      `dns: ${r.project}: replaced ${replaced.length} record(s) written the earlier way: ${replaced.join(", ")}`,
    );
  if (touched.size) await stack.up();
  for (const [name, op] of touched) {
    if (op === "create") result.created.push(name);
    else if (op === "delete") result.deleted.push(name);
    else result.updated.push(name);
  }
  const changed = new Set([...result.created, ...result.updated]);
  result.unchanged = r.desired.filter((n) => !changed.has(n));
  r.log(
    `dns: ${r.project}: ${result.created.length} created, ${result.updated.length} updated, ${result.deleted.length} removed, ${result.unchanged.length} unchanged`,
  );
  return result;
}
