import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initRepo, toolkitVersion } from "../src/init.js";
import { repoDoctor } from "../src/repo-doctor.js";
import { CONFIG_FILE, configPath } from "../src/repo-files.js";
import { repoRootOf } from "../src/infra/repo.js";
import { buildStaticContract } from "../src/infra/static-contract.js";
import { loadDefinition } from "../src/infra/repo.js";

/**
 * Where a repository keeps what the orchestrator reads: ONE file at its root, with
 * no folder and no second place; the toolkit's contract is built from it, not kept.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a test reads nested contract fields freely
type Contract = Record<string, any>;

const ACCOUNT = "1234567890abcdef1234567890abcdef";

function scaffold(profile?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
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
    expect(CONFIG_FILE).toBe("orchestrator.config.ts");
    expect(configPath("/r")).toBe("/r/orchestrator.config.ts");
    expect(repoRootOf("/r/orchestrator.config.ts")).toBe("/r");
  });

  it("`orchestrator init` writes nothing else of the orchestrator's: no folder, no contract, no schema", () => {
    for (const profile of ["static-site", "worker", "site-and-worker"]) {
      const dir = scaffold(profile);
      expect(fs.existsSync(path.join(dir, "orchestrator.config.ts"))).toBe(
        true,
      );
      for (const gone of [
        ".orchestrator",
        "infra",
        "deploy",
        "static-site.json",
        "secrets.schema.json",
      ])
        expect(fs.existsSync(path.join(dir, gone))).toBe(false);
    }
  });

  it("doctor on a folder with an old-layout file finds no config: there is no fallback", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "layout-"));
    fs.mkdirSync(path.join(dir, "infra"));
    fs.writeFileSync(path.join(dir, "infra", "orchestrator.config.ts"), "");
    const r = await repoDoctor({ dir, env: {} });
    expect(r.ok).toBe(false);
    expect(r.findings[0]!.message).toContain("orchestrator.config.ts");
    expect(r.findings[0]!.message).toContain("orchestrator init");
  });
});

describe("the static-site contract is built from the config", () => {
  it("a static profile yields the toolkit's contract with what the engine knows filled in", async () => {
    const dir = scaffold("static-site");
    const def = await loadDefinition(configPath(dir));
    const c = buildStaticContract(def, toolkitVersion()) as Contract;
    expect(c.product).toBe("shop");
    expect(c.toolkitVersion).toBe(toolkitVersion());
    expect(c.schemaVersion).toBe(1);
    expect(c.wranglerVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(c.environmentProfile).toEqual({
      environments: ["production", "staging"],
    });
    // the account and the credential variable come from `state`, never written twice
    expect(c.environments.production.orchestrator).toEqual({
      tokenEnv: "REPLICATOR_STATE_TOKEN",
      accountId: ACCOUNT,
    });
    // the release ref follows the first target's production branch
    expect(c.environments.production.releaseRef).toBe("refs/heads/main");
    expect(c.targets[0].environments.staging.project).toBe("shop-staging");
  });

  it("an app without a static block has no contract, and one without a state account is refused", async () => {
    const dir = scaffold("worker");
    const def = await loadDefinition(configPath(dir));
    expect(buildStaticContract(def, "1.0.0")).toBeUndefined();
    expect(() =>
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
    ).toThrow(/state\.accountId/);
  });
});
