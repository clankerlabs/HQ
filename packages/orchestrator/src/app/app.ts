/**
 * `orchestrator.app(...)`: what a repository's `orchestrator.config.ts` exports.
 *
 * A config is DATA plus one function. The data (name, stages) is read by the
 * engine before anything runs; the function builds resources for one stage.
 * A repository never names the infrastructure tool underneath: it gets a
 * `RunContext`, components, and `orchestrator infra` verbs.
 */
import { DEFAULT_CONVENTIONS, type Conventions } from "../schema/standard.ts";
import {
  assertReplicas,
  type ReplicaDeclaration,
} from "../replicator/targets.ts";

export interface StageOptions {
  /** Protect this stage's data resources (buckets, databases, projects) from deletion. Default: true when the stage is named `production`. */
  protect?: boolean;
}

/**
 * Preview stages: one environment per pull request, made when it opens and removed
 * when it closes. The stage is not listed in `stages` (there is one per pull request);
 * it is any name the pattern produces. A preview can never be protected, never shares a
 * name with a protected stage or `production`, and holds nothing that outlives it: the
 * engine drops every retain and protect mark from the resources of a preview stage.
 */
export interface PreviewOptions {
  /** The stage name, with `{number}` for the pull request number: `pr-{number}`. A literal prefix is required. */
  pattern: string;
  /** How long a preview may live before a scheduled cleanup removes it: hours or days, `12h`, `7d` (at most `30d`). Default `7d`. */
  ttl?: string;
}

export interface RunContext {
  /** The app's name (the state is kept under `<name>/<stage>`). */
  readonly app: string;
  readonly stage: string;
  /** Whether data resources are protected at this stage. Never true for a preview. */
  readonly protect: boolean;
  /** Whether this stage is a preview (one per pull request): everything in it is removed with it. */
  readonly preview: boolean;
  /**
   * The infrastructure conventions of the repository's standard set (the production branch, the
   * resource types a protected stage protects, the labels): the engine's defaults when it declares
   * no standard. The presets read them; an explicit argument to a preset still wins.
   */
  readonly conventions: Conventions;
  /** A secret of this app and stage, by the name `orchestrator infra secrets set` stored it under; throws naming it when absent. */
  secret(name: string): string;
  /** The same, or undefined when it is not set. */
  optionalSecret(name: string): string | undefined;
  /**
   * A plain output another app published (its URL, an id), read-only and from
   * the same state account only. The edge must be declared in `dependsOn`; a
   * value the other app does not have fails the run naming both apps and the key.
   */
  output(app: string, stage: string, key: string): string;
}

export type Outputs = Record<string, unknown>;

/**
 * One stage of an app whose infrastructure is an ordinary Terraform folder. `hq infra` plans it, applies the plan
 * that was read, finds drift and removes it; the state stays in the folder's own backend. The program (`terraform`
 * or `tofu`) and its version are the ones the folder's files pin.
 *
 * What tells the stages apart is whatever the repository uses already: a folder each (`dir`), a backend each
 * (`backendConfig`) or a workspace each. Two stages that would open the same state are refused.
 */
export interface TerraformStage {
  /** The folder Terraform runs in, from the repository's root. */
  dir: string;
  /** The workspace, made when it is not there and deleted with the stage. Default: the one the folder starts in. */
  workspace?: string;
  /** `-backend-config` of `terraform init`: files read from `dir`, or `key=value`. */
  backendConfig?: readonly string[];
  /** Variable files, read from `dir`, in order. */
  varFiles?: readonly string[];
  /** Variables by name, over every file. May hold secrets: they reach Terraform in a private file. */
  variables?: Readonly<Record<string, unknown>>;
  /** Environment variables for Terraform and its providers (credentials: `ctx.secret(...)`). */
  env?: Readonly<Record<string, string>>;
  /** Names of environment variables handed on from whoever runs `hq` (`AWS_PROFILE`). Nothing else of theirs is. */
  passEnv?: readonly string[];
  /** The run's own identity instead of a stored key: on GitHub Actions a token for `audience` is written to a private file, and `variable` names it. */
  identity?: { audience: string; variable: string };
  /** What `infra deploy --env-out` writes: environment variable to the Terraform output it holds, sensitive ones included. */
  appEnv?: Readonly<Record<string, string>>;
  /** Resource types or addresses a deploy may replace without naming them each time (`aws_ecs_task_definition`). Never a delete. */
  replaceable?: readonly string[];
}

/**
 * One value another app published: `<app>/<stage>` and the name of one of its
 * plain outputs. Declared in `dependsOn`, so the engine can read it before the
 * stage runs and `orchestrator doctor` can list who depends on whom.
 */
export interface OutputRef {
  /** The producing app's name. */
  app: string;
  /** The producing app's stage (`staging`, `production`, …). */
  stage: string;
  /** The output's name, as the producing app's `run` returned it. */
  key: string;
  /**
   * The producer's state account. Optional, because the only legal value is this
   * app's own: another account is another trust domain and the run is refused
   * (`same-state-account`). Set it to make the intent explicit.
   */
  accountId?: string;
}

/**
 * The environment variable that carries the resolved values to the program:
 * a JSON object keyed by `outputKey(ref)`. Plain values only; never a secret.
 */
export const CROSS_OUTPUTS_ENV = "ORCHESTRATOR_CROSS_OUTPUTS";

/** The key a resolved value travels under. App and stage names hold no `/` or `#`, so it is unambiguous. */
export function outputKey(ref: OutputRef): string {
  return `${ref.app}/${ref.stage}#${ref.key}`;
}

const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const OUTPUT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** What the runner can mint for a stored value the repository does not have to supply. */
export const SECRET_GENERATORS = [
  "random-hex-16",
  "random-hex-32",
  "random-base64url-32",
  "uuid",
] as const;
export type SecretGenerator = (typeof SECRET_GENERATORS)[number];

/** One stored value the app reads with `ctx.secret` / `ctx.optionalSecret`. */
export interface SecretDeclaration {
  /** What it is, for the message that names it when it is missing. Never a value. */
  description?: string;
  /** Whether a stage cannot run without it. Default true; `false` = read with `ctx.optionalSecret`. */
  required?: boolean;
  /** Let `orchestrator infra secrets ensure` mint it on the runner instead of asking for it. */
  generate?: SecretGenerator;
}

const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

/**
 * How the built static sites of an app are published. The Pages projects themselves are
 * `StaticSite` components in `run`; this says WHAT is uploaded to them and WHEN. The engine
 * turns it into the static-site toolkit's contract (`orchestrator infra static-contract`), adding
 * what it already knows: the app's name, the state account, the credential variable, the pinned
 * toolkit and Wrangler versions. A project may be named directly (the constant `StaticSite`
 * uses) or by the stage output that carries it (`{ fromOutput }`).
 */
export interface StaticTargetEnvironment {
  project: string | { fromOutput: string };
  /** The Pages production branch; a deploy from any other branch is a preview. */
  productionBranch: string;
}

export interface StaticTarget {
  /** Lowercase letters, digits and underscores: names the target in receipts and outputs. */
  key: string;
  /** The built site, inside the repository (`site/dist`). */
  outputDirectory: string;
  /** The name the sealed artifact travels under between jobs. */
  artifactName: string;
  /** Run against the uploaded deployment's URL (`$STATIC_DEPLOY_URL`); a failure fails the release. */
  smokeCommand: string;
  /** By environment (`production`, `preview`): the project this target uploads to. */
  environments: Record<string, StaticTargetEnvironment>;
}

export interface StaticEnvironment {
  /** The canonical URL the environment serves. Absent for `preview` (it is the branch alias of the project). */
  baseUrl?: string;
  /** The app site's origin, when the site and an app are published together. */
  appOrigin?: string;
  /** The API origin the site calls, when it must match. */
  dynamicOrigin?: string;
  /** The ref a release of this environment must come from. Default: the first target's production branch. */
  releaseRef?: string;
}

export interface StaticPublish {
  adapter: "vite" | "astro" | "astro-expo";
  /** What a person runs to build the artifacts; documentation for the release, never executed by the toolkit. */
  buildCommands?: string[];
  /** One sentence on where the API lives, kept with the receipt. */
  apiBoundary?: string;
  environments: Record<string, StaticEnvironment>;
  targets: StaticTarget[];
}

/** A path of the repository the standard does not hold to its rule, and why. */
export interface StandardExemption {
  /** A path from the repository's root: `gateway`, `ops/old-task.mjs`, or `tools/*` for every folder under `tools`. */
  path: string;
  /** Why the exception is right. Required: an exception nobody can explain is a finding. */
  reason: string;
  /** Limit the exception to one rule (`unit-location`). Absent: every rule that reads the path. */
  rule?: string;
}

/**
 * The repository standard this repository follows (`orchestrator standard check`). The standard is
 * versioned with the engine; `exempt` lists what is deliberately different.
 */
export interface StandardOwn {
  /** A file the standard would render, from the repository's root. */
  path: string;
  /** Why the repository keeps this file itself. Required: a file nobody can explain is a finding. */
  reason: string;
}

export interface StandardDeclaration {
  /** The standard's name (`repo`). */
  profile: string;
  /** The standard's version. Absent: the one this engine ships. */
  version?: number;
  /**
   * A folder of this repository holding the standard (`<profile>.json` and its templates):
   * a set of its own, or one a dependency carries (`node_modules/<package>/standards`).
   * Absent: the sets `replica.json` names, then the engine's own.
   */
  source?: string;
  exempt?: readonly StandardExemption[];
  /** The values the standard's templates read (the commands to run, the stage, the engine commit): each is declared by the set. */
  values?: Readonly<Record<string, string | boolean>>;
  /** Files the repository keeps itself instead of rendering them from the set. Each needs a reason. */
  own?: readonly StandardOwn[];
}

export interface AppDefinition {
  /** Lowercase letters, digits and dashes. Never change it after the first deploy: the state is keyed by it. */
  name: string;
  /** The engine versions this config was written for, such as `>=1.25.0 <2.0.0`. An engine outside the range refuses the config. */
  engine?: string;
  /** The Cloudflare account that holds the state bucket. Default: the account the runner's state token belongs to. */
  state?: { accountId?: string };
  /** The environments, by stage name (`staging`, `production`, `pod-alice`, …). */
  stages: Record<string, StageOptions>;
  /**
   * The stored values this app reads, by name. Declared HERE so the engine knows what a stage
   * needs before the program runs (`infra diff|deploy` refuse a stage that lacks a required one,
   * `infra secrets check|ensure` list and store them) and `ctx.secret` of a name not listed is
   * an error. Absent: nothing is checked up front and any name may be read.
   */
  secrets?: Record<string, SecretDeclaration>;
  /** One environment per pull request, by name pattern (`pr-{number}`). Absent: no previews. */
  preview?: PreviewOptions;
  /** How this app's built static sites are published (absent: it publishes none). */
  static?: StaticPublish;
  /** The repository standard this repository follows, and what it deliberately does differently. Absent: none is checked. */
  standard?: StandardDeclaration;
  /**
   * The repositories this one's release is published to, each with its export manifest and mode
   * (the replicator design page). Absent: it publishes none. Checked here for shape; `orchestrator doctor --dir`
   * adds what needs the repository (the manifest is there, no entry names this repository itself).
   */
  replicas?: readonly ReplicaDeclaration[];
  /**
   * Stored values that are plain SETTINGS, not credentials (a domain, a region, an
   * account id). They live in the same store, but an output may contain them: the
   * guard that refuses an output carrying a stored credential skips these names.
   */
  plain?: readonly string[];
  /**
   * The other apps' outputs this one reads with `ctx.output`, declared up front
   * so the engine resolves them before anything is built. Read-only, same state
   * account, plain values only: an output the producer stored as a secret is
   * never published and cannot be read.
   */
  dependsOn?: readonly OutputRef[];
  /** Build the stage's resources. The returned object is the stage's outputs: names and addresses, never secrets. An app has this or `terraform`. */
  run?(ctx: RunContext): Promise<Outputs | void> | Outputs | void;
  /** The stage's Terraform folder and what it is run with. Its outputs that are not sensitive are the stage's outputs. */
  terraform?(ctx: RunContext): TerraformStage;
}

const NAME = /^[a-z][a-z0-9-]{0,39}$/;

export function app(def: AppDefinition): AppDefinition {
  if (!NAME.test(def.name))
    throw new Error(
      `orchestrator.app: name \`${def.name}\` must be lowercase letters, digits and dashes (≤ 40), starting with a letter`,
    );
  const stages = Object.keys(def.stages);
  if (stages.length === 0)
    throw new Error("orchestrator.app: declare at least one stage");
  for (const s of stages)
    if (!NAME.test(s))
      throw new Error(
        `orchestrator.app: stage \`${s}\` must be lowercase letters, digits and dashes`,
      );
  if ((typeof def.run === "function") === (typeof def.terraform === "function"))
    throw new Error(
      "orchestrator.app: an app is built by run(ctx) or by terraform(ctx): declare one of them",
    );
  if (def.static !== undefined) {
    const st = def.static;
    if (
      st === null ||
      typeof st !== "object" ||
      st.environments === null ||
      typeof st.environments !== "object" ||
      Object.keys(st.environments).length === 0
    )
      throw new Error(
        "orchestrator.app: static.environments must name at least one environment (production, preview, …)",
      );
    if (!Array.isArray(st.targets) || st.targets.length === 0)
      throw new Error(
        "orchestrator.app: static.targets must list at least one target",
      );
  }
  assertReplicas(def.replicas);
  if (def.standard !== undefined) {
    const sd = def.standard;
    if (
      sd === null ||
      typeof sd !== "object" ||
      typeof sd.profile !== "string" ||
      !sd.profile
    )
      throw new Error(
        "orchestrator.app: standard.profile must name a standard (`repo`)",
      );
    if (
      sd.source !== undefined &&
      (typeof sd.source !== "string" ||
        !sd.source.trim() ||
        sd.source.startsWith("/") ||
        sd.source.split("/").includes(".."))
    )
      throw new Error(
        "orchestrator.app: standard.source must be a folder of this repository (`standards`, `node_modules/<package>/standards`)",
      );
    for (const [k, v] of Object.entries(sd.values ?? {}))
      if (!/^[A-Za-z]+$/.test(k) || !["string", "boolean"].includes(typeof v))
        throw new Error(
          `orchestrator.app: standard.values.${k} must be a string or a boolean, named with letters only`,
        );
    for (const [i, o] of (sd.own ?? []).entries()) {
      if (typeof o?.path !== "string" || !o.path.trim())
        throw new Error(
          `orchestrator.app: standard.own[${i}].path must name a file`,
        );
      if (typeof o.reason !== "string" || !o.reason.trim())
        throw new Error(
          `orchestrator.app: standard.own[${i}] (${o.path}) needs a reason: a file nobody can explain is a finding`,
        );
    }
    for (const [i, e] of (sd.exempt ?? []).entries()) {
      if (typeof e?.path !== "string" || !e.path.trim())
        throw new Error(
          `orchestrator.app: standard.exempt[${i}].path must name a path`,
        );
      if (typeof e.reason !== "string" || !e.reason.trim())
        throw new Error(
          `orchestrator.app: standard.exempt[${i}] (${e.path}) needs a reason: an exception nobody can explain is a finding`,
        );
    }
  }
  for (const [name, d] of Object.entries(def.secrets ?? {})) {
    if (!SECRET_NAME.test(name))
      throw new Error(
        `orchestrator.app: secrets.${name} is not a secret name (letters, digits and underscores, starting with a letter)`,
      );
    for (const k of Object.keys(d ?? {}))
      if (!["description", "required", "generate"].includes(k))
        throw new Error(
          `orchestrator.app: secrets.${name} has an unknown key \`${k}\` (known: description, required, generate)`,
        );
    if (
      d?.generate !== undefined &&
      !(SECRET_GENERATORS as readonly string[]).includes(d.generate)
    )
      throw new Error(
        `orchestrator.app: secrets.${name}.generate \`${String(d.generate)}\` is not one of ${SECRET_GENERATORS.join(", ")}`,
      );
    if (d?.required === false && d?.generate !== undefined)
      throw new Error(
        `orchestrator.app: secrets.${name} is generated, so it is never optional: drop \`required: false\``,
      );
  }
  for (const ref of def.dependsOn ?? []) {
    for (const [what, v] of [
      ["app", ref?.app],
      ["stage", ref?.stage],
    ] as const)
      if (typeof v !== "string" || !NAME.test(v))
        throw new Error(
          `orchestrator.app: dependsOn ${what} \`${String(v)}\` must be lowercase letters, digits and dashes`,
        );
    if (typeof ref.key !== "string" || !OUTPUT_KEY.test(ref.key))
      throw new Error(
        `orchestrator.app: dependsOn key \`${String(ref.key)}\` (of ${ref.app}/${ref.stage}) must be an output name: letters, digits and underscores, starting with a letter`,
      );
    if (ref.accountId !== undefined && !ACCOUNT_ID.test(ref.accountId))
      throw new Error(
        `orchestrator.app: dependsOn accountId \`${ref.accountId}\` (of ${ref.app}/${ref.stage}) is not a Cloudflare account id (32 hex characters)`,
      );
    if (ref.app === def.name)
      throw new Error(
        `orchestrator.app: ${def.name} depends on its own output \`${ref.key}\`; return it from run() instead`,
      );
  }
  if (def.preview) validatePreview(def);
  if (def.terraform) assertStatesApart(def);
  return def;
}

/** A stage's `terraform`, read without any stored value: each secret and output is its own name. */
export function describeTerraform(
  def: AppDefinition,
  stage: string,
): TerraformStage | undefined {
  return def.terraform?.({
    app: def.name,
    stage,
    protect: stageProtects(def, stage),
    preview: isPreviewStage(def, stage),
    conventions: DEFAULT_CONVENTIONS,
    secret: (name) => name,
    optionalSecret: (name) => name,
    output: (producer, producerStage, key) =>
      outputKey({ app: producer, stage: producerStage, key }),
  });
}

/** What of a stage's `terraform` decides which state it opens. */
function stateOf(t: TerraformStage): string {
  return JSON.stringify([
    t.dir.split("/").filter((p) => p !== "" && p !== "."),
    t.workspace ?? "",
    [...(t.backendConfig ?? [])].sort(),
    Object.entries(t.env ?? {})
      .filter(([k]) => k.startsWith("TF_") && !k.startsWith("TF_VAR_"))
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  ]);
}

/** Two stages over one state would each plan to undo the other, production's resources included. */
function assertStatesApart(def: AppDefinition): void {
  const seen = new Map<string, string>();
  const previews = def.preview
    ? [previewStageName(def, 1), previewStageName(def, 2)]
    : [];
  for (const stage of [...Object.keys(def.stages), ...previews]) {
    const t = describeTerraform(def, stage)!;
    if (typeof t?.dir !== "string" || !t.dir)
      throw new Error(
        `orchestrator.app: terraform(ctx) must return the stage's folder, \`{ dir: "infra" }\` (stage \`${stage}\`)`,
      );
    if (t.env?.TF_WORKSPACE !== undefined)
      throw new Error(
        "orchestrator.app: terraform(ctx) names the workspace with `workspace`, not with TF_WORKSPACE",
      );
    const same = seen.get(stateOf(t));
    if (same)
      throw new Error(
        `orchestrator.app: the stages \`${same}\` and \`${stage}\` would open the same Terraform state (${t.dir}): give each its own folder, \`backendConfig\` or \`workspace\` (\`workspace: ctx.stage\`)`,
      );
    seen.set(stateOf(t), stage);
  }
}

const NUMBER = "{number}";
const TTL = /^([1-9][0-9]*)([hd])$/;
const TTL_MAX_MS = 30 * 24 * 3600_000;
const DEFAULT_TTL = "7d";

/** The regular expression a preview pattern stands for: the literal text around `{number}`, and digits. */
function previewMatcher(pattern: string): RegExp {
  const [prefix = "", suffix = ""] = pattern.split(NUMBER);
  const esc = (t: string) => t.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");
  return new RegExp(`^${esc(prefix)}([0-9]+)${esc(suffix)}$`);
}

/** The rules a `preview` declaration must satisfy; each message starts with the rule's name. */
function validatePreview(def: AppDefinition): void {
  const p = def.preview as PreviewOptions;
  const fail = (rule: string, why: string): never => {
    throw new Error(`orchestrator.app [${rule}]: ${why}`);
  };
  if (typeof p.pattern !== "string" || p.pattern.split(NUMBER).length !== 2)
    fail(
      "preview-pattern",
      `preview.pattern must contain ${NUMBER} exactly once (got \`${String(p.pattern)}\`)`,
    );
  const [prefix = "", suffix = ""] = p.pattern.split(NUMBER);
  if (prefix === "")
    fail(
      "preview-pattern",
      `preview.pattern \`${p.pattern}\` needs literal text before ${NUMBER} (\`pr-${NUMBER}\`): a bare number is not a stage name`,
    );
  if (!NAME.test(p.pattern.replace(NUMBER, "1".repeat(6))))
    fail(
      "preview-pattern",
      `preview.pattern \`${p.pattern}\` must make a stage name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters with a six-digit number`,
    );
  if (/[^a-z0-9-]/.test(suffix))
    fail(
      "preview-pattern",
      `preview.pattern \`${p.pattern}\` has a bad suffix`,
    );
  const ttl = p.ttl ?? DEFAULT_TTL;
  const m = TTL.exec(ttl);
  if (!m || ttlMs(ttl) > TTL_MAX_MS)
    fail(
      "preview-ttl",
      `preview.ttl \`${ttl}\` must be hours or days (\`12h\`, \`7d\`), at most 30d`,
    );
  // A preview is removed when its pull request closes, so it must never be, or be
  // mistaken for, a stage someone depends on.
  const kept = Object.keys(def.stages).filter(
    (s) => s === "production" || stageProtects(def, s),
  );
  const bare = prefix.replace(/[-_]+$/, "");
  for (const s of kept)
    if (bare === s || prefix.startsWith(`${s}-`))
      fail(
        "preview-protected",
        `preview.pattern \`${p.pattern}\` is named like the protected stage \`${s}\``,
      );
  if (bare === "production" || prefix.startsWith("production-"))
    fail(
      "preview-protected",
      `preview.pattern \`${p.pattern}\` is named like \`production\``,
    );
  const match = previewMatcher(p.pattern);
  for (const s of Object.keys(def.stages))
    if (match.test(s))
      fail(
        kept.includes(s) ? "preview-protected" : "preview-collision",
        `the stage \`${s}\` ${kept.includes(s) ? "is protected and " : ""}matches preview.pattern \`${p.pattern}\`: a preview is removed when its pull request closes`,
      );
}

function ttlMs(ttl: string): number {
  const m = TTL.exec(ttl) as RegExpExecArray;
  return Number(m[1]) * (m[2] === "h" ? 3600_000 : 24 * 3600_000);
}

/** The stage a pull request's preview runs as: `pr-{number}` with the number in. */
export function previewStageName(def: AppDefinition, number: number): string {
  if (!def.preview)
    throw new Error(`${def.name} declares no preview stages (\`preview:\`)`);
  if (!Number.isInteger(number) || number < 1)
    throw new Error(
      `a pull request number is a positive integer (got ${number})`,
    );
  return def.preview.pattern.replace(NUMBER, String(number));
}

/** Whether a stage name is one the preview pattern produces (and the app does not list as its own stage). */
export function isPreviewStage(def: AppDefinition, stage: string): boolean {
  if (!def.preview || stage in def.stages) return false;
  return previewMatcher(def.preview.pattern).test(stage);
}

/** How long a preview may live, in milliseconds (the scheduled cleanup's threshold). */
export function previewTtlMs(def: AppDefinition): number {
  if (!def.preview) throw new Error(`${def.name} declares no preview stages`);
  return ttlMs(def.preview.ttl ?? DEFAULT_TTL);
}

export interface StageKind {
  app: string;
  stage: string;
  /** `preview`: made by the pattern, one per pull request; `stage`: listed in `stages`. */
  kind: "preview" | "stage";
  protect: boolean;
  /** A preview's lifetime, as declared. */
  ttl?: string;
}

/** What the engine and the release workflow need to know about a stage name, or the reason it is refused. */
export function classifyStage(def: AppDefinition, stage: string): StageKind {
  if (isPreviewStage(def, stage))
    return {
      app: def.name,
      stage,
      kind: "preview",
      protect: false,
      ttl: def.preview?.ttl ?? DEFAULT_TTL,
    };
  return {
    app: def.name,
    stage,
    kind: "stage",
    protect: stageProtects(def, stage),
  };
}

/** Whether a stage's data resources are protected: its own setting, else true for `production`. */
export function stageProtects(def: AppDefinition, stage: string): boolean {
  // A preview is never protected, whatever its name looks like.
  if (isPreviewStage(def, stage)) return false;
  const s = def.stages[stage];
  if (!s)
    throw new Error(
      `${def.name} has no stage \`${stage}\` (declared: ${Object.keys(def.stages).join(", ")}${def.preview ? `; previews: ${def.preview.pattern}` : ""})`,
    );
  return s.protect ?? stage === "production";
}

/** The outputs a config declares it reads, de-duplicated and in a stable order. */
export function outputEdges(def: AppDefinition): OutputRef[] {
  const seen = new Map<string, OutputRef>();
  for (const ref of def.dependsOn ?? [])
    seen.set(outputKey(ref), {
      app: ref.app,
      stage: ref.stage,
      key: ref.key,
      ...(ref.accountId !== undefined ? { accountId: ref.accountId } : {}),
    });
  return [...seen.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, ref]) => ref);
}

/** With a `secrets` block, a name outside it is a mistake caught at the read, not a surprise at deploy time. */
function assertDeclared(def: AppDefinition, name: string): void {
  if (def.secrets !== undefined && !(name in def.secrets))
    throw new Error(
      `${def.name} reads secret \`${name}\`, which \`secrets\` in orchestrator.app does not declare: add it there (required: false for an optional one)`,
    );
}

/**
 * The context a stage's `run` receives, over the secrets the engine resolved for
 * it and the other apps' outputs it resolved for `dependsOn` (by `outputKey`).
 */
export function makeContext(
  def: AppDefinition,
  stage: string,
  secrets: Readonly<Record<string, string>>,
  outputs: Readonly<Record<string, string>> = {},
  conventions: Conventions = DEFAULT_CONVENTIONS,
): RunContext {
  const declared = new Set((def.dependsOn ?? []).map(outputKey));
  return {
    app: def.name,
    stage,
    protect: stageProtects(def, stage),
    preview: isPreviewStage(def, stage),
    conventions,
    secret(name) {
      assertDeclared(def, name);
      const v = secrets[name];
      if (v === undefined || v === "")
        throw new Error(
          `secret \`${name}\` is not set for ${def.name}/${stage}: hq infra secrets set ${name} --config <orchestrator.config.ts> --stage ${stage}`,
        );
      return v;
    },
    optionalSecret(name) {
      assertDeclared(def, name);
      const v = secrets[name];
      return v === undefined || v === "" ? undefined : v;
    },
    output(producer, producerStage, key) {
      const k = outputKey({ app: producer, stage: producerStage, key });
      const where = `${def.name}/${stage} reads output \`${key}\` of ${producer}/${producerStage}`;
      if (!declared.has(k))
        throw new Error(
          `${where}, but the edge is not declared: add { app: "${producer}", stage: "${producerStage}", key: "${key}" } to dependsOn in orchestrator.app`,
        );
      const v = outputs[k];
      if (v === undefined)
        throw new Error(
          `${where}, which the engine did not resolve (it runs the stage through \`hq infra\`)`,
        );
      return v;
    },
  };
}
