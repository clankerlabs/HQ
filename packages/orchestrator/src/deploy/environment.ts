/** The name of a Cloudflare Pages project. */
export const PAGES_PROJECT = /^[a-z0-9][a-z0-9-]{0,57}$/;
/** The id of a Cloudflare account. */
export const ACCOUNT_ID = /^[a-f0-9]{32}$/i;
/** A whole Git commit id. */
export const COMMIT_SHA = /^[a-f0-9]{40}$/i;

/** Which environments a product has, and the origins a build of it needs. */
export interface EnvironmentProfile {
  environments: string[];
  dynamicOrigin?: boolean;
  appOrigin?: boolean;
}

/** The site a run publishes. */
export interface SiteEnvironment {
  environment: string;
  baseUrl: string;
  dynamicOrigin?: string;
  appOrigin?: string;
}

/** What a run is of: the environment, the Pages branch, and the commit and event that started it. */
export interface ReleaseContext {
  environment: string;
  branch?: string | undefined;
  /** The only ref a permanent environment is released from. */
  releaseRef?: string | undefined;
  sha?: string | undefined;
  ref?: string | undefined;
  event?: string | undefined;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`[static-site] ${name} is required`);
  return value;
}

export function normalizeOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("[static-site] Expected an absolute HTTP(S) origin");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "[static-site] Expected an HTTP(S) origin without credentials, path, query, or fragment",
    );
  }
  return url.origin;
}

/** The Pages branch alias a preview URL carries: lower-case, dashes, at most 28 characters. */
export const previewAlias = (branch = ""): string =>
  branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 28)
    .replace(/^-+|-+$/g, "");

const PROFILE_KEYS = ["environments", "dynamicOrigin", "appOrigin"];

/** The environment profile is exactly the allowlist plus the two optional origin requirements. */
export function assertProfile(
  profile: EnvironmentProfile | undefined,
): asserts profile is EnvironmentProfile {
  if (!profile || typeof profile !== "object")
    throw new Error("Declare the environment allowlist");
  for (const key of Object.keys(profile)) {
    if (!PROFILE_KEYS.includes(key))
      throw new Error(`Unknown environmentProfile key: ${key}`);
  }
}

export function readEnvironment(
  profile: EnvironmentProfile,
  { env = process.env }: { env?: NodeJS.ProcessEnv } = {},
): SiteEnvironment {
  assertProfile(profile);
  const environment = required(env, "STATIC_SITE_ENV");
  if (!profile.environments.includes(environment))
    throw new Error(
      `[static-site] Unsupported STATIC_SITE_ENV; expected ${profile.environments.join(" or ")}`,
    );
  const result: SiteEnvironment = {
    environment,
    baseUrl: normalizeOrigin(required(env, "STATIC_SITE_BASE_URL")),
  };
  if (profile.dynamicOrigin)
    result.dynamicOrigin = normalizeOrigin(required(env, "STATIC_SITE_ORIGIN"));
  if (profile.appOrigin)
    result.appOrigin = normalizeOrigin(required(env, "STATIC_SITE_APP_ORIGIN"));
  return result;
}

export function assertReleaseContext(
  { environment, branch, releaseRef, sha, ref, event }: ReleaseContext,
  productionBranch: string,
): void {
  if (["pull_request", "pull_request_target"].includes(event ?? ""))
    throw new Error("Pull requests cannot receive publishing credentials");
  if (!COMMIT_SHA.test(sha || ""))
    throw new Error("A full Git commit SHA is required");
  if (!branch || !/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,127}$/.test(branch))
    throw new Error("An explicit Pages branch is required");
  if (!productionBranch)
    throw new Error("The Pages production branch must be declared");
  if (environment === "preview") {
    // Pages normalizes aliases. Reject aliases colliding after normalization too.
    if (
      branch === productionBranch ||
      previewAlias(branch) === previewAlias(productionBranch)
    )
      throw new Error("A preview cannot use the production branch");
  } else if (!releaseRef || ref !== releaseRef || branch !== productionBranch) {
    throw new Error(
      `${environment} requires its declared release ref and Pages production branch`,
    );
  }
}

/**
 * A copy of `env` without the publishing credential, under every name it can
 * have: what a command that does not need the credential runs with (the
 * product's smoke hook, the installer that fetches the publisher).
 */
export function credentialFreeEnv(
  env: NodeJS.ProcessEnv,
  tokenEnv: string,
): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of [tokenEnv, "CLOUDFLARE_API_TOKEN"]) delete out[name];
  return out;
}
