/**
 * The publishing credential is the Cloudflare token that opens the host's
 * state (`REPLICATOR_STATE_TOKEN`), scoped to the account. This module only
 * CHECKS it: it is present, one line, and the contract names a well-formed
 * account. It is masked, and it is NEVER written to the job's environment
 * file (GITHUB_ENV): every later step (an install script, the product's smoke
 * command, an artifact upload, a third-party action) would hold it. `publish`
 * reads it from the environment of ITS OWN step and hands it to the one
 * command that needs it (`pages.mjs`). Dependency-free, like the rest of the
 * toolkit.
 */
export function readOrchestratorCredentials(config, { env = process.env } = {}) {
  if (["pull_request", "pull_request_target"].includes(env.GITHUB_EVENT_NAME)) throw new Error("Pull requests cannot load publishing credentials");
  if (!/^[A-Z][A-Z0-9_]*$/.test(config.tokenEnv || "")) throw new Error("Invalid orchestrator tokenEnv");
  if (!/^[a-f0-9]{32}$/i.test(config.accountId || "")) throw new Error("Invalid orchestrator accountId");
  const token = env[config.tokenEnv];
  if (!token) throw new Error(`Configure the GitHub Actions secret ${config.tokenEnv}`);
  if (/[\r\n]/.test(token)) throw new Error(`${config.tokenEnv} must be one line`);
  return { token, account: config.accountId };
}

export async function loadOrchestratorCredentials(config, {
  env = process.env, log = console.log,
} = {}) {
  const { token } = readOrchestratorCredentials(config, { env });
  log(`::add-mask::${token.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`);
  log("Cloudflare credential checked. It stays in the environment of the publish step; nothing is written to the job environment.");
}
