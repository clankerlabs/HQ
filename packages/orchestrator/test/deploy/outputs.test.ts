import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import {
  validateContract,
  resolveContract,
  parseOutputs,
  defaultBaseUrl,
} from "../../src/deploy/contract.ts";
import { tempDir } from "@clankerlabs/common/testing";

const sha = "b".repeat(40);
const CLI = new URL("../../src/deploy/cli.ts", import.meta.url).pathname;
const config = JSON.parse(
  await readFile(
    new URL("../../src/deploy/examples/vite-outputs.json", import.meta.url),
    "utf8",
  ),
);
const outputs = { publicProject: "renamed-public", unrelated: 1 };
const production = {
  GITHUB_SHA: sha,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "push",
  STATIC_SITE_ENV: "production",
  STATIC_SITE_BRANCH: "main",
  STATIC_SITE_BASE_URL: "https://example.test",
};
const preview = {
  GITHUB_SHA: sha,
  GITHUB_REF: "refs/heads/pr-7",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  STATIC_SITE_ENV: "preview",
  STATIC_SITE_BRANCH: "pr-7",
  STATIC_SITE_BASE_URL: "https://pr-7.renamed-public.pages.dev",
};

test("a project may be named by the stage output that carries it: shape only, offline", () => {
  validateContract(config);
  for (const bad of [
    { fromOutput: "" },
    { fromOutput: "1x" },
    { fromOutput: "a b" },
    { fromOutput: "x", extra: 1 },
    {},
    [],
    { project: "x" },
  ]) {
    const broken = structuredClone(config);
    broken.targets[0].environments.production.project = bad;
    assert.throws(
      () => validateContract(broken),
      /Invalid production project|Missing production/,
      JSON.stringify(bad),
    );
  }
  const plain = structuredClone(config);
  plain.targets[0].environments.production.project = "Not_A_Name";
  assert.throws(
    () => validateContract(plain),
    /Missing production target configuration/,
  );
});

test("validation and sealing resolve nothing; a preview's alias is checked only once the project is known", () => {
  const offline = resolveContract(config, production);
  assert.equal(offline.targets[0]!.project, undefined);
  assert.equal(resolveContract(config, preview).targets[0]!.project, undefined);
  assert.equal(
    resolveContract(config, preview, { outputs }).targets[0]!.project,
    "renamed-public",
  );
  assert.throws(
    () =>
      resolveContract(
        config,
        { ...preview, STATIC_SITE_BASE_URL: "https://pr-7.other.pages.dev" },
        { outputs },
      ),
    /alias/,
  );
});

test("publishing resolves the output, then the existing target assertion runs on the resolved name", () => {
  const { targets } = resolveContract(config, production, {
    publishing: true,
    outputs,
  });
  assert.equal(targets[0]!.project, "renamed-public");
  assert.equal(targets[0]!.productionBranch, "main");
  // renaming the project is an output change, not a contract edit
  assert.equal(
    resolveContract(config, production, {
      publishing: true,
      outputs: { publicProject: "next-name" },
    }).targets[0]!.project,
    "next-name",
  );
  assert.throws(
    () => resolveContract(config, production, { publishing: true }),
    /--outputs/,
  );
});

test("a missing or malformed output is refused naming the key, never printing a value", () => {
  assert.throws(
    () =>
      resolveContract(config, production, {
        publishing: true,
        outputs: { other: "x" },
      }),
    /`publicProject` is missing \(outputs hold: other\)/,
  );
  const err = (() => {
    try {
      resolveContract(config, production, {
        publishing: true,
        outputs: { publicProject: "Not A Name !" },
      });
    } catch (e) {
      return (e as Error).message;
    }
    return "accepted";
  })();
  assert.match(err, /`publicProject` is not a valid Pages project name/);
  assert(!err.includes("Not A Name"));
  assert.throws(
    () =>
      resolveContract(config, production, {
        publishing: true,
        outputs: { publicProject: 5 },
      }),
    /not a valid/,
  );
  assert.throws(() => parseOutputs("nope"), /not JSON/);
  assert.throws(() => parseOutputs("[]"), /JSON object/);
  assert.deepEqual(parseOutputs('{"a":"b"}'), { a: "b" });
});

test("the canonical URL a workflow could not know before the stage existed", () => {
  assert.equal(
    defaultBaseUrl(config, { environment: "production" }),
    "https://example.test",
  );
  assert.equal(
    defaultBaseUrl(config, { environment: "preview", branch: "PR-7", outputs }),
    "https://pr-7.renamed-public.pages.dev",
  );
  assert.throws(
    () => defaultBaseUrl(config, { environment: "preview", branch: "pr-7" }),
    /--outputs/,
  );
  assert.throws(
    () => defaultBaseUrl(config, { environment: "preview", outputs }),
    /explicit Pages branch/,
  );
  assert.throws(
    () => defaultBaseUrl(config, { environment: "staging" }),
    /Unsupported/,
  );
});

test("the CLI: --outputs is read, publish without it stops before any network call, defaults prints the URL", async () => {
  const dir = tempDir("static-outputs-");
  try {
    const contract = path.join(dir, "contract.json");
    const file = path.join(dir, "outputs.json");
    await writeFile(contract, JSON.stringify(config));
    await writeFile(file, JSON.stringify(outputs));
    const run = (args: string[], env: Record<string, string>) =>
      spawnSync("node", [CLI, ...args], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...env },
      });
    const ok = run(["validate", contract], production);
    assert.equal(ok.status, 0, ok.stderr);
    const noOutputs = run(["publish", contract], production);
    assert.notEqual(noOutputs.status, 0);
    assert.match(noOutputs.stderr, /--outputs/);
    const flagFirst = run(["defaults", contract, "--outputs", file], {
      STATIC_SITE_ENV: "preview",
      STATIC_SITE_BRANCH: "pr-9",
      GITHUB_SHA: sha,
    });
    assert.equal(flagFirst.status, 0, flagFirst.stderr);
    assert.equal(
      flagFirst.stdout.trim(),
      "STATIC_SITE_BASE_URL=https://pr-9.renamed-public.pages.dev",
    );
    const prod = run(["defaults", contract], {
      STATIC_SITE_ENV: "production",
      GITHUB_SHA: sha,
    });
    assert.equal(
      prod.stdout.trim(),
      "STATIC_SITE_BASE_URL=https://example.test",
    );
    const missing = run(["validate", contract, "--outputs"], production);
    assert.match(missing.stderr, /--outputs needs a file/);
    const bad = path.join(dir, "bad.json");
    await writeFile(bad, "[]");
    assert.match(
      run(["validate", contract, "--outputs", bad], production).stderr,
      /JSON object/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
