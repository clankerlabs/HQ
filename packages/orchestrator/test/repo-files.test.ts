import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { initRepo, toolkitVersion } from "../src/init/init.ts";
import { repoDoctor } from "../src/doctor/repo-doctor.ts";
import { CONFIG_FILE, configPath } from "../src/fleet/repo-files.ts";
import { repoRootOf } from "../src/infra/repo.ts";
import { buildStaticContract } from "../src/infra/static-contract.ts";
import { loadDefinition } from "../src/infra/repo.ts";

/**
 * Where a repository keeps what the orchestrator reads: ONE file at its root, with
 * no folder and no second place; the toolkit's contract is built from it, not kept.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads nested contract fields freely
type Contract = Record<string, any>;

const ACCOUNT = "1234567890abcdef1234567890abcdef";

function scaffold(profile?: string): string {
  const dir = tempDir("layout-");
  const r = initRepo({
    dir,
    name: "shop",
    zone: "acme.dev",
    account: ACCOUNT,
    ref: "a".repeat(40),
    ...(profile ? { profile } : {}),
  });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return dir;
}

describe("the repository's one file", () => {
  it("is orchestrator.config.ts at the root, and its folder is the repository's root", () => {
    assert.equal(CONFIG_FILE, "orchestrator.config.ts");
    assert.equal(configPath("/r"), "/r/orchestrator.config.ts");
    assert.equal(repoRootOf("/r/orchestrator.config.ts"), "/r");
  });

  it("`orchestrator init` writes nothing else of the orchestrator's: no folder, no contract, no schema", () => {
    for (const profile of ["static-site", "worker", "site-and-worker"]) {
      const dir = scaffold(profile);
      assert.equal(
        fs.existsSync(path.join(dir, "orchestrator.config.ts")),
        true,
      );
      for (const gone of [
        ".orchestrator",
        "infra",
        "deploy",
        "static-site.json",
        "secrets.schema.json",
      ])
        assert.equal(fs.existsSync(path.join(dir, gone)), false);
    }
  });

  it("doctor on a folder with an old-layout file finds no config: there is no fallback", async () => {
    const dir = tempDir("layout-");
    fs.mkdirSync(path.join(dir, "infra"));
    fs.writeFileSync(path.join(dir, "infra", "orchestrator.config.ts"), "");
    const r = await repoDoctor({ dir, env: {} });
    assert.equal(r.ok, false);
    assert.ok(r.findings[0]!.message.includes("orchestrator.config.ts"));
    assert.ok(r.findings[0]!.message.includes("hq init"));
  });
});

describe("the static-site contract is built from the config", () => {
  it("a static profile yields the toolkit's contract with what the engine knows filled in", async () => {
    const dir = scaffold("static-site");
    const def = await loadDefinition(configPath(dir));
    const c = buildStaticContract(def, toolkitVersion()) as Contract;
    assert.equal(c.product, "shop");
    assert.equal(c.toolkitVersion, toolkitVersion());
    assert.equal(c.schemaVersion, 1);
    assert.match(c.wranglerVersion, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(c.environmentProfile, {
      environments: ["production", "staging"],
    });
    // the account and the credential variable come from `state`, never written twice
    assert.deepEqual(c.environments.production.orchestrator, {
      tokenEnv: "REPLICATOR_STATE_TOKEN",
      accountId: ACCOUNT,
    });
    // the release ref follows the first target's production branch
    assert.equal(c.environments.production.releaseRef, "refs/heads/main");
    assert.equal(c.targets[0].environments.staging.project, "shop-staging");
  });

  it("an app without a static block has no contract, and one without a state account is refused", async () => {
    const dir = scaffold("worker");
    const def = await loadDefinition(configPath(dir));
    assert.equal(buildStaticContract(def, "1.0.0"), undefined);
    assert.throws(
      () =>
        buildStaticContract(
          {
            ...def,
            state: {},
            static: {
              adapter: "vite",
              environments: { production: { baseUrl: "https://a.example" } },
              targets: [],
            },
          },
          "1.0.0",
        ),
      { message: /state\.accountId/ },
    );
  });
});
