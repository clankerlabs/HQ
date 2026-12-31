import { ignoredInputs } from "../providers/ignored-inputs.ts";
import { RESOURCE_CLOUDFLARE_TOKEN } from "../providers/dns/resource-token.ts";
import { loadCustomModules } from "./custom-load.ts";
import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import type { HostSpec } from "../schema/host.ts";
import type { ProgramOptions } from "../providers/context.ts";
import { buildHostProgram } from "../host/program.ts";
import type { ComposeHostFacts } from "../runtime/compose/host-spec.ts";

/**
 * What the rendered entry's `run()` calls for a HOST (infra/workdir.ts). The
 * same program as ever (program.ts, providers/**, the logical names of
 * host/layout.ts); only the driver around it changed.
 */
/**
 * The key under which a repository's import map (logical name → provider id)
 * reaches its program (repo-entry.ts). It rides with the secrets, in the
 * child's environment only: some ids ARE secrets (a random resource's id is
 * its value). A host has none.
 */
export const IMPORTS_KEY = "__imports";

export interface HostEntryInput {
  spec: HostSpec;
  zoneIds?: Record<string, string>;
  options?: ProgramOptions;
  /** The owner's own provider modules, bundled beside the entry (infra/automation.ts). */
  customModules?: Partial<Record<"dns", string>>;
  /** The compose runtime's host facts, read on the runner (the program reads no engine file). */
  composeHost?: ComposeHostFacts;
  /** The machine a program handed over (`machine.provider: exec`), asked for on the runner before this ran. */
  machine?: { address: string };
}

export async function orchestratorHost(
  input: HostEntryInput,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  const { [RESOURCE_CLOUDFLARE_TOKEN]: resourceCf, ...hostSecrets } = secrets;
  const cfProvider = resourceCf
    ? new cloudflare.Provider("cloudflare-resources", { apiToken: resourceCf })
    : undefined;
  pulumi.runtime.registerResourceTransform((args) => {
    if (args.custom === false || args.type.startsWith("pulumi:providers:"))
      return undefined;
    const opts: pulumi.ResourceOptions = { ...args.opts };
    const ignored = ignoredInputs(args.type);
    if (ignored.length)
      opts.ignoreChanges = [...(opts.ignoreChanges ?? []), ...ignored];
    if (cfProvider && args.type.startsWith("cloudflare:") && !opts.provider)
      opts.provider = cfProvider;
    return { props: args.props, opts };
  });
  const custom = await loadCustomModules(input.customModules);
  return buildHostProgram({
    spec: input.spec,
    secrets: hostSecrets,
    zoneIds: input.zoneIds ?? {},
    ...(input.options ? { options: input.options } : {}),
    ...(custom ? { custom } : {}),
    ...(input.composeHost ? { composeHost: input.composeHost } : {}),
    ...(input.machine ? { machine: input.machine } : {}),
  })() as Promise<Record<string, unknown>>;
}
