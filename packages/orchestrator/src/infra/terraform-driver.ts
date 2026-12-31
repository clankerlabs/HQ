import * as fs from "node:fs";
import * as path from "node:path";
import type { TerraformStage } from "../index.ts";
import { ActionNeededError } from "../shared/action-needed.ts";
import { TERRAFORM_URN } from "../host/stack.ts";
import { runnerIdentityToken } from "../providers/state/aws-oidc.ts";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import {
  assertStateKept,
  assertVersion,
  readPlan,
  terraform,
  terraformEnv,
  terraformOutputs,
  type TerraformChange,
  type TerraformRun,
} from "../providers/terraform-run.ts";
import {
  StageDriver,
  type DiffEvent,
  type DriverOptions,
  type ExportedState,
} from "./driver.ts";
import { ENV_FILE_VARIABLE, parseEnvOutput } from "./env-file.ts";
import type { SecretStore } from "./secret-store.ts";

/**
 * A stage whose infrastructure is a Terraform folder (`terraform(ctx)` in the config). The folder's backend holds
 * its state; the engine works in a data folder of its own, so a person's own `.terraform` and the workspace they
 * selected stay as they are.
 *
 * A plan is saved, read as JSON for the policy and the digest, and THAT file is applied: what was checked is what
 * runs. The files here that can hold secrets (the variables, the plan, an identity token) are in the stage's
 * private work folder and deleted when the command ends.
 */
export interface TerraformDriverOptions
  extends Pick<DriverOptions, "app" | "stage" | "cwd"> {
  secrets: SecretStore;
  /** The stage's `terraform(ctx)`, with its stored values in it. */
  declared: () => Promise<TerraformStage>;
  repoRoot: string;
  /** The environment of whoever runs `hq`: only the declared names of it reach Terraform. */
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  fetch?: typeof fetch | undefined;
  /** The repository's config path, so a lock failure can print the exact `infra unlock` command. */
  config: string;
}

const TOKEN_FILE = "identity-token";
const LOCKED = /Error acquiring the state lock/;

/** The names under which two values differ, or that are only known after the apply. Names only. */
function changedNames(c: TerraformChange["change"]): string[] {
  if (!c.before || !c.after) return [];
  const [was, is] = [c.before, c.after] as Record<string, unknown>[];
  const unknown = (c.after_unknown ?? {}) as Record<string, unknown>;
  const later = (k: string) =>
    JSON.stringify(unknown[k] ?? null).includes("true");
  return [
    ...new Set([
      ...Object.keys(was!),
      ...Object.keys(is!),
      ...Object.keys(unknown),
    ]),
  ]
    .filter(
      (k) => later(k) || JSON.stringify(was![k]) !== JSON.stringify(is![k]),
    )
    .sort();
}

/** One resource of a plan as a step, or nothing when the plan leaves it as it is. */
export function stepOf(
  r: TerraformChange,
  replaceable: readonly string[] = [],
): DiffEvent | undefined {
  const { actions, importing, replace_paths } = r.change;
  const deletes = actions.includes("delete");
  const op =
    deletes && actions.includes("create")
      ? "replace"
      : deletes
        ? "delete"
        : actions[0] === "no-op" && importing
          ? "import"
          : actions[0]!;
  if (op === "no-op" || op === "read") return undefined;
  const diffs = changedNames(r.change);
  const keys = replace_paths.map((p) => String(p[0]));
  const expected =
    op === "replace" &&
    replaceable.some((x) => x === r.type || x === r.address);
  return {
    op,
    urn: `${TERRAFORM_URN}${r.address}`,
    type: r.type,
    ...(diffs.length ? { diffs } : {}),
    ...(keys.length ? { keys } : {}),
    ...(expected ? { expected } : {}),
  };
}

interface StateModule {
  resources?: {
    address: string;
    type: string;
    mode: string;
    values?: Record<string, unknown>;
  }[];
  child_modules?: StateModule[];
}

const resourcesOf = (m: StateModule): ExportedState["resources"] => [
  ...(m.resources ?? [])
    .filter((r) => r.mode === "managed")
    .map((r) => ({
      urn: `${TERRAFORM_URN}${r.address}`,
      type: r.type,
      outputs: r.values ?? {},
    })),
  ...(m.child_modules ?? []).flatMap(resourcesOf),
];

export class TerraformDriver extends StageDriver {
  private opened:
    | Promise<{ run: TerraformRun; stage: TerraformStage }>
    | undefined;
  /** The plan the last `diff` saved: what `deploy` applies. */
  private planned: string | undefined;
  /** The stage's workspace was deleted with it: opening it again would make it. */
  private gone = false;

  protected override readonly o: TerraformDriverOptions;

  constructor(o: TerraformDriverOptions) {
    super(o, o.secrets);
    this.o = o;
  }

  private file(name: string): string {
    return path.join(this.o.cwd, name);
  }

  /** The preparations, without their chatter: a failure says its own words. */
  private quietly(run: TerraformRun, ...args: string[]): Promise<string> {
    return terraform({ ...run, log: () => {} }, ...args);
  }

  /** The folder, ready: the right program, its own backend, the stage's workspace. Once a command. */
  private open() {
    this.opened ??= (async () => {
      const { o } = this;
      const stage = await o.declared();
      const own: Record<string, string> = {
        ...stage.env,
        TF_DATA_DIR: this.file("terraform-data"),
      };
      if (stage.identity && this.onRunner)
        own[stage.identity.variable] = this.file(TOKEN_FILE);
      await this.identify(stage);
      const run: TerraformRun = {
        who: `${o.app}/${o.stage}`,
        name: stage.dir,
        from: "the repository's root",
        dir: path.resolve(o.repoRoot, stage.dir),
        env: terraformEnv(o.env, stage.passEnv ?? [], own),
        log: o.log,
      };
      await assertVersion(run);
      // Which backend and workspace an earlier command left here says nothing about this one.
      for (const f of ["terraform.tfstate", "environment"])
        fs.rmSync(path.join(own.TF_DATA_DIR!, f), { force: true });
      await this.quietly(
        run,
        "init",
        "-input=false",
        "-no-color",
        ...(stage.backendConfig ?? []).map((c) => `-backend-config=${c}`),
      );
      assertStateKept(run, o.env);
      if (stage.workspace)
        await this.quietly(
          run,
          "workspace",
          "select",
          "-or-create=true",
          "-no-color",
          stage.workspace,
        );
      return { run, stage };
    })();
    return this.opened;
  }

  private get onRunner(): boolean {
    return this.o.env.GITHUB_ACTIONS === "true";
  }

  /** A fresh identity token for the command that follows: one is good for a few minutes only. */
  private async identify(stage: TerraformStage): Promise<void> {
    if (!stage.identity || !this.onRunner) return;
    this.write(
      this.file(TOKEN_FILE),
      await runnerIdentityToken(
        this.o.env,
        (this.o.fetch ?? fetch) as unknown as FetchLike,
        stage.identity.audience,
      ),
    );
  }

  private write(file: string, text: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.rmSync(file, { force: true });
    fs.writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  }

  /** Save a plan and read it back; the file's name. */
  private async plan(...flags: string[]) {
    const { run, stage } = await this.open();
    const file = this.file("plan");
    const variables = this.file("variables.tfvars.json");
    this.write(file, "");
    this.write(variables, JSON.stringify(stage.variables ?? {}));
    await this.identify(stage);
    try {
      await terraform(
        run,
        "plan",
        "-input=false",
        "-no-color",
        ...flags,
        `-out=${file}`,
        ...(stage.varFiles ?? []).map((f) => `-var-file=${f}`),
        `-var-file=${variables}`,
      );
      return { file, run, stage, plan: await readPlan(run, file) };
    } catch (e) {
      fs.rmSync(file, { force: true });
      if (LOCKED.test((e as Error).message))
        throw new ActionNeededError(
          `${(e as Error).message}\nwhen no run is using the stage, clear the lock: hq infra unlock --config ${this.o.config} --stage ${this.o.stage} --yes`,
        );
      throw e;
    } finally {
      fs.rmSync(variables, { force: true });
    }
  }

  async diff(): Promise<DiffEvent[]> {
    const { file, stage, plan } = await this.plan();
    this.planned = file;
    return this.steps(plan.resource_changes, stage);
  }

  private steps(
    changes: readonly TerraformChange[],
    stage: TerraformStage,
  ): DiffEvent[] {
    return changes.flatMap((c) => stepOf(c, stage.replaceable) ?? []);
  }

  private async apply(file: string): Promise<void> {
    const { run, stage } = await this.open();
    await this.identify(stage);
    try {
      await terraform(run, "apply", "-input=false", "-no-color", file);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** Applies the plan `diff` saved: the one the policy and the digest were checked on. */
  async deploy(env: NodeJS.ProcessEnv = {}): Promise<Record<string, unknown>> {
    const { run, stage } = await this.open();
    const envFile = env[ENV_FILE_VARIABLE];
    if (envFile && !stage.appEnv)
      throw new ActionNeededError(
        `${run.who}: --env-out writes what \`appEnv\` of terraform(ctx) names, and it names nothing; nothing was applied`,
      );
    if (!this.planned) await this.diff();
    const file = this.planned!;
    this.planned = undefined;
    await this.apply(file);
    const outputs = await terraformOutputs(run);
    if (envFile) {
      const values = Object.entries(stage.appEnv!).map(([name, output]) => {
        const v = outputs[output]?.value;
        if (v === undefined || v === null)
          throw new ActionNeededError(
            `${run.who}: \`appEnv.${name}\` is the output \`${output}\`, which ${run.name} does not have`,
          );
        return [name, typeof v === "string" ? v : JSON.stringify(v)];
      });
      this.write(
        envFile,
        JSON.stringify(parseEnvOutput(Object.fromEntries(values))),
      );
    }
    return Object.fromEntries(
      Object.entries(outputs)
        .filter(([, o]) => !o.sensitive)
        .map(([name, o]) => [name, o.value]),
    );
  }

  /**
   * One plan answers both: its refresh finds what moved, and its steps are what a deploy would do. What moved and
   * asks for no step is no drift, as Terraform itself says ("No changes"): a provider fills in what the folder
   * leaves open (`labels`, a list the other side of a relation keeps) at the first read after an apply.
   */
  override async drift(): Promise<{
    changed: DiffEvent[];
    differs: DiffEvent[];
  }> {
    const { file, stage, plan } = await this.plan();
    fs.rmSync(file, { force: true });
    const differs = this.steps(plan.resource_changes, stage);
    const asked = new Set(differs.map((d) => d.urn));
    return {
      changed: this.steps(plan.resource_drift, stage).filter((c) =>
        asked.has(c.urn),
      ),
      differs,
    };
  }

  async remove(): Promise<void> {
    const { file, run, stage } = await this.plan("-destroy");
    await this.apply(file);
    const { workspace } = stage;
    if (!workspace || workspace === "default") return;
    if ((await this.exportState()).resources.length) return;
    await this.quietly(run, "workspace", "select", "-no-color", "default");
    await this.quietly(run, "workspace", "delete", "-no-color", workspace);
    this.gone = true;
  }

  /** Every plan refreshes first, the one that destroys included. */
  async refresh(): Promise<void> {}

  /** Terraform's state holds no such mark: `prevent_destroy` is in the folder, for its owner to take out. */
  async releaseResources(): Promise<void> {}

  async exportState(): Promise<ExportedState> {
    if (this.gone) return { resources: [] };
    const { run } = await this.open();
    const state = JSON.parse(
      await terraform(run, "show", "-json", "-no-color"),
    ) as { values?: { root_module?: StateModule } };
    return { resources: resourcesOf(state.values?.root_module ?? {}) };
  }

  /** The lock's id is only in the refusal of a command that wants the lock, so one is asked for. */
  async unlock(): Promise<void> {
    const { run } = await this.open();
    try {
      fs.rmSync((await this.plan("-refresh=false")).file, { force: true });
    } catch (e) {
      const said = (e as Error).message;
      const id = LOCKED.test(said) && /\bID:\s+(\S+)/.exec(said)?.[1];
      if (!id) throw e;
      await this.quietly(run, "force-unlock", "-force", "-no-color", id);
    }
  }

  override close(): void {
    for (const f of ["plan", TOKEN_FILE])
      fs.rmSync(this.file(f), { force: true });
  }
}
