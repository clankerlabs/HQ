import { spawnSync } from "node:child_process";
import path from "node:path";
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

/**
 * `target.wranglerDir` (optional) is a folder, relative to `cwd`, whose package.json holds Wrangler as a
 * devDependency at the pinned version, installed from a committed lockfile: the publisher is then `pnpm exec
 * wrangler` run from that folder, and nothing is fetched at publish time. Without it the pinned version is
 * fetched with `pnpm dlx` (a static site that has no such folder). Either way the version is the pin.
 */
export async function publishArtifact(target, context, {
  account = process.env.CLOUDFLARE_ACCOUNT_ID,
  token = process.env.CLOUDFLARE_API_TOKEN,
  tokenEnv = "REPLICATOR_STATE_TOKEN", env = process.env,
  run = spawnSync, fetchImpl = fetch, check, smoke, log = console.log, cwd = process.cwd(),
} = {}) {
  assertReleaseContext({ ...context, productionBranch: target.productionBranch });
  if (!/^\d+\.\d+\.\d+$/.test(target.wranglerVersion || "")) throw new Error("Pin Wrangler to an exact version");
  const previous = await assertPagesTarget(target, { account, token, fetchImpl });
  if (typeof check !== "function" || typeof smoke !== "function") throw new Error("Artifact check and product smoke hooks are required");
  await check();
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 10 * 1024 * 1024 };
  const base = credentialFreeEnv(env, tokenEnv);
  const deploy = ["pages", "deploy"];
  const flags = [
    "--project-name", target.project, "--branch", context.branch,
    "--commit-hash", context.sha, "--commit-dirty=false",
  ];
  let command;
  let runOptions;
  let directory = target.outputDirectory;
  if (target.wranglerDir) {
    // The committed Wrangler: the credential is never in the environment of the version probe, and the
    // installed version must be the pin (the lockfile and the pin move together, one test holds them equal).
    const home = path.resolve(cwd, target.wranglerDir);
    const probe = run("pnpm", ["exec", "wrangler", "--version"], { ...options, env: base, cwd: home });
    const escaped = target.wranglerVersion.replaceAll(".", "\\.");
    if (probe.error || probe.status !== 0 || !new RegExp(`(^|\\s)${escaped}(\\s|$)`, "m").test(String(probe.stdout || ""))) {
      throw new Error(`The Wrangler installed in ${target.wranglerDir} is not the pinned ${target.wranglerVersion}; nothing was uploaded`);
    }
    command = ["exec", "wrangler", ...deploy];
    runOptions = { ...options, cwd: home };
    directory = path.resolve(cwd, target.outputDirectory);
  } else {
    // The pinned Wrangler, fetched and run by pnpm (the action puts it on PATH): the one
    // package manager a repository's pipeline already installs with. Two commands, so the
    // credential is held by ONE: the first fetches and installs the exact version with the
    // credential absent (any install script runs without it), the second runs it from
    // pnpm's cache with exactly the two variables Wrangler reads and nothing else of ours.
    const wrangler = `wrangler@${target.wranglerVersion}`;
    const fetched = run("pnpm", ["dlx", wrangler, "--version"], { ...options, env: base });
    if (fetched.error || fetched.status !== 0) throw new Error("Wrangler could not be installed at the pinned version; nothing was uploaded");
    command = ["dlx", wrangler, ...deploy];
    runOptions = options;
  }
  const result = run("pnpm", [...command, directory, ...flags], {
    ...runOptions,
    env: { ...base, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: "false" },
  });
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
