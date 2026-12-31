import test from "node:test";
import assert from "node:assert/strict";
import {
  readFile,
  writeFile,
  mkdir,
  chmod,
  readdir,
  rm,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * The whole CLI, executed: `credentials` then `publish` against a fake Cloudflare API and a fake
 * `pnpm`. The state token is the job's secret; it must reach the Wrangler upload and nothing else:
 * never the job's environment file, never the install, never the product's smoke hook.
 */
const CLI = new URL("../../src/deploy/cli.ts", import.meta.url).pathname;
const sha = "c".repeat(40);
const TOKEN = "state-token-for-the-publish-test";
const config = JSON.parse(
  await readFile(
    new URL("../../src/deploy/examples/vite-single.json", import.meta.url),
    "utf8",
  ),
);
config.environments.production.orchestrator.accountId = "a".repeat(32);

test("publish: the token never lands in GITHUB_ENV, the install or the smoke hook; the upload alone holds it", async () => {
  const dir = tempDir("static-credential-");
  try {
    await mkdir(path.join(dir, "dist"));
    await writeFile(path.join(dir, "dist", "index.html"), "<p>site</p>");
    await mkdir(path.join(dir, "bin"));
    await mkdir(path.join(dir, "rec"));
    // a fake pnpm: records its environment and its arguments, answers with an immutable URL
    await writeFile(
      path.join(dir, "bin", "pnpm"),
      '#!/bin/sh\nenv > "$REC/call-$(date +%s%N).env"\necho "$@" >> "$REC/args"\necho https://abc123.example-public.pages.dev\n',
    );
    await chmod(path.join(dir, "bin", "pnpm"), 0o755);
    // a fake Cloudflare: the project exists and matches the contract
    await writeFile(
      path.join(dir, "fetch.mjs"),
      'globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { name: "example-public", id: "p", production_branch: "main", canonical_deployment: null } }) });\n',
    );
    config.targets[0].smokeCommand = 'env > "$REC/smoke.env"';
    const contract = path.join(dir, "contract.json");
    await writeFile(contract, JSON.stringify(config));
    const githubEnv = path.join(dir, "github-env");
    await writeFile(githubEnv, "");
    const env = {
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      REC: path.join(dir, "rec"),
      GITHUB_ENV: githubEnv,
      GITHUB_SHA: sha,
      GITHUB_REF: "refs/heads/main",
      GITHUB_EVENT_NAME: "push",
      STATIC_SITE_ENV: "production",
      STATIC_SITE_BRANCH: "main",
      STATIC_SITE_BASE_URL: "https://example.test",
      NODE_OPTIONS: `--import ${path.join(dir, "fetch.mjs")}`,
    };
    const run = (operation: string, extra: Record<string, string> = {}) =>
      spawnSync("node", [CLI, operation, contract], {
        cwd: dir,
        encoding: "utf8",
        env: { ...env, ...extra },
      });

    assert.equal(run("seal").status, 0);
    // the credentials step: only the publish step's own environment ever holds the token
    const checked = run("credentials", { REPLICATOR_STATE_TOKEN: TOKEN });
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(
      await readFile(githubEnv, "utf8"),
      "",
      "credentials wrote to the job environment",
    );
    assert(!checked.stdout.replace(`::add-mask::${TOKEN}`, "").includes(TOKEN));
    const published = run("publish", { REPLICATOR_STATE_TOKEN: TOKEN });
    assert.equal(published.status, 0, published.stderr + published.stdout);
    assert.equal(
      await readFile(githubEnv, "utf8"),
      "",
      "publish wrote to the job environment",
    );

    const recorded = await Promise.all(
      (await readdir(path.join(dir, "rec")))
        .filter((f) => f.startsWith("call-"))
        .sort()
        .map((f) => readFile(path.join(dir, "rec", f), "utf8")),
    );
    assert.equal(recorded.length, 2, "one install, one upload");
    const [install, upload] = recorded as [string, string];
    assert(!install.includes(TOKEN), "the install held the token");
    assert(upload.includes(`CLOUDFLARE_API_TOKEN=${TOKEN}`));
    assert(!upload.includes("REPLICATOR_STATE_TOKEN"));
    const smoke = await readFile(path.join(dir, "rec", "smoke.env"), "utf8");
    assert(!smoke.includes(TOKEN), "the smoke hook held the token");
    // the hook is told which contract it checks, under the name the build command gets
    assert(
      smoke.split("\n").includes(`STATIC_SITE_CONTRACT=${contract}`),
      "the smoke hook was not given the contract's path",
    );
    // and nothing printed it
    assert(
      !published.stdout.includes(TOKEN) && !published.stderr.includes(TOKEN),
    );

    // without the token in THIS step's environment there is no upload
    const none = run("publish");
    assert.notEqual(none.status, 0);
    assert.match(
      none.stderr,
      /Configure the GitHub Actions secret REPLICATOR_STATE_TOKEN/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
