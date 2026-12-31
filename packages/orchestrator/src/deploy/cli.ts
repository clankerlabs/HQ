#!/usr/bin/env node
import { readFile, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  resolveContract,
  parseOutputs,
  defaultBaseUrl,
  type ResolvedTarget,
  type StaticSiteContract,
} from "./contract.ts";
import {
  maskOrchestratorCredentials,
  readOrchestratorCredentials,
} from "./credentials.ts";
import { COMMIT_SHA, credentialFreeEnv } from "./environment.ts";
import {
  artifactIdentity,
  assertArtifactIdentity,
  SEAL_FILE,
  type ArtifactFiles,
} from "./artifact.ts";
import {
  assertPagesTarget,
  publishArtifact,
  type PublishReceipt,
} from "./pages.ts";

const RECEIPT_FILE = "static-site-receipt.json";
const OPERATIONS = ["validate", "seal", "credentials", "publish", "defaults"];

const argv = process.argv.slice(2);
// `--outputs <file>`: the stage's outputs (`orchestrator infra deploy --outputs-out`), where a contract names a project by output key.
const outputsAt = argv.indexOf("--outputs");
const outputsFile = outputsAt >= 0 ? argv[outputsAt + 1] : undefined;
if (outputsAt >= 0 && !outputsFile) throw new Error("--outputs needs a file");
const [operation, file] =
  outputsAt >= 0
    ? [...argv.slice(0, outputsAt), ...argv.slice(outputsAt + 2)]
    : argv;

if (!operation || !OPERATIONS.includes(operation) || !file)
  throw new Error(
    "Usage: cli.ts validate|seal|credentials|publish|defaults <product-contract.json> [--outputs <stage-outputs.json>]",
  );
const raw = await readFile(file, "utf8");
const config: StaticSiteContract = JSON.parse(raw);
const contractHash = createHash("sha256").update(raw).digest("hex");
const outputs = outputsFile
  ? parseOutputs(await readFile(outputsFile, "utf8"))
  : undefined;
if (operation === "defaults") {
  // What a workflow may not know before the stage is deployed: `STATIC_SITE_BASE_URL=<url>`, as lines for GITHUB_ENV.
  console.log(
    `STATIC_SITE_BASE_URL=${defaultBaseUrl(config, { environment: process.env.STATIC_SITE_ENV, branch: process.env.STATIC_SITE_BRANCH, outputs })}`,
  );
  process.exit(0);
}
const { site, release, targets, context } = resolveContract(
  config,
  process.env,
  { publishing: ["credentials", "publish"].includes(operation), outputs },
);
const identity = {
  product: config.product,
  version: config.toolkitVersion,
  contractHash,
  environment: site.environment,
  baseUrl: site.baseUrl,
  commit: process.env.GITHUB_SHA,
};
if (!COMMIT_SHA.test(identity.commit || ""))
  throw new Error("GITHUB_SHA is required for release artifact identity");

if (operation === "validate")
  console.log(
    `Validated ${config.product}/${site.environment} (${config.adapter})`,
  );
if (operation === "credentials")
  maskOrchestratorCredentials(release.orchestrator);
if (operation === "seal") {
  for (const directory of new Set(targets.map((t) => t.outputDirectory))) {
    await writeFile(
      path.join(directory, SEAL_FILE),
      JSON.stringify(
        { ...identity, files: await artifactIdentity(directory) },
        null,
        2,
      ) + "\n",
    );
  }
  console.log(
    "Sealed the checked artifacts; publishing will not rebuild them.",
  );
}
if (operation === "publish") {
  // The credential is read from THIS step's environment and goes to the checks and to the one
  // upload command only; it was never written to the job's environment, and the product's smoke
  // hook runs without it.
  const { token, account } = readOrchestratorCredentials(release.orchestrator);
  const tokenEnv = release.orchestrator.tokenEnv;
  type TargetReceipt = PublishReceipt & {
    smoke: "pending" | "passed" | "failed";
  };
  const receipts: TargetReceipt[] = [];
  const saveReceipts = () =>
    writeFile(
      RECEIPT_FILE,
      JSON.stringify({ ...identity, targets: receipts }, null, 2) + "\n",
    );
  const report = async (text: string) => {
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, text);
  };
  const runSmoke = (target: ResolvedTarget, url: string) => {
    const result = spawnSync(
      "bash",
      ["-euo", "pipefail", "-c", target.smokeCommand],
      {
        stdio: "inherit",
        // The hook reads the contract it was published from under the name the build command gets (`STATIC_SITE_CONTRACT`).
        env: {
          ...credentialFreeEnv(process.env, tokenEnv),
          STATIC_DEPLOY_URL: url,
          STATIC_DEPLOY_TARGET: target.key,
          STATIC_SITE_CONTRACT: path.resolve(file),
        },
      },
    );
    if (result.error || result.status !== 0)
      throw new Error(`Product smoke hook failed for ${target.key}: ${url}`);
  };
  // Check EVERY resource and artifact before the first write. There is no
  // create, import, branch change, domain attachment or DNS API in this core.
  const checked: { target: ResolvedTarget; check: () => Promise<void> }[] = [];
  for (const target of targets) {
    await assertPagesTarget(target, { account, token });
    const seal: typeof identity & { files: ArtifactFiles } = JSON.parse(
      await readFile(path.join(target.outputDirectory, SEAL_FILE), "utf8"),
    );
    for (const [key, value] of Object.entries(identity))
      if (seal[key as keyof typeof identity] !== value)
        throw new Error(`Artifact ${key} does not match this release`);
    const check = () =>
      assertArtifactIdentity(target.outputDirectory, seal.files);
    await check();
    checked.push({ target, check });
  }
  // Products may ship one artifact to two hostnames. Finish both uploads
  // before their API/Expo hooks compare the public and app release.
  const smokeQueue: {
    target: ResolvedTarget;
    url: string;
    receipt: TargetReceipt;
  }[] = [];
  for (const { target, check } of checked) {
    const urls: string[] = [];
    const published = await publishArtifact(target, context, {
      account,
      token,
      tokenEnv,
      check,
      smoke: async (url) => {
        urls.push(url);
      },
    });
    const receipt: TargetReceipt = { ...published, smoke: "pending" };
    receipts.push(receipt);
    smokeQueue.push(...urls.map((url) => ({ target, url, receipt })));
    // Persist after EACH upload so a partial multi-project release remains
    // diagnosable. Recovery is an explicit operator decision, never auto-undo.
    await saveReceipts();
    if (process.env.GITHUB_OUTPUT) {
      const served =
        context.branch === target.productionBranch
          ? `https://${receipt.project}.pages.dev`
          : receipt.url;
      await appendFile(
        process.env.GITHUB_OUTPUT,
        `${target.key}_url=${served}\n${target.key}_immutable_url=${receipt.url}\n`,
      );
    }
    await report(
      `\n### ${config.product}: ${target.key}\n\nUploaded, smoke pending: ${receipt.url}\n\nProject ID: ${receipt.projectId}\n\nPrevious deployment: ${receipt.previousDeployment ?? "none"}\n\nNo infrastructure or DNS changes.\n`,
    );
  }
  for (const { target, url, receipt } of smokeQueue) {
    try {
      runSmoke(target, url);
    } catch (error) {
      receipt.smoke = "failed";
      await saveReceipts();
      throw error;
    }
  }
  for (const receipt of receipts) receipt.smoke = "passed";
  await saveReceipts();
  await report("\nAll configured product smoke hooks passed.\n");
}
