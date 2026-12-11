import * as fs from "node:fs";
import * as pulumi from "@pulumi/pulumi";
import type { AppDefinition } from "../index.js";
import type { Conventions } from "../schema/standard.js";
import { CROSS_OUTPUTS_ENV, makeContext } from "../index.js";
import { IMPORTS_KEY } from "./host-entry.js";
import { ENV_FILE_VARIABLE, ENV_OUTPUT, parseEnvOutput } from "./env-file.js";

/**
 * What the rendered entry's `run()` calls for a REPOSITORY (infra/workdir.ts):
 * load the pre-bundled config, build the run context over the app's secrets,
 * and call the stage's `run(ctx)`. The import map (the migration's adopted
 * resources) arrives as the secret `__imports`, like the host's.
 */
export interface RepoEntryInput {
  configModule: string;
  stage: string;
  /** The set's infrastructure conventions, resolved by the CLI side; absent = the engine's defaults. */
  conventions?: Conventions;
}

/** Every resource of a preview stage is deletable and deleted with it (never protected, never retained). */
export function registerPreviewTransform(): void {
  pulumi.runtime.registerResourceTransform((args) => {
    if (args.custom === false || args.type.startsWith("pulumi:providers:"))
      return undefined;
    return {
      props: args.props,
      opts: {
        ...args.opts,
        protect: false,
        retainOnDelete: false,
      } as pulumi.ResourceOptions,
    };
  });
}

export async function orchestratorRepo(
  input: RepoEntryInput,
  secrets: Record<string, string>,
  ctx: { app: string; stage: string },
): Promise<Record<string, unknown>> {
  const { [IMPORTS_KEY]: importsJson, ...appSecrets } = secrets;
  const imports: Record<string, string> = importsJson
    ? (JSON.parse(importsJson) as Record<string, string>)
    : {};
  if (Object.keys(imports).length)
    pulumi.runtime.registerResourceTransform((args) => {
      if (args.custom === false || args.type.startsWith("pulumi:providers:"))
        return undefined;
      const id = imports[args.name];
      if (!id) return undefined;
      return {
        props: args.props,
        opts: { ...args.opts, import: id } as pulumi.ResourceOptions,
      };
    });
  const mod = (await import(input.configModule)) as { default: AppDefinition };
  const def = mod.default;
  // The other apps' plain outputs the engine resolved for `dependsOn` (never a secret).
  const cross = JSON.parse(process.env[CROSS_OUTPUTS_ENV] ?? "{}") as Record<
    string,
    string
  >;
  const run = makeContext(def, ctx.stage, appSecrets, cross, input.conventions);
  // A preview stage holds nothing that outlives it: whatever a component marked
  // protected or retained, the resource is removed with the stage.
  if (run.preview) registerPreviewTransform();
  const out = (await def.run(run)) ?? {};
  const { [ENV_OUTPUT]: environment, ...outputs } = out as Record<
    string,
    unknown
  >;
  // The reserved `__env`: the infrastructure binary drops `_`-prefixed outputs
  // from its outputs file, so the program itself writes the environment, to
  // the 0600 file the engine names, once every value has resolved. The file is
  // the only place it goes; the returned outputs never carry it.
  const file = process.env[ENV_FILE_VARIABLE];
  if (environment !== undefined && file)
    return {
      ...outputs,
      // A hidden output: it keeps the program from finishing before the write.
      _envWritten: pulumi
        .output(environment as pulumi.Input<Record<string, unknown>>)
        .apply((value: Record<string, unknown>) => {
          fs.writeFileSync(file, `${JSON.stringify(parseEnvOutput(value))}\n`, {
            mode: 0o600,
          });
          return true;
        }),
    };
  return outputs;
}
