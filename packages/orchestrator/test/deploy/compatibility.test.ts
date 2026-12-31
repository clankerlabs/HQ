import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, rm, symlink } from "node:fs/promises";
import path from "node:path";
import {
  readEnvironment,
  assertReleaseContext,
} from "../../src/deploy/environment.ts";
import {
  validateContract,
  resolveContract,
  type StaticSiteContract,
} from "../../src/deploy/contract.ts";
import { assertPagesTarget, publishArtifact } from "../../src/deploy/pages.ts";
import {
  artifactIdentity,
  assertArtifactIdentity,
} from "../../src/deploy/artifact.ts";
import { tempDir } from "@clankerlabs/common/testing";

const sha = "a".repeat(40);
// The toolkit tests itself against GENERIC example contracts. A real repository's
// contract lives in that repository (deploy/static-site.json) and is validated by
// its own CI against the toolkit it pins.
const contracts = await Promise.all(
  ["vite-single", "astro-split", "astro-expo"].map(async (name) =>
    JSON.parse(
      await readFile(
        new URL(`../../src/deploy/examples/${name}.json`, import.meta.url),
        "utf8",
      ),
    ),
  ),
);
const baseEnv: Record<string, string> = {
  GITHUB_SHA: sha,
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  STATIC_SITE_ENV: "production",
  STATIC_SITE_BRANCH: "main",
  STATIC_SITE_APP_ORIGIN: "https://app.example.test",
  STATIC_SITE_ORIGIN: "https://api.example.test",
};

for (const config of contracts) {
  test(`${config.product}: explicit adapter, allowlist and unchanged targets`, () => {
    validateContract(config);
    for (const environment of config.environmentProfile.environments) {
      const env: Record<string, string> = {
        ...baseEnv,
        STATIC_SITE_ENV: environment,
      };
      env.STATIC_SITE_BASE_URL =
        environment === "preview"
          ? `https://feature.${config.targets[0].environments.preview.project}.pages.dev`
          : config.environments[environment].baseUrl;
      env.STATIC_SITE_BRANCH = environment === "preview" ? "feature" : "main";
      env.GITHUB_REF =
        config.environments[environment].releaseRef || "refs/heads/feature";
      if (config.environments[environment].dynamicOrigin)
        env.STATIC_SITE_ORIGIN = config.environments[environment].dynamicOrigin;
      assert.equal(
        resolveContract(config, env, { publishing: true }).site.environment,
        environment,
      );
      assert.throws(
        () => resolveContract(config, { ...env, STATIC_SITE_ENV: "dev-host" }),
        /Unsupported/,
      );
      assert.throws(
        () =>
          resolveContract(
            config,
            { ...env, GITHUB_EVENT_NAME: "pull_request" },
            { publishing: true },
          ),
        /Pull requests/,
      );
    }
    const broken = structuredClone(config);
    broken.targets[0].outputDirectory = "../another-repository";
    assert.throws(() => validateContract(broken), /inside/);
  });
}

test("resource names and outputs are compatibility fixtures, not generated names", () => {
  assert.deepEqual(
    contracts.map((c) =>
      c.targets.map((t: StaticSiteContract["targets"][number]) => [
        t.environments.production!.project,
        t.outputDirectory,
      ]),
    ),
    [
      [["example-public", "dist"]],
      [
        ["example-public", "site/dist"],
        ["example-app", "app/dist"],
      ],
      [
        ["example-public", "site/dist"],
        ["example-app", "site/dist"],
      ],
    ],
  );
  assert.deepEqual(
    contracts.map((c) => c.environmentProfile.environments),
    [
      ["production", "preview"],
      ["production", "preview"],
      ["production", "staging"],
    ],
  );
});

test("one origin per run: absolute, from STATIC_SITE_BASE_URL only", () => {
  const env = { ...baseEnv, STATIC_SITE_BASE_URL: "https://compat.example" };
  for (const c of contracts)
    assert.equal(
      readEnvironment(c.environmentProfile, { env }).baseUrl,
      "https://compat.example",
    );
  // no fallback variables, no hostname shorthand, no path prefix
  const fallbacks = {
    ...baseEnv,
    STATIC_SITE_BASE_URL: "",
    APP_URL: "https://app.example.test",
    EXPO_PUBLIC_DOMAIN: "ignored.example",
  };
  for (const c of contracts)
    assert.throws(
      () => readEnvironment(c.environmentProfile, { env: fallbacks }),
      /STATIC_SITE_BASE_URL is required/,
    );
  assert.throws(
    () =>
      readEnvironment(contracts[0].environmentProfile, {
        env: { ...env, STATIC_SITE_BASE_URL: "compat.example" },
      }),
    /absolute HTTP\(S\) origin/,
  );
  assert.throws(
    () =>
      readEnvironment(contracts[0].environmentProfile, {
        env: { ...env, STATIC_SITE_BASE_URL: "https://compat.example/path/" },
      }),
    /without credentials, path/,
  );
  // a required API or app origin is read the same strict way
  assert.throws(
    () =>
      readEnvironment(contracts[2].environmentProfile, {
        env: { ...env, STATIC_SITE_ORIGIN: "" },
      }),
    /STATIC_SITE_ORIGIN is required/,
  );
  assert.throws(
    () =>
      readEnvironment(contracts[1].environmentProfile, {
        env: { ...env, STATIC_SITE_APP_ORIGIN: "app.example.test" },
      }),
    /absolute HTTP\(S\) origin/,
  );
});

test("an environment option the profile does not know is refused, in a contract and in a direct read", () => {
  for (const key of ["baseUrlKeys", "allowHostname", "somethingElse"]) {
    const unknown = structuredClone(contracts[0]);
    unknown.environmentProfile[key] = true;
    assert.throws(
      () => validateContract(unknown),
      new RegExp(`Unknown environmentProfile key: ${key}`),
    );
    assert.throws(
      () => readEnvironment(unknown.environmentProfile, { env: baseEnv }),
      new RegExp(`Unknown environmentProfile key: ${key}`),
    );
  }
  const target = structuredClone(contracts[0]);
  target.targets[0].owner = "someone";
  assert.throws(() => validateContract(target), /unknown key owner/);
});

test("branch safety includes normalized preview aliases and staging release refs", () => {
  const context = {
    environment: "preview",
    branch: "feature",
    sha,
    ref: "refs/heads/feature",
  };
  assertReleaseContext(context, "main");
  for (const branch of ["main", "MAIN", "main/"])
    assert.throws(
      () => assertReleaseContext({ ...context, branch }, "main"),
      /preview/,
    );
  assert.throws(
    () => assertReleaseContext({ ...context, branch: "" }, "main"),
    /explicit/,
  );
  assert.throws(
    () => assertReleaseContext({ ...context, sha: "short" }, "main"),
    /full Git/,
  );
  assert.throws(
    () =>
      assertReleaseContext(
        {
          ...context,
          environment: "production",
          branch: "main",
          releaseRef: "refs/heads/main",
        },
        "main",
      ),
    /release ref/,
  );
  assertReleaseContext(
    {
      ...context,
      environment: "staging",
      branch: "main",
      ref: "refs/heads/develop",
      releaseRef: "refs/heads/develop",
    },
    "main",
  );
});

const target = {
  project: "example-public",
  productionBranch: "main",
  outputDirectory: "site/dist",
  wranglerVersion: "4.107.0",
};
const account = "a".repeat(32),
  token = "fake-test-credential";
const projectResponse = (overrides = {}) =>
  Response.json({
    success: true,
    result: {
      name: target.project,
      id: "project-id",
      production_branch: "main",
      canonical_deployment: { id: "previous-id" },
      ...overrides,
    },
  });

test("Pages assertions are GET-only and fail closed for absence, names and branches", async () => {
  const calls: [string, string | undefined][] = [];
  const fetchImpl: typeof fetch = async (url, options) => {
    calls.push([String(url), options?.method]);
    return projectResponse();
  };
  assert.equal(
    (await assertPagesTarget(target, { account, token, fetchImpl }))
      .previousDeployment,
    "previous-id",
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]![1], undefined);
  for (const overrides of [
    { production_branch: "preview" },
    { name: "renamed" },
  ]) {
    await assert.rejects(
      assertPagesTarget(target, {
        account,
        token,
        fetchImpl: async () => projectResponse(overrides),
      }),
      /match/,
    );
  }
  await assert.rejects(
    assertPagesTarget(target, {
      account,
      token,
      fetchImpl: async () => Response.json({ success: false }, { status: 404 }),
    }),
    /never creates or adopts/,
  );
});

test("publishing uploads exactly once with an explicit branch, checks and smoke hooks", async () => {
  const order: string[] = [];
  const logs: string[] = [];
  const receipt = await publishArtifact(
    target,
    {
      environment: "production",
      branch: "main",
      releaseRef: "refs/heads/main",
      ref: "refs/heads/main",
      sha,
    },
    {
      account,
      token,
      fetchImpl: async () => projectResponse(),
      check: async () => void order.push("checked"),
      run: (command, args) => {
        // the first call only fetches the pinned Wrangler; the upload is the one that deploys
        if (!args.includes("deploy")) return { status: 0, stdout: "" };
        order.push("upload");
        assert.equal(command, "pnpm");
        assert.equal(args[0], "dlx");
        assert.equal(args[args.indexOf("--branch") + 1], "main");
        assert.equal(args[args.indexOf("--commit-hash") + 1], sha);
        assert.equal(args[args.indexOf("deploy") + 1], "site/dist");
        assert(args.includes("wrangler@4.107.0"));
        return {
          status: 0,
          stdout: `${token}\nhttps://immutable.example-public.pages.dev`,
        };
      },
      smoke: async (url) => void order.push(url),
      log: (text) => logs.push(text),
    },
  );
  assert.deepEqual(order, [
    "checked",
    "upload",
    "https://immutable.example-public.pages.dev",
    "https://example-public.pages.dev",
  ]);
  assert(!logs.join("").includes(token));
  assert.equal(receipt.projectId, "project-id");
  assert.equal(receipt.previousDeployment, "previous-id");
});

test("the credential reaches the Wrangler upload and nothing else: not its install, not another variable of ours", async () => {
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const env = {
    PATH: "/bin",
    REPLICATOR_STATE_TOKEN: token,
    CLOUDFLARE_API_TOKEN: token,
    GITHUB_ENV: "/tmp/x",
    KEEP: "1",
  };
  const release = {
    environment: "production",
    branch: "main",
    releaseRef: "refs/heads/main",
    ref: "refs/heads/main",
    sha,
  };
  await publishArtifact(target, release, {
    account,
    token,
    env,
    fetchImpl: async () => projectResponse(),
    check: async () => {},
    smoke: async () => {},
    log: () => {},
    run: (command, args, options) => {
      calls.push({ args, env: options.env! });
      return {
        status: 0,
        stdout: "https://immutable.example-public.pages.dev",
      };
    },
  });
  assert.equal(calls.length, 2);
  const [fetched, upload] = calls as [(typeof calls)[0], (typeof calls)[0]];
  assert(
    fetched.args.includes("wrangler@4.107.0") &&
      fetched.args.includes("--version"),
  );
  // the install holds no credential under any name
  assert.deepEqual(Object.keys(fetched.env).sort(), [
    "GITHUB_ENV",
    "KEEP",
    "PATH",
  ]);
  // the upload holds the two Cloudflare variables Wrangler reads, never the state token's own name
  assert.equal(upload.env.CLOUDFLARE_API_TOKEN, token);
  assert.equal(upload.env.CLOUDFLARE_ACCOUNT_ID, account);
  assert(!("REPLICATOR_STATE_TOKEN" in upload.env));
  assert.equal(upload.env.KEEP, "1");
  // a failed install stops before the credential is handed to anything
  await assert.rejects(
    publishArtifact(target, release, {
      account,
      token,
      env,
      fetchImpl: async () => projectResponse(),
      check: async () => {},
      smoke: async () => {},
      log: () => {},
      run: () => ({ status: 1 }),
    }),
    /could not be installed/,
  );
});

test("validation failures stop before an upload; smoke failures fail the release", async () => {
  let uploaded = false;
  const options = {
    account,
    token,
    fetchImpl: async () => projectResponse(),
    run: () => {
      uploaded = true;
      return {
        status: 0,
        stdout: "https://immutable.example-public.pages.dev",
      };
    },
    smoke: async () => {
      throw Error("smoke failed");
    },
    log: () => {},
  };
  const context = {
    environment: "preview",
    branch: "feature",
    sha,
    ref: "refs/heads/feature",
  };
  await assert.rejects(
    publishArtifact(target, context, {
      ...options,
      check: async () => {
        throw Error("artifact changed");
      },
    }),
    /artifact changed/,
  );
  assert.equal(uploaded, false);
  await assert.rejects(
    publishArtifact(target, context, { ...options, check: async () => {} }),
    /smoke failed/,
  );
  assert.equal(uploaded, true);
});

test("artifact identity rejects edits, extra files, removals and symlinks", async () => {
  const directory = tempDir("orchestrator-test-");
  try {
    await writeFile(path.join(directory, "index.html"), "checked");
    await writeFile(
      path.join(directory, ".release-id"),
      "hidden but intentional",
    );
    const identity = await artifactIdentity(directory);
    await assertArtifactIdentity(directory, identity);
    await writeFile(path.join(directory, "extra.js"), "unexpected");
    await assert.rejects(
      assertArtifactIdentity(directory, identity),
      /changed/,
    );
    await rm(path.join(directory, "extra.js"));
    await writeFile(
      path.join(directory, ".env.production"),
      "not-a-real-secret",
    );
    await assert.rejects(
      artifactIdentity(directory),
      /must not enter a release/,
    );
    await rm(path.join(directory, ".env.production"));
    await writeFile(path.join(directory, "index.html"), "edited");
    await assert.rejects(
      assertArtifactIdentity(directory, identity),
      /changed/,
    );
    await symlink("index.html", path.join(directory, "link"));
    await assert.rejects(artifactIdentity(directory), /symlink/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("orchestrator credentials come from the job environment, are masked, and never from a pull request", async () => {
  const { maskOrchestratorCredentials } = await import(
    "../../src/deploy/credentials.ts"
  );
  const directory = tempDir("orchestrator-test-");
  const envFile = path.join(directory, "github-env");
  const logs: string[] = [];
  const cfg = {
    tokenEnv: "REPLICATOR_STATE_TOKEN",
    accountId: "1234567890abcdef1234567890abcdef",
  };
  try {
    await writeFile(envFile, "");
    maskOrchestratorCredentials(cfg, {
      env: { REPLICATOR_STATE_TOKEN: "cf-token-value", GITHUB_ENV: envFile },
      log: (v) => logs.push(v),
    });
    assert.equal(logs[0], "::add-mask::cf-token-value");
    // nothing is written to the job environment: a later step must not hold the credential
    assert.equal(await readFile(envFile, "utf8"), "");
    assert(!logs.slice(1).join("").includes("cf-token-value"));
    assert.throws(
      () => maskOrchestratorCredentials(cfg, { env: { GITHUB_ENV: envFile } }),
      /Configure the GitHub Actions secret REPLICATOR_STATE_TOKEN/,
    );
    assert.throws(
      () =>
        maskOrchestratorCredentials(cfg, {
          env: { REPLICATOR_STATE_TOKEN: "a\nb", GITHUB_ENV: envFile },
        }),
      /one line/,
    );
    assert.throws(
      () =>
        maskOrchestratorCredentials(
          { ...cfg, accountId: "nope" },
          { env: { REPLICATOR_STATE_TOKEN: "x", GITHUB_ENV: envFile } },
        ),
      /accountId/,
    );
    assert.throws(
      () =>
        maskOrchestratorCredentials(
          { ...cfg, tokenEnv: "lower" },
          { env: { GITHUB_ENV: envFile } },
        ),
      /tokenEnv/,
    );
    assert.throws(
      () =>
        maskOrchestratorCredentials(cfg, {
          env: {
            ...baseEnv,
            GITHUB_EVENT_NAME: "pull_request",
            REPLICATOR_STATE_TOKEN: "x",
            GITHUB_ENV: envFile,
          },
        }),
      /Pull requests/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a contract declares the orchestrator credential source", async () => {
  const { validateContract } = await import("../../src/deploy/contract.ts");
  const base = structuredClone(contracts[2]);
  const orchestrator = {
    tokenEnv: "REPLICATOR_STATE_TOKEN",
    accountId: "1234567890abcdef1234567890abcdef",
  };
  // the orchestrator source validates
  const only = structuredClone(base);
  only.environments.production = {
    ...base.environments.production,
    orchestrator,
  };
  validateContract(only);
  // a contract without one is refused
  const none = structuredClone(base);
  none.environments.production = {
    ...base.environments.production,
    orchestrator: undefined,
  };
  assert.throws(() => validateContract(none), /orchestrator credential source/);
  // a malformed orchestrator block is refused
  const bad = structuredClone(base);
  bad.environments.production = {
    ...base.environments.production,
    orchestrator: { tokenEnv: "x", accountId: "y" },
  };
  assert.throws(() => validateContract(bad), /orchestrator tokenEnv/);
});

test("the version a contract must name is the package's own, and every example names it", async () => {
  const pkg = JSON.parse(
    await readFile(
      new URL("../../src/deploy/package.json", import.meta.url),
      "utf8",
    ),
  );
  const { TOOLKIT_VERSION } = await import("../../src/deploy/contract.ts");
  assert.equal(TOOLKIT_VERSION, pkg.version);
  for (const c of contracts) assert.equal(c.toolkitVersion, pkg.version);
  assert.throws(
    () => validateContract({ ...contracts[0], toolkitVersion: "0.0.1" }),
    /Unsupported contract version: this toolkit is/,
  );
});
