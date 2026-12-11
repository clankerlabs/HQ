#!/usr/bin/env node
import { readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolveContract, parseOutputs, defaultBaseUrl } from "./contract.mjs";
import { loadOrchestratorCredentials, readOrchestratorCredentials } from "./credentials.mjs";
import { credentialFreeEnv } from "./environment.mjs";
import { artifactIdentity, assertArtifactIdentity, SEAL_FILE } from "./artifact.mjs";
import { assertPagesTarget, publishArtifact } from "./pages.mjs";

const RECEIPT_FILE = "static-site-receipt.json";

const argv = process.argv.slice(2);
// `--outputs <file>`: the stage's outputs (`orchestrator infra deploy --outputs-out`), where a contract names a project by output key.
const outputsAt = argv.indexOf("--outputs");
const outputsFile = outputsAt >= 0 ? argv[outputsAt + 1] : undefined;
if (outputsAt >= 0 && !outputsFile) throw new Error("--outputs needs a file");
const [operation, file] = outputsAt >= 0 ? [...argv.slice(0, outputsAt), ...argv.slice(outputsAt + 2)] : argv;

if (!["validate", "seal", "credentials", "publish", "defaults"].includes(operation) || !file) throw new Error("Usage: cli.mjs validate|seal|credentials|publish|defaults <product-contract.json> [--outputs <stage-outputs.json>]");
const raw = await readFile(file, "utf8");
const config = JSON.parse(raw);
const contractHash = createHash("sha256").update(raw).digest("hex");
const outputs = outputsFile ? parseOutputs(await readFile(outputsFile, "utf8")) : undefined;
if (operation === "defaults") {
  // What a workflow may not know before the stage is deployed: `STATIC_SITE_BASE_URL=<url>`, as lines for GITHUB_ENV.
  console.log(`STATIC_SITE_BASE_URL=${defaultBaseUrl(config, { environment: process.env.STATIC_SITE_ENV, branch: process.env.STATIC_SITE_BRANCH, outputs })}`);
  process.exit(0);
}
const { site, release, targets, context } = resolveContract(config, process.env, { publishing: ["credentials", "publish"].includes(operation), outputs });
const identity = { product: config.product, version: config.toolkitVersion, contractHash, environment: site.environment, baseUrl: site.baseUrl, commit: process.env.GITHUB_SHA };
if (!/^[a-f0-9]{40}$/i.test(identity.commit || "")) throw new Error("GITHUB_SHA is required for release artifact identity");

if (operation === "validate") console.log(`Validated ${config.product}/${site.environment} (${config.adapter})`);
if (operation === "credentials") await loadOrchestratorCredentials(release.orchestrator);
if (operation === "seal") {
  for (const directory of new Set(targets.map(t => t.outputDirectory))) {
    await writeFile(path.join(directory, SEAL_FILE), JSON.stringify({ ...identity, files: await artifactIdentity(directory) }, null, 2) + "\n");
  }
  console.log("Sealed the checked artifacts; publishing will not rebuild them.");
}
if (operation === "publish") {
  // The credential is read from THIS step's environment and goes to the checks and to the one
  // upload command only; it was never written to the job's environment, and the product's smoke
  // hook runs without it.
  const { token, account } = readOrchestratorCredentials(release.orchestrator);
  const tokenEnv = release.orchestrator.tokenEnv;
  const receipts = [];
  const smokeQueue = [];
  // Check EVERY resource and artifact before the first write. There is no
  // create, import, branch change, domain attachment or DNS API in this core.
  const checks = new Map();
  for (const target of targets) {
    await assertPagesTarget(target, { account, token });
    const seal = JSON.parse(await readFile(path.join(target.outputDirectory, SEAL_FILE), "utf8"));
    for (const [key, value] of Object.entries(identity)) if (seal[key] !== value) throw new Error(`Artifact ${key} does not match this release`);
    const check = () => assertArtifactIdentity(target.outputDirectory, seal.files);
    await check();
    checks.set(target.key, check);
  }
  for (const target of targets) {
    const runSmoke = async url => {
      const result = spawnSync("bash", ["-euo", "pipefail", "-c", target.smokeCommand], {
        stdio: "inherit",
        // The hook reads the contract it was published from under the name the build command gets (`STATIC_SITE_CONTRACT`).
        env: { ...credentialFreeEnv(process.env, tokenEnv), STATIC_DEPLOY_URL: url, STATIC_DEPLOY_TARGET: target.key, STATIC_SITE_CONTRACT: path.resolve(file) },
      });
      if (result.error || result.status !== 0) throw new Error(`Product smoke hook failed for ${target.key}: ${url}`);
    };
    // Products may ship one artifact to two hostnames. Finish both uploads
    // before their API/Expo hooks compare the public and app release.
    const receipt = await publishArtifact(target, context, {
      account, token, tokenEnv,
      check: checks.get(target.key),
      smoke: async url => { smokeQueue.push({ target, url, runSmoke }); },
    });
    receipt.smoke = "pending";
    receipts.push(receipt);
    // Persist after EACH upload so a partial multi-project release remains
    // diagnosable. Recovery is an explicit operator decision, never auto-undo.
    await writeFile(RECEIPT_FILE, JSON.stringify({ ...identity, targets: receipts }, null, 2) + "\n");
    if (process.env.GITHUB_OUTPUT) {
      const served = context.branch === target.productionBranch ? `https://${target.project}.pages.dev` : receipt.url;
      await appendFile(process.env.GITHUB_OUTPUT, `${target.key}_url=${served}\n${target.key}_immutable_url=${receipt.url}\n`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `\n### ${config.product}: ${target.key}\n\nUploaded, smoke pending: ${receipt.url}\n\nProject ID: ${receipt.projectId}\n\nPrevious deployment: ${receipt.previousDeployment || "none"}\n\nNo infrastructure or DNS changes.\n`);
  }
  for (const { target, url, runSmoke } of smokeQueue) {
    try { await runSmoke(url); } catch (error) {
      receipts.find(r => r.project === target.project).smoke = "failed";
      await writeFile(RECEIPT_FILE, JSON.stringify({ ...identity, targets: receipts }, null, 2) + "\n");
      throw error;
    }
  }
  for (const receipt of receipts) receipt.smoke = "passed";
  await writeFile(RECEIPT_FILE, JSON.stringify({ ...identity, targets: receipts }, null, 2) + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, "\nAll configured product smoke hooks passed.\n");
}
