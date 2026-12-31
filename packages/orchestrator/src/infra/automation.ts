import * as fs from "node:fs";
import * as path from "node:path";
import { isInfrastructure } from "../host/stack.ts";
import {
  type Automation,
  type ExportedResource,
  type OpenStackArgs,
  type StackHandle,
} from "../host/deps.ts";
import type { Step } from "../host/dns-gate.ts";
import { InfraDriver, type DiffEvent, type InfraIo } from "./driver.ts";
import {
  bundleModule,
  prepareProgram,
  SECRETS_ENV,
  workdirFor,
} from "./workdir.ts";

/**
 * The engine's `Automation` seam (host/deps.ts): the StackHandle every host verb drives (preview, up,
 * destroy, outputs, export). The program runs in a process of its own, so `OpenStackArgs.entry` names its
 * module and input, and the resolved secrets ride in the child's environment only.
 */
/** An exported secret value, as the checkpoint spells it (a marker key + the ciphertext). */
export const SECRET_SIGNATURE = "4dabf18193072939515e22adb298388d";

/**
 * The stack's own outputs as an independent reader sees them: no decryption,
 * so a secret output renders as `[secret]` — exactly what the outputs gate
 * (scripts/no-secret-outputs.ts) looks for.
 */
export function rootOutputs(state: {
  resources: { type: string; outputs?: Record<string, unknown> }[];
}): Record<string, unknown> {
  const root = state.resources.find((r) => r.type === "pulumi:pulumi:Stack");
  const show = (v: unknown): unknown =>
    v && typeof v === "object" && SECRET_SIGNATURE in (v as object)
      ? "[secret]"
      : v;
  return Object.fromEntries(
    Object.entries(root?.outputs ?? {})
      .filter(([k]) => !k.startsWith("_"))
      .map(([k, v]) => [k, show(v)]),
  );
}

export function stepsFromDiff(events: readonly DiffEvent[]): Step[] {
  return events
    .filter((e) => e.op && e.op !== "same")
    .map((e): Step => [e.op, e.type ?? "", e.urn ?? ""]);
}

export interface AutomationOptions {
  io?: InfraIo;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export function orchestratorAutomation(o: AutomationOptions = {}): Automation {
  return {
    async open(args: OpenStackArgs): Promise<StackHandle> {
      const { entry } = args;
      const dir = workdirFor(entry.app, entry.stage, {
        ...process.env,
        ...args.envVars,
      });
      fs.mkdirSync(dir, { recursive: true });
      // The owner's own provider modules: bundled beside the program, over the same packages.
      const customModules: Record<string, string> = {};
      for (const [kind, source] of Object.entries(entry.bundles ?? {})) {
        if (!fs.existsSync(source))
          throw new Error(
            `the ${kind} provider module ${source} does not exist (\`${kind}.custom.module\` is relative to the host spec's folder)`,
          );
        customModules[kind] = path.join(dir, `custom-${kind}.cjs`);
        await bundleModule(source, customModules[kind]);
      }
      await prepareProgram(dir, {
        app: entry.app,
        stage: entry.stage,
        module: entry.module,
        exportName: entry.exportName,
        input: Object.keys(customModules).length
          ? { ...(entry.input as object), customModules }
          : entry.input,
        ...(entry.providers ? { providers: entry.providers } : {}),
      });
      const driver = new InfraDriver({
        app: entry.app,
        stage: entry.stage,
        cwd: dir,
        state: entry.state,
        env: {
          ...args.envVars,
          [SECRETS_ENV]: JSON.stringify(entry.secrets ?? {}),
        },
        ...(o.io ? { io: o.io } : {}),
        ...(o.fetch ? { fetch: o.fetch } : {}),
        ...(o.log ? { log: o.log } : {}),
      });
      const exportResources = async (): Promise<ExportedResource[]> =>
        (await driver.exportState()).resources.map((r) => ({
          urn: r.urn,
          type: r.type,
        }));
      return {
        async preview() {
          const steps = stepsFromDiff(await driver.diff());
          const summary: Record<string, number> = {};
          for (const [op] of steps) summary[op] = (summary[op] ?? 0) + 1;
          return { steps, summary };
        },
        up: () => driver.deploy(),
        refresh: () => driver.refresh(),
        async destroy(opts = {}) {
          const steps = (await exportResources())
            .filter((r) => !isInfrastructure(r.type))
            .map((r): Step => ["delete", r.type, r.urn]);
          if (!opts.previewOnly) await driver.remove();
          return { steps };
        },
        outputs: () => driver.outputs(),
        async export() {
          return { resources: await exportResources() };
        },
      };
    },
  };
}
