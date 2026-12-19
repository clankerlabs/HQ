import * as path from "node:path";
import * as fs from "node:fs";
import type {
  Automation,
  ExportedResource,
  OpenStackArgs,
  StackHandle,
} from "../host/engine.js";
import type { Step } from "../host/dns-gate.js";
import { InfraDriver, type DiffEvent, type SstRunner } from "./driver.js";
import { bundleConfig, linkPlatformModules } from "./repo.js";
import { claimVerdict, readClaim } from "./work-claim.js";
import {
  importedProviderPins,
  optionalProviderPins,
  prepareWorkdir,
  providerPins,
  workdirFor,
} from "./workdir.js";

/**
 * The engine's `Automation` seam (host/engine.ts) on the orchestrator state: the
 * SAME StackHandle every host verb already drives — preview, up, destroy,
 * outputs, export — so the host flow, the DNS gate, the ownership check and
 * the outputs gate do not change. The program cannot cross as a closure (the
 * binary runs its own Node process), so `OpenStackArgs.entry` names the module
 * and the input instead, and the resolved secrets ride in the child's
 * environment only.
 */
interface OrchestratorStackHandle extends StackHandle {
  /** The raw diff events, for callers that need each step's `diffs` (the migration's imports-only check). */
  diffEvents(): Promise<DiffEvent[]>;
  /** Forget resources from the state only (never from the cloud). */
  forget(target: string): Promise<void>;
  driver: InfraDriver;
}

/** An exported secret value, as the checkpoint spells it (a marker key + the ciphertext). */
const SECRET_SIGNATURE = "4dabf18193072939515e22adb298388d";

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

export interface ClankerAutomationOptions {
  run?: SstRunner;
  log?: (line: string) => void;
  /** Provider versions (default: the engine's own dependencies). */
  providers?: Record<string, string>;
}

/** The folder name every stage of an app shares when its entry asks for one. */
export const SHARED_WORKDIR = "_shared";
const SHARED_OWNER = new Map<string, string>();

/** Whether a process is running: EPERM means it exists and is another user's. */
function pidState(pid: number): "running" | "gone" {
  try {
    process.kill(pid, 0);
    return "running";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM" ? "running" : "gone";
  }
}

/**
 * One PROCESS uses a shared folder at a time: it holds one stage's entry and
 * input, so a second process writing its own would change what the first one
 * runs. The claim is a file naming the holder's pid; a holder that is gone is
 * replaced. A process that cannot claim it uses the stage's own folder instead
 * (slower, never wrong).
 */
export function claimSharedWorkdir(dir: string): boolean {
  fs.mkdirSync(dir, { recursive: true });
  const claim = path.join(dir, ".in-use");
  const mine = String(process.pid);
  try {
    fs.writeFileSync(claim, mine, { flag: "wx" });
  } catch {
    let text: string | undefined;
    try {
      text = fs.readFileSync(claim, "utf8");
    } catch {
      // Released between the two calls: taken below.
    }
    // What the file says is one of four readings, each with one verdict (`work-claim.ts`).
    const verdict = claimVerdict(readClaim(text, mine, pidState));
    if (verdict === "refuse") return false;
    if (verdict === "keep") return true;
    fs.writeFileSync(claim, mine);
  }
  process.once("exit", () => {
    try {
      if (fs.readFileSync(claim, "utf8").trim() === mine) fs.rmSync(claim);
    } catch {
      // Already gone.
    }
  });
  return true;
}

export function orchestratorAutomation(
  o: ClankerAutomationOptions = {},
): Automation {
  return {
    async open(args: OpenStackArgs): Promise<OrchestratorStackHandle> {
      const entry = args.entry;
      if (!entry)
        throw new Error(
          "the orchestrator state opens a program by module, not closure: OpenStackArgs.entry is required",
        );
      const pinned = o.providers ?? providerPins();
      const pick = (from: Readonly<Record<string, string>>, keys: string[]) =>
        Object.fromEntries(
          Object.entries(from).filter(([k]) => keys.includes(k)),
        );
      // By-token providers join only when the spec uses them, in every home.
      const optional = pick(optionalProviderPins(), [
        ...(entry.providerKeys ?? []),
        ...(entry.optionalProviderKeys ?? []),
      ]);
      // The packages of the owner's own provider module, at the spec's
      // versions. One the engine carries must be the engine's version: two
      // versions of a provider in one program are two copies of it.
      const carried = { ...pinned, ...optionalProviderPins() };
      for (const [name, version] of Object.entries(entry.extraProviders ?? {}))
        if (carried[name] !== undefined && carried[name] !== version)
          throw new Error(
            `providers.${name} is ${version}, but the engine carries ${name} at ${carried[name]}: list it at that version, or leave it out`,
          );
      const all = { ...pinned, ...optional, ...(entry.extraProviders ?? {}) };
      const initialised = entry.providerKeys
        ? pick(all, entry.providerKeys)
        : all;
      // One folder per stage, or ONE for every stage of the app
      // (`sharedWorkdir`): the binary's providers are installed per folder, so
      // an app with a stage per developer installs them once, not once each.
      const workEnv = { ...process.env, ...args.envVars };
      const sharedDir = workdirFor(entry.app, SHARED_WORKDIR, workEnv);
      const shared =
        entry.sharedWorkdir === true && claimSharedWorkdir(sharedDir);
      const dir = shared
        ? sharedDir
        : workdirFor(entry.app, entry.stage, workEnv);
      // A shared folder holds ONE stage's entry and input at a time: a handle
      // used after another stage opened the folder would run that stage's
      // input, so it is refused instead.
      if (shared) SHARED_OWNER.set(dir, entry.stage);
      const own = (): void => {
        if (shared && SHARED_OWNER.get(dir) !== entry.stage)
          throw new Error(
            `${entry.app}/${entry.stage}: its work folder was reopened for stage ${SHARED_OWNER.get(dir)} — finish one stage before opening the next`,
          );
      };
      // The owner's own provider modules: bundled beside the entry, with the
      // framework aliased to our copy and the provider packages left external,
      // so they resolve to the SAME pinned install the engine's resources use.
      let input = entry.input;
      const bundles = Object.entries(entry.bundles ?? {});
      if (bundles.length) {
        fs.mkdirSync(dir, { recursive: true });
        const customModules: Record<string, string> = {};
        for (const [kind, source] of bundles) {
          if (!fs.existsSync(source))
            throw new Error(
              `the ${kind} provider module ${source} does not exist (\`${kind}.custom.module\` is relative to the host spec's folder)`,
            );
          const out = path.join(dir, `custom-${kind}.mjs`);
          await bundleConfig(source, out);
          customModules[kind] = out;
        }
        linkPlatformModules(dir);
        input = { ...(entry.input as object), customModules };
      }
      prepareWorkdir(
        dir,
        {
          app: entry.app,
          home: entry.home,
          module: entry.module,
          exportName: entry.exportName,
          removal: "remove",
          providers: initialised,
          // Every package a program may import must resolve; only the ones it uses are initialised.
          installProviders: { ...all, ...importedProviderPins() },
        },
        input,
      );
      const driver = new InfraDriver({
        cwd: dir,
        stage: entry.stage,
        env: {
          ...args.envVars,
          ORCHESTRATOR_PROGRAM_SECRETS: JSON.stringify(entry.secrets ?? {}),
        },
        ...(o.run ? { run: o.run } : {}),
        ...(o.log ? { log: o.log } : {}),
      });
      const exportResources = async (): Promise<ExportedResource[]> =>
        (own(), await driver.exportState()).resources.map((r) => ({
          urn: r.urn,
          type: r.type,
        }));
      return {
        driver,
        async preview() {
          own();
          const events = await driver.diff();
          const steps = stepsFromDiff(events);
          const summary: Record<string, number> = {};
          for (const [op] of steps) summary[op] = (summary[op] ?? 0) + 1;
          // `driver.diff` throws when it cannot read the answer, so an empty
          // list here is a diff that was read and changes nothing.
          return steps.length
            ? { steps, summary }
            : { steps, summary, unchanged: true };
        },
        async diffEvents() {
          own();
          return driver.diff();
        },
        async up() {
          own();
          return driver.deploy();
        },
        async refresh() {
          own();
          await driver.refresh();
        },
        async destroy(opts = {}) {
          own();
          const resources = await exportResources();
          const steps = resources
            .filter((r) => !/^pulumi:(pulumi:Stack|providers:)/.test(r.type))
            .map((r): Step => ["delete", r.type, r.urn]);
          if (!opts.previewOnly) await driver.remove();
          return { steps };
        },
        async outputs() {
          own();
          // The binary's local outputs file is the LAST stage deployed from
          // this folder; a shared folder may hold another stage's, so it reads
          // the state instead.
          const local = shared ? {} : driver.readOutputs();
          if (Object.keys(local).length) return local;
          const st = await driver.exportState();
          const root = st.resources.find(
            (r) => r.type === "pulumi:pulumi:Stack",
          );
          return Object.fromEntries(
            Object.entries(root?.outputs ?? {}).filter(
              ([k]) => !k.startsWith("_"),
            ),
          );
        },
        async hostConfig() {
          // The stage IS the host id (the state is keyed app/stage); nothing else to cross-check.
          return entry.stage;
        },
        async export() {
          return { resources: await exportResources() };
        },
        async forget(target) {
          await driver.forgetFromState(target);
        },
      };
    },
  };
}
