import { readFileSync } from "node:fs";
import path from "node:path";
import type { CredentialSource } from "./credentials.ts";
import {
  assertProfile,
  assertReleaseContext,
  normalizeOrigin,
  previewAlias,
  readEnvironment,
  type EnvironmentProfile,
  type ReleaseContext,
  type SiteEnvironment,
  ACCOUNT_ID,
  PAGES_PROJECT,
} from "./environment.ts";

/** A Pages project: its name, or the key of the stage output that carries it. */
type ProjectReference = string | { fromOutput: string };

/** One artifact of the product and the Pages project it goes to in each environment. */
interface ContractTarget {
  key: string;
  artifactName: string;
  outputDirectory: string;
  smokeCommand: string;
  environments: Record<
    string,
    { project: ProjectReference; productionBranch: string }
  >;
}

interface ContractEnvironment {
  /** The canonical URL; a preview has none, it is served at its branch's alias. */
  baseUrl?: string;
  releaseRef?: string;
  dynamicOrigin?: string;
  appOrigin?: string;
  orchestrator: CredentialSource;
}

/** The product contract a repository keeps (`deploy/static-site.json`). */
export interface StaticSiteContract {
  schemaVersion: 1;
  toolkitVersion: string;
  product: string;
  adapter: "vite" | "astro" | "astro-expo";
  environmentProfile: EnvironmentProfile;
  wranglerVersion: string;
  targets: ContractTarget[];
  environments: Record<string, ContractEnvironment>;
}

/** The outputs of a deployed stage. */
export type StageOutputs = Record<string, unknown>;

/** A target in one environment. */
export interface ResolvedTarget extends Omit<ContractTarget, "environments"> {
  /** Unknown only offline, for a project named by a stage output. */
  project: string | undefined;
  productionBranch: string;
  wranglerVersion: string;
}

export interface ResolvedContract {
  site: SiteEnvironment;
  release: ContractEnvironment;
  targets: ResolvedTarget[];
  context: ReleaseContext;
}

// ONE source for the version a contract must name: this package's own.
export const TOOLKIT_VERSION: string = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).version;

// A Pages project is named in the contract, or by the key of the stage output that
// carries it (`{ "fromOutput": "publicProject" }`): the repository's infrastructure
// config owns the name, so renaming a project there needs no contract edit.
const OUTPUT_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TARGET_KEYS = [
  "key",
  "artifactName",
  "outputDirectory",
  "smokeCommand",
  "environments",
];

/** Shape only: a name, or exactly `{ fromOutput: <key> }`. Nothing is read from any outputs here. */
function validateProject(project: ProjectReference, environment: string): void {
  if (typeof project === "string") {
    if (!PAGES_PROJECT.test(project))
      throw new Error(`Missing ${environment} target configuration`);
    return;
  }
  if (
    Object.keys(project).join() !== "fromOutput" ||
    !OUTPUT_KEY.test(project.fromOutput || "")
  )
    throw new Error(
      `Invalid ${environment} project: a Pages project name, or { "fromOutput": "<output key>" }`,
    );
}

/** Read a stage's outputs file (the one `hq infra deploy --outputs-out` writes): a JSON object of plain values. */
export function parseOutputs(text: string): StageOutputs {
  let outputs: unknown;
  try {
    outputs = JSON.parse(text);
  } catch {
    throw new Error(`The outputs file is not JSON`);
  }
  if (outputs === null || typeof outputs !== "object" || Array.isArray(outputs))
    throw new Error(`The outputs file must be a JSON object of stage outputs`);
  return outputs as StageOutputs;
}

function resolveProject(
  project: ProjectReference,
  outputs: StageOutputs | undefined,
  { key, publishing }: { key: string; publishing: boolean },
): string | undefined {
  if (typeof project === "string") return project;
  if (!outputs) {
    // Offline validation and sealing check shape only; the upload cannot name a project it has not resolved.
    if (publishing)
      throw new Error(
        `Target ${key} names its project from a stage output: pass the outputs file (--outputs <file>, written by \`hq infra deploy --outputs-out\`)`,
      );
    return undefined;
  }
  const value = outputs[project.fromOutput];
  if (typeof value !== "string" || !PAGES_PROJECT.test(value)) {
    throw new Error(
      `Target ${key}: stage output \`${project.fromOutput}\` ${value === undefined ? `is missing (outputs hold: ${Object.keys(outputs).sort().join(", ") || "nothing"})` : "is not a valid Pages project name"}`,
    );
  }
  return value;
}

/** Checks a contract as it was read; throws on the first thing it does not say or says wrong. */
export function validateContract(
  config: StaticSiteContract,
): StaticSiteContract {
  if (config.schemaVersion !== 1 || config.toolkitVersion !== TOOLKIT_VERSION)
    throw new Error(
      `Unsupported contract version: this toolkit is ${TOOLKIT_VERSION}, the contract names ${config.toolkitVersion}`,
    );
  if (!/^[a-z][a-z0-9-]+$/.test(config.product || ""))
    throw new Error("Declare a product slug");
  if (!["vite", "astro", "astro-expo"].includes(config.adapter))
    throw new Error("Declare a build adapter");
  assertProfile(config.environmentProfile);
  if (
    !Array.isArray(config.environmentProfile?.environments) ||
    !config.environmentProfile.environments.length
  )
    throw new Error("Declare the environment allowlist");
  if (!/^\d+\.\d+\.\d+$/.test(config.wranglerVersion || ""))
    throw new Error("Pin Wrangler");
  if (!Array.isArray(config.targets) || !config.targets.length)
    throw new Error("Declare Pages targets");
  if (new Set(config.targets.map((t) => t.key)).size !== config.targets.length)
    throw new Error("Duplicate target keys");
  for (const environment of config.environmentProfile.environments) {
    const release = config.environments?.[environment];
    if (!release) throw new Error(`Missing ${environment} configuration`);
    if (environment !== "preview") {
      normalizeOrigin(release.baseUrl ?? "");
      if (!/^refs\/heads\/.+/.test(release.releaseRef || ""))
        throw new Error("Declare a release ref");
    }
    for (const target of config.targets) {
      if (!/^[a-z][a-z0-9_]*$/.test(target.key || ""))
        throw new Error("Invalid target key");
      const unknown = Object.keys(target).find((k) => !TARGET_KEYS.includes(k));
      if (unknown)
        throw new Error(`Target ${target.key}: unknown key ${unknown}`);
      const spec = target.environments?.[environment];
      if (!spec || !spec.project || !spec.productionBranch)
        throw new Error(`Missing ${environment} target configuration`);
      validateProject(spec.project, environment);
      if (
        !target.outputDirectory ||
        path.isAbsolute(target.outputDirectory) ||
        target.outputDirectory.split(/[\\/]/).includes("..")
      )
        throw new Error("Output must stay inside the consumer repository");
      if (!target.artifactName || !target.smokeCommand)
        throw new Error("Declare artifact name and smoke hook");
    }
    const { orchestrator } = release;
    if (!orchestrator)
      throw new Error("Declare the orchestrator credential source");
    if (!/^[A-Z][A-Z0-9_]*$/.test(orchestrator.tokenEnv || ""))
      throw new Error("Missing orchestrator tokenEnv");
    if (!ACCOUNT_ID.test(orchestrator.accountId || ""))
      throw new Error("Missing orchestrator accountId");
  }
  return config;
}

/**
 * The canonical URL a run of `environment` serves: the declared one, or for a preview the
 * Pages alias of its branch on the first target's project (resolved from the stage outputs).
 * Lets a workflow name `STATIC_SITE_BASE_URL` without knowing a project's name.
 */
export function defaultBaseUrl(
  config: StaticSiteContract,
  {
    environment = "",
    branch,
    outputs,
  }: {
    environment?: string | undefined;
    branch?: string | undefined;
    outputs?: StageOutputs | undefined;
  },
): string {
  validateContract(config);
  if (!config.environmentProfile.environments.includes(environment))
    throw new Error(
      `Unsupported environment ${environment}; expected ${config.environmentProfile.environments.join(" or ")}`,
    );
  if (environment !== "preview")
    return normalizeOrigin(config.environments[environment]!.baseUrl!);
  const alias = previewAlias(branch);
  if (!alias) throw new Error("A preview needs its explicit Pages branch");
  const first = config.targets[0]!;
  const project = resolveProject(first.environments.preview!.project, outputs, {
    key: first.key,
    publishing: true,
  });
  return `https://${alias}.${project}.pages.dev`;
}

/** The contract in the environment a run names, checked against what the run says of itself. */
export function resolveContract(
  config: StaticSiteContract,
  env: NodeJS.ProcessEnv = process.env,
  {
    publishing = false,
    outputs,
  }: { publishing?: boolean; outputs?: StageOutputs | undefined } = {},
): ResolvedContract {
  validateContract(config);
  const site = readEnvironment(config.environmentProfile, { env });
  const release = config.environments[site.environment]!;
  if (release.dynamicOrigin && site.dynamicOrigin !== release.dynamicOrigin)
    throw new Error("Dynamic API origin differs from the declared environment");
  if (release.appOrigin && site.appOrigin !== release.appOrigin)
    throw new Error("App origin differs from the declared environment");
  const targets = config.targets.map(({ environments, ...t }) => {
    const spec = environments[site.environment]!;
    return {
      ...t,
      ...spec,
      project: resolveProject(spec.project, outputs, {
        key: t.key,
        publishing,
      }),
      wranglerVersion: config.wranglerVersion,
    };
  });
  if (site.environment !== "preview" && site.baseUrl !== release.baseUrl)
    throw new Error("Canonical URL differs from the declared environment");
  if (site.environment === "preview") {
    const alias = previewAlias(env.STATIC_SITE_BRANCH);
    // An unresolved project (offline validation) cannot be compared; publishing always resolves it.
    if (
      !alias ||
      (targets[0]?.project &&
        site.baseUrl !== `https://${alias}.${targets[0].project}.pages.dev`)
    )
      throw new Error(
        "Preview canonical must match its explicit Pages branch alias",
      );
  }
  const context: ReleaseContext = {
    environment: site.environment,
    branch: env.STATIC_SITE_BRANCH,
    sha: env.GITHUB_SHA,
    ref: env.GITHUB_REF,
    event: env.GITHUB_EVENT_NAME,
    releaseRef: release.releaseRef,
  };
  if (publishing)
    for (const target of targets)
      assertReleaseContext(context, target.productionBranch);
  return { site, release, targets, context };
}
