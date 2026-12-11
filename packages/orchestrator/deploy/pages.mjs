import { spawnSync } from "node:child_process";
import { assertReleaseContext, credentialFreeEnv } from "./environment.mjs";

export async function assertPagesTarget(target, {
  account, token, fetchImpl = fetch,
} = {}) {
  if (!token || !/^[a-f0-9]{32}$/i.test(account || "")) throw new Error("Cloudflare credentials must be loaded from the orchestrator first");
  if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(target.project || "")) throw new Error("Invalid Pages project");
  const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/pages/projects/${target.project}`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30000),
  });
  const data = await response.json();
  if (!response.ok || !data.success) throw new Error(`Pages project lookup failed (HTTP ${response.status}). Declare the project in the repository's orchestrator config; publishing never creates or adopts infrastructure.`);
  if (data.result.name !== target.project || data.result.production_branch !== target.productionBranch) throw new Error("Pages project name or production branch does not match deployment configuration");
  return { id: data.result.id, previousDeployment: data.result.canonical_deployment?.id || null };
}

export async function publishArtifact(target, context, {
  account = process.env.CLOUDFLARE_ACCOUNT_ID,
  token = process.env.CLOUDFLARE_API_TOKEN,
  tokenEnv = "REPLICATOR_STATE_TOKEN", env = process.env,
  run = spawnSync, fetchImpl = fetch, check, smoke, log = console.log,
} = {}) {
  assertReleaseContext({ ...context, productionBranch: target.productionBranch });
  if (!/^\d+\.\d+\.\d+$/.test(target.wranglerVersion || "")) throw new Error("Pin Wrangler to an exact version");
  const previous = await assertPagesTarget(target, { account, token, fetchImpl });
  if (typeof check !== "function" || typeof smoke !== "function") throw new Error("Artifact check and product smoke hooks are required");
  await check();
  // The pinned Wrangler, fetched and run by pnpm (the action puts it on PATH): the one
  // package manager a repository's pipeline already installs with. Two commands, so the
  // credential is held by ONE: the first fetches and installs the exact version with the
  // credential absent (any install script runs without it), the second runs it from
  // pnpm's cache with exactly the two variables Wrangler reads and nothing else of ours.
  const wrangler = `wrangler@${target.wranglerVersion}`;
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 10 * 1024 * 1024 };
  const base = credentialFreeEnv(env, tokenEnv);
  const fetched = run("pnpm", ["dlx", wrangler, "--version"], { ...options, env: base });
  if (fetched.error || fetched.status !== 0) throw new Error("Wrangler could not be installed at the pinned version; nothing was uploaded");
  const result = run("pnpm", [
    "dlx", wrangler, "pages", "deploy", target.outputDirectory,
    "--project-name", target.project, "--branch", context.branch,
    "--commit-hash", context.sha, "--commit-dirty=false",
  ], { ...options, env: { ...base, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: "false" } });
  const text = `${result.stdout || ""}\n${result.stderr || ""}`.replaceAll(token, "[REDACTED]");
  log(text);
  if (result.error || result.status !== 0) throw new Error("Wrangler upload failed; no automatic rollback or resource mutation was attempted");
  const escaped = target.project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const url = text.match(new RegExp(`https://[a-z0-9-]+\\.${escaped}\\.pages\\.dev`))?.[0];
  if (!url) throw new Error("Wrangler did not report an immutable deployment URL");
  await smoke(url);
  if (context.branch === target.productionBranch) await smoke(`https://${target.project}.pages.dev`);
  return { project: target.project, projectId: previous.id, ...previous, url, branch: context.branch, commit: context.sha };
}
