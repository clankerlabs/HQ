import { ignoredInputs } from "../providers/ignored-inputs.js";
import { RESOURCE_CLOUDFLARE_TOKEN } from "../providers/dns/resource-token.js";
import { loadCustomModules } from "./custom-load.js";
import * as pulumi from "@pulumi/pulumi";
import * as cloudflare from "@pulumi/cloudflare";
import type { HostSpec } from "../schema/host.js";
import type { ProgramOptions } from "../providers/context.js";
import { buildHostProgram } from "../program.js";

/**
 * What the rendered entry's `run()` calls for a HOST (infra/workdir.ts). The
 * same program as ever (program.ts, providers/**, the logical names of
 * host/layout.ts); only the driver around it changed.
 *
 * The state migration's import map (host/migrate.ts) arrives as the secret
 * `__imports`: logical name → the id the cloud knows the live resource by. A
 * resource-level transform adds `opts.import` to exactly those resources, so
 * the first deploy ADOPTS them into the new state instead of creating them,
 * and the migration refuses to deploy at all unless the diff shows nothing
 * but those imports.
 */
export { RESOURCE_CLOUDFLARE_TOKEN } from "../providers/dns/resource-token.js";

/**
 * The key under which the migration's import map (logical name → provider id)
 * reaches the program. It rides with the secrets, in the child's environment
 * only: some ids ARE secrets (a random resource's id is its value).
 */
export const IMPORTS_KEY = "__imports";

/** The inputs a resource type never diffs on, as its provider declares them (providers/ignored-inputs.ts). */
export const adoptedIgnores = ignoredInputs;

export interface HostEntryInput {
  spec: HostSpec;
  zoneIds?: Record<string, string>;
  options?: ProgramOptions;
  /** The owner's own provider modules, bundled beside the entry (infra/automation.ts). */
  customModules?: Partial<Record<"compute" | "dns", string>>;
}

export async function orchestratorHost(
  input: HostEntryInput,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  const {
    [RESOURCE_CLOUDFLARE_TOKEN]: resourceCf,
    [IMPORTS_KEY]: importsJson,
    ...hostSecrets
  } = secrets;
  const imports: Record<string, string> = importsJson
    ? (JSON.parse(importsJson) as Record<string, string>)
    : {};
  const cfProvider = resourceCf
    ? new cloudflare.Provider("cloudflare-resources", { apiToken: resourceCf })
    : undefined;
  pulumi.runtime.registerResourceTransform((args) => {
    if (args.custom === false || args.type.startsWith("pulumi:providers:"))
      return undefined;
    const opts: pulumi.ResourceOptions = { ...args.opts };
    const id = imports[args.name];
    if (id) (opts as { import?: string }).import = id;
    const ignored = adoptedIgnores(args.type);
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
  })() as Promise<Record<string, unknown>>;
}
