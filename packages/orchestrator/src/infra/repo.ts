import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_CONVENTIONS, type Conventions } from "../schema/standard.js";
import { loadStandard } from "../standard/load.js";
import { searchDirsFor } from "../standard/run.js";
import type { AppDefinition } from "../index.js";
import {
  CROSS_OUTPUTS_ENV,
  FRAMEWORK_ROOT_ENV,
  REPO_ROOT_ENV,
  isPreviewStage,
  makeContext,
  outputEdges,
  stageProtects,
} from "../index.js";
import {
  InfraDriver,
  type DiffEvent,
  type InfraIo,
  type StageDriver,
} from "./driver.js";
import { secretStore } from "./secret-store.js";
import { TerraformDriver } from "./terraform-driver.js";
import {
  assertPolicy,
  checkStageCount,
  policyEnv,
  type PolicyOptions,
  type PolicyViolation,
} from "./policy.js";
import {
  bundleModule,
  engineModule,
  frameworkEntry,
  prepareProgram,
  SECRETS_ENV,
  workdirFor,
} from "./workdir.js";
import { decodeSecretName } from "./names.js";
import { maskInCi } from "../providers/secrets/types.js";
import { unwrapValue } from "./secrets.js";
import {
  CloudflareState,
  STATE_TOKEN_ENV,
  assertStateAccount,
} from "./state.js";
import { engineRangeProblem } from "../engine-range.js";
import { ENV_FILE_VARIABLE } from "./env-file.js";
import { publishable, resolveCrossOutputs } from "./cross-outputs.js";
import { outputsStore, type OutputsStore } from "./outputs-store.js";

/** The framework's own folder: a component that uploads a module the framework ships finds it here. */
function frameworkRoot(): string {
  return path.resolve(path.dirname(frameworkEntry()), "..");
}

/** Where a bundle read by THIS process goes: under the engine's own node_modules, which its `@pulumi/*` imports resolve from. */
function bundleCache(): string {
  const dir = path.resolve(
    __dirname,
    "..",
    "..",
    "node_modules",
    ".cache",
    "orchestrator",
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Read the definition (name, stages) in THIS process: the config is bundled
 * once and imported, which runs `orchestrator.app(...)` and nothing else — the
 * stage's resources are built later, in the program's own process, by `run(ctx)`.
 */
export async function loadDefinition(
  configPath: string,
): Promise<AppDefinition> {
  // The bundle is imported by THIS process, whose `@pulumi/*` imports must
  // resolve: so it sits under the engine's own node_modules, not in a temp
  // folder.
  const cache = bundleCache();
  const out = path.join(
    cache,
    `${createHash("sha256").update(configPath).digest("hex").slice(0, 16)}-${Date.now()}.cjs`,
  );
  // CommonJS: this process is CommonJS, so the bundle loads with require().
  await bundleModule(configPath, out);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(out) as { default?: AppDefinition };
  fs.rmSync(out, { force: true });
  if (!mod.default?.run && !mod.default?.terraform)
    throw new Error(
      `${configPath} must \`export default orchestrator.app({ name, stages, run })\``,
    );
  return mod.default;
}

export interface RepoInfraOptions {
  /** Absolute path of the repository's `orchestrator.config.ts`. */
  config: string;
  stage: string;
  env: NodeJS.ProcessEnv;
  io?: InfraIo;
  log?: (line: string) => void;
  /** The Cloudflare account that holds the state bucket when the config does not say. */
  accountId?: string;
  /** logical name -> provider id, for adopting live resources (the migration). Never written to disk. */
  imports?: Record<string, string>;
  policy?: PolicyOptions;
  /** Where the stages' published outputs are kept (default: the state account's bucket, over the state token). Injected by tests. */
  outputsStore?: OutputsStore;
  /** The HTTP seam of the default outputs store (tests; the CLI passes its own). */
  fetch?: typeof fetch;
  /** The clock a state lock's age is read against (tests). */
  now?: () => Date;
}

export interface RepoInfra {
  definition: AppDefinition;
  /** The repository's root: the folder that holds `infra/` (else the folder the engine runs from). A relative file path in the config means this. */
  repoRoot: string;
  /** The state account this app's state, secrets and published outputs are in. */
  account: string;
  driver: StageDriver;
  stage: string;
  protect: boolean;
  /** The preview pattern makes this stage: it is removed with no typed confirmation. */
  preview: boolean;
  /** Secrets of this app and stage, names as the repository spells them. */
  secretsEnv(): Promise<Record<string, string>>;
  /** The stored CREDENTIAL values: every secret except the names the config marks `plain`. What an output must never carry. */
  credentialValues(): Promise<string[]>;
  /** The other apps' outputs this config declares it reads (`dependsOn`), resolved from the state account; `{}` when it declares none. Throws naming both apps and the key. */
  crossOutputs(): Promise<Record<string, string>>;
  /** Publish this stage's plain outputs for other apps (after the secret checks); a no-op write of `{}` is still a write, so a reader finds the stage. */
  publishOutputs(outputs: Record<string, unknown>): Promise<void>;
  /** Delete this stage's published outputs (the stage was removed). */
  forgetOutputs(): Promise<void>;
}

/** The folder a config's relative paths are read from: the one that holds it (the repository's root). */
export function repoRootOf(config: string): string {
  return path.dirname(path.resolve(config));
}

/** The state bucket's account: the config's, checked against the caller's (infra/state.ts), else the caller's, else refused. */
function stateAccount(def: AppDefinition, o: RepoInfraOptions): string {
  return assertStateAccount(
    def.name,
    def.state?.accountId,
    o.accountId ?? o.env.ORCHESTRATOR_STATE_ACCOUNT,
  );
}

/** The config as a person would type it: relative to where they are, when it is below it. */
function displayPath(config: string): string {
  const rel = path.relative(process.cwd(), config);
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : config;
}

/** The conventions of the standard the repository declares (the engine's defaults when it declares none or the set cannot be read). */
function conventionsOf(def: AppDefinition, root: string): Conventions {
  const decl = def.standard;
  if (!decl?.profile) return DEFAULT_CONVENTIONS;
  return loadStandard(decl.profile, searchDirsFor(root, decl)).conventions;
}

export async function openRepoInfra(o: RepoInfraOptions): Promise<RepoInfra> {
  const token = o.env[STATE_TOKEN_ENV];
  if (!token)
    throw new Error(
      `${STATE_TOKEN_ENV} is not set (the credential that opens the state)`,
    );
  // The token that opens every stored secret of the account is itself never
  // printed: held by the process-wide masker (and the runner's) from here on.
  maskInCi([token]);
  const definition = await loadDefinition(o.config);
  const outside = engineRangeProblem(
    definition.engine,
    `${o.config}: \`engine\``,
    o.env,
  );
  if (outside) throw new Error(outside);
  const protect = stageProtects(definition, o.stage);
  const app = definition.name;
  const workdir = workdirFor(app, o.stage, o.env);
  const account = stateAccount(definition, o);
  const state = new CloudflareState(app, o.stage, account, o.env);
  const repoRoot = repoRootOf(o.config);
  const conventions = conventionsOf(definition, repoRoot);
  const plain = new Set<string>(definition.plain ?? []);
  const store: OutputsStore =
    o.outputsStore ??
    outputsStore(account, state.objects(o.fetch ? { fetch: o.fetch } : {}));
  // The names a repository wrote, and the values as it set them.
  const secretsEnv = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const [stored, value] of Object.entries(await driver.listSecrets())) {
      const name = decodeSecretName(stored);
      if (name !== undefined) out[name] = unwrapValue(value);
    }
    // Every stored value joins the process-wide masker (and, on a runner, the
    // runner's own) the moment it is read, as the host path's resolved values
    // do: a program, an error or the program's output that echoes one is
    // starred out before it reaches a log.
    maskInCi(Object.values(out));
    return out;
  };
  const crossOutputs = async (): Promise<Record<string, string>> => {
    const edges = outputEdges(definition);
    if (!edges.length) return {};
    return resolveCrossOutputs(
      { app, stage: o.stage, accountId: account },
      edges,
      store,
    );
  };
  fs.mkdirSync(workdir, { recursive: true });
  const programDriver = async (): Promise<StageDriver> => {
    const bundled = path.join(workdir, "repo-config.cjs");
    await bundleModule(o.config, bundled);
    await prepareProgram(workdir, {
      app,
      stage: o.stage,
      module: engineModule("./repo-entry.ts"),
      exportName: "orchestratorRepo",
      retain: protect,
      input: {
        configModule: bundled,
        stage: o.stage,
        conventions,
      },
    });
    return new InfraDriver({
      app,
      stage: o.stage,
      cwd: workdir,
      state,
      env: state.env(),
      config: displayPath(o.config),
      ...(o.io ? { io: o.io } : {}),
      ...(o.fetch ? { fetch: o.fetch } : {}),
      ...(o.log ? { log: o.log } : {}),
      ...(o.now ? { now: o.now } : {}),
    });
  };
  const driver: StageDriver = definition.terraform
    ? new TerraformDriver({
        app,
        stage: o.stage,
        cwd: workdir,
        secrets:
          o.io?.secrets ??
          secretStore(app, state.objects(o.fetch ? { fetch: o.fetch } : {})),
        declared: async () =>
          definition.terraform!(
            makeContext(
              definition,
              o.stage,
              await secretsEnv(),
              // An app that is gone published nothing: the read of its output says so by name.
              await crossOutputs().catch(() => ({})),
              conventions,
            ),
          ),
        repoRoot,
        env: o.env,
        log: o.log ?? (() => {}),
        fetch: o.fetch,
        config: displayPath(o.config),
      })
    : await programDriver();
  const credentials = async () =>
    Object.entries(await secretsEnv())
      .filter(([name]) => !plain.has(name))
      .map(([name, value]) => ({ name, value }));
  return {
    definition,
    repoRoot,
    account,
    driver,
    stage: o.stage,
    protect,
    preview: isPreviewStage(definition, o.stage),
    secretsEnv,
    async credentialValues() {
      return (await credentials()).map((c) => c.value);
    },
    crossOutputs,
    async publishOutputs(outputs) {
      await store.put(
        publishable({
          app,
          stage: o.stage,
          accountId: account,
          outputs,
          credentials: await credentials(),
        }),
      );
    },
    async forgetOutputs() {
      await store.delete(app, o.stage);
    },
  };
}

/** The environment a run's program reads: the app's own secrets and the import map, in the child's environment only. */
export async function programEnv(
  infra: RepoInfra,
  imports?: Record<string, string>,
  o: {
    envFile?: string;
    policy?: PolicyOptions;
    /** `lenient`: a removal tolerates an edge it cannot resolve (the producer may be gone); the program fails by name only if it reads it. */
    outputs?: "required" | "lenient";
  } = {},
): Promise<NodeJS.ProcessEnv> {
  const secrets = await infra.secretsEnv();
  let cross: Record<string, string> = {};
  try {
    cross = await infra.crossOutputs();
  } catch (e) {
    if (o.outputs !== "lenient") throw e;
  }
  return {
    // Where a relative file path in the config (a Worker's built module) is read from.
    [REPO_ROOT_ENV]: infra.repoRoot,
    // Where the framework's shipped modules are (the mail service's bundle): the bundled program has no __dirname of its own.
    [FRAMEWORK_ROOT_ENV]: frameworkRoot(),
    // The other apps' plain outputs this config declared (never a secret), read by `ctx.output`.
    ...(Object.keys(cross).length
      ? { [CROSS_OUTPUTS_ENV]: JSON.stringify(cross) }
      : {}),
    // The organisation's region and label rules, read by the components as they are built.
    ...policyEnv(o.policy?.data),
    // Named only for a deploy that will write `--env-out`: a diff never writes it.
    ...(o.envFile ? { [ENV_FILE_VARIABLE]: o.envFile } : {}),
    [SECRETS_ENV]: JSON.stringify({
      ...secrets,
      ...(imports ? { __imports: JSON.stringify(imports) } : {}),
    }),
  };
}

export type { DiffEvent, PolicyViolation };

/** Run a diff and apply the policy to it: what the workflow's `env-diff` prints. */
export async function diffWithPolicy(
  infra: RepoInfra,
  o: Pick<RepoInfraOptions, "policy" | "imports">,
): Promise<{ events: DiffEvent[]; violations: PolicyViolation[] }> {
  const events = await infra.driver.diff(
    await programEnv(infra, o.imports, {
      ...(o.policy ? { policy: o.policy } : {}),
    }),
  );
  return {
    events,
    violations: [
      ...checkStageCount(
        infra.definition.name,
        Object.keys(infra.definition.stages),
        o.policy?.data,
      ),
      ...assertPolicy(events, o.policy ?? {}, { protect: infra.protect }),
    ],
  };
}
