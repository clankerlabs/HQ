export function required(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`[static-site] ${name} is required`);
  return value;
}

export function normalizeOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("[static-site] Expected an absolute HTTP(S) origin"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("[static-site] Expected an HTTP(S) origin without credentials, path, query, or fragment");
  }
  return url.origin;
}

/** The Pages branch alias a preview URL carries: lower-case, dashes, at most 28 characters. */
export const previewAlias = branch => (branch || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 28).replace(/^-+|-+$/g, "");

const PROFILE_KEYS = ["environments", "dynamicOrigin", "appOrigin"];
// Options 1.x accepted and 2.0.0 removed: every run now reads absolute origins from
// STATIC_SITE_BASE_URL (and STATIC_SITE_ORIGIN / STATIC_SITE_APP_ORIGIN), nothing else.
const REMOVED_PROFILE_KEYS = ["baseUrlKeys", "allowHostname", "allowUrlPrefix"];

/** The environment profile is exactly the allowlist plus the two optional origin requirements. */
export function assertProfile(profile) {
  if (!profile || typeof profile !== "object") throw new Error("Declare the environment allowlist");
  for (const key of Object.keys(profile)) {
    if (REMOVED_PROFILE_KEYS.includes(key)) throw new Error(`environmentProfile.${key} was removed in 2.0.0: set STATIC_SITE_BASE_URL to the full origin (https://host) and drop the option`);
    if (!PROFILE_KEYS.includes(key)) throw new Error(`Unknown environmentProfile key: ${key}`);
  }
}

export function readEnvironment(profile, { env = process.env, requireProject = false } = {}) {
  assertProfile(profile);
  const environment = required(env, "STATIC_SITE_ENV");
  if (!profile.environments.includes(environment)) throw new Error(`[static-site] Unsupported STATIC_SITE_ENV; expected ${profile.environments.join(" or ")}`);
  const result = { environment, baseUrl: normalizeOrigin(required(env, "STATIC_SITE_BASE_URL")) };
  if (profile.dynamicOrigin) result.dynamicOrigin = normalizeOrigin(required(env, "STATIC_SITE_ORIGIN"));
  if (profile.appOrigin) result.appOrigin = normalizeOrigin(required(env, "STATIC_SITE_APP_ORIGIN"));
  result.project = requireProject ? required(env, "STATIC_SITE_PROJECT") : undefined;
  if (result.project && !/^[a-z0-9][a-z0-9-]{0,57}$/.test(result.project)) throw new Error("[static-site] Invalid STATIC_SITE_PROJECT");
  return result;
}

export function assertReleaseContext({ environment, branch, productionBranch, releaseRef, sha, ref, event }) {
  if (["pull_request", "pull_request_target"].includes(event)) throw new Error("Pull requests cannot receive publishing credentials");
  if (!/^[a-f0-9]{40}$/i.test(sha || "")) throw new Error("A full Git commit SHA is required");
  if (!branch || !/^[a-zA-Z0-9][a-zA-Z0-9/_-]{0,127}$/.test(branch)) throw new Error("An explicit Pages branch is required");
  if (!productionBranch) throw new Error("The Pages production branch must be declared");
  if (environment === "preview") {
    // Pages normalizes aliases. Reject aliases colliding after normalization too.
    if (branch === productionBranch || previewAlias(branch) === previewAlias(productionBranch)) throw new Error("A preview cannot use the production branch");
  } else if (!releaseRef || ref !== releaseRef || branch !== productionBranch) {
    throw new Error(`${environment} requires its declared release ref and Pages production branch`);
  }
}

/**
 * A copy of `env` without the publishing credential, under every name it can
 * have: what a command that does not need the credential runs with (the
 * product's smoke hook, the installer that fetches the publisher).
 */
export function credentialFreeEnv(env, tokenEnv) {
  const out = { ...env };
  for (const name of [tokenEnv, "CLOUDFLARE_API_TOKEN"]) if (name) delete out[name];
  return out;
}
