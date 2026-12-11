import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  bundleConfig,
  diffWithPolicy,
  frameworkEntry,
  loadDefinition,
  openRepoInfra,
  programEnv,
  repoRootOf,
} from "../../src/infra/repo.js";
import type { SstRunner } from "../../src/infra/driver.js";
import { encodeSecretName } from "../../src/infra/names.js";
import { sharedMasker } from "../../src/providers/secrets/mask.js";

const CONFIG = path.join(__dirname, "fixtures", "orchestrator.config.ts");
const ACCOUNT = "1234567890abcdef1234567890abcdef";

describe("a repository's orchestrator.config.ts", () => {
  it("is bundled with the framework import aliased to the engine's own copy", async () => {
    const out = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "bundle-")),
      "c.mjs",
    );
    await bundleConfig(CONFIG, out);
    const text = fs.readFileSync(out, "utf8");
    expect(text).not.toContain("@clankerlabs/orchestrator");
    expect(text).toContain("fixture-app");
    // provider packages are left for the binary to resolve
    expect(fs.existsSync(frameworkEntry())).toBe(true);
  });

  it("loads its definition (name, stages) without running any stage", async () => {
    const def = await loadDefinition(CONFIG);
    expect(def.name).toBe("fixture-app");
    expect(Object.keys(def.stages)).toEqual(["staging", "production"]);
  });

  it("refuses a file that does not export a definition", async () => {
    const f = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), "bad-")),
      "x.config.ts",
    );
    fs.writeFileSync(f, "export default 1;\n");
    await expect(loadDefinition(f)).rejects.toThrow(
      /must `export default orchestrator.app/,
    );
  });
});

describe("openRepoInfra + diffWithPolicy", () => {
  const calls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const run: SstRunner = async (args, o) => {
    calls.push({ args, env: o.env });
    if (args[0] === "secret" && args[1] === "list")
      return {
        code: 0,
        stderr: "",
        stdout: `# fixture-app/staging\n${encodeSecretName("accountId")}=${ACCOUNT}\n`,
      };
    if (args[0] === "diff")
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify([
          {
            op: "delete",
            type: "cloudflare:index/r2Bucket:R2Bucket",
            urn: "urn:pulumi:s::a::cloudflare:index/r2Bucket:R2Bucket::b",
          },
        ]),
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value",
    ORCHESTRATOR_WORKDIR: os.tmpdir(),
  };

  it("needs the state token, and a known state account", async () => {
    await expect(
      openRepoInfra({ config: CONFIG, stage: "staging", env: {} }),
    ).rejects.toThrow(/REPLICATOR_STATE_TOKEN/);
  });

  it("keys the state by the app and the stage, protects production, and keeps secrets out of argv", async () => {
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      run,
    });
    const production = await openRepoInfra({
      config: CONFIG,
      stage: "production",
      env,
      run,
    });
    expect(staging.protect).toBe(false);
    expect(production.protect).toBe(true);
    const pe = await programEnv(staging);
    // a relative path in the config is read from the repository's root: the folder that holds the config
    expect(pe.ORCHESTRATOR_REPO_ROOT).toBe(staging.repoRoot);
    expect(repoRootOf("/r/orchestrator.config.ts")).toBe("/r");
    // the framework's own folder, where a component finds a module it ships (the mail service)
    expect(
      fs.existsSync(
        path.join(pe.ORCHESTRATOR_FRAMEWORK_ROOT!, "src", "index.ts"),
      ),
    ).toBe(true);
    expect(JSON.parse(pe.ORCHESTRATOR_PROGRAM_SECRETS!)).toEqual({
      accountId: ACCOUNT,
    });
    expect(calls.every((c) => !c.args.join(" ").includes(ACCOUNT))).toBe(true);
  });

  it("registers every stored secret and the state token with the output masker, as the host path does", async () => {
    const value = "stored-secret-value-0123456789";
    const token = "state-token-for-the-masker-test";
    const maskRun: SstRunner = async (args) => ({
      code: 0,
      stderr: "",
      stdout:
        args[0] === "secret" && args[1] === "list"
          ? `# fixture-app/staging\n${encodeSecretName("apiKey")}=${value}\n`
          : "",
    });
    const lines: string[] = [];
    const write = jest
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      });
    const prev = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = "true";
    try {
      const staging = await openRepoInfra({
        config: CONFIG,
        stage: "staging",
        env: { ...env, REPLICATOR_STATE_TOKEN: token },
        run: maskRun,
      });
      // The token is held from the moment the state is opened ...
      expect(sharedMasker.mask(`bearer ${token}`)).toBe("bearer ***");
      // ... a stored value from the moment it is read (a program that prints it is starred out).
      expect(sharedMasker.mask(`value ${value}`)).toContain(value);
      await staging.secretsEnv();
      expect(sharedMasker.mask(`value ${value}`)).toBe("value ***");
      expect(lines).toContain(`::add-mask::${value}\n`);
      expect(lines).toContain(`::add-mask::${token}\n`);
    } finally {
      write.mockRestore();
      if (prev === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prev;
    }
  });

  it("hands the program the app-wide fallback, and a stage's own value wins", async () => {
    const fallbackRun: SstRunner = async (args) => ({
      code: 0,
      stderr: "",
      stdout:
        args[0] === "secret" && args[1] === "list"
          ? `# fallback\n${encodeSecretName("sharedKey")}=from-fallback\n${encodeSecretName("accountId")}=fallback-account\n\n# fixture-app/staging\n${encodeSecretName("accountId")}=${ACCOUNT}\n`
          : "",
    });
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      run: fallbackRun,
    });
    expect(await staging.secretsEnv()).toEqual({
      sharedKey: "from-fallback",
      accountId: ACCOUNT,
    });
  });

  it("refuses a config whose state account is not the account the runner's token belongs to", async () => {
    const other = "11111111111111111111111111111111";
    await expect(
      openRepoInfra({
        config: CONFIG,
        stage: "staging",
        env: { ...env, ORCHESTRATOR_STATE_ACCOUNT: other },
        run,
      }),
    ).rejects.toThrow(
      new RegExp(`${ACCOUNT}.*${other}|${other}.*${ACCOUNT}`, "s"),
    );
    await expect(
      openRepoInfra({
        config: CONFIG,
        stage: "staging",
        env: { ...env, ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT },
        run,
      }),
    ).resolves.toBeDefined();
  });

  it("lists stored credentials without the names a config marks plain", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plain-"));
    const cfg = path.join(dir, "orchestrator.config.ts");
    fs.writeFileSync(
      cfg,
      fs
        .readFileSync(CONFIG, "utf8")
        .replace(
          'name: "fixture-app",',
          'name: "fixture-app",\n  plain: ["accountId"],',
        ),
    );
    const plainInfra = await openRepoInfra({
      config: cfg,
      stage: "staging",
      env,
      run,
    });
    expect(await plainInfra.credentialValues()).toEqual([]);
    const strict = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      run,
    });
    expect(await strict.credentialValues()).toEqual([ACCOUNT]);
  });

  it("applies the policy to the diff it ran", async () => {
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      run,
    });
    const { events, violations } = await diffWithPolicy(staging, {});
    expect(events).toHaveLength(1);
    expect(violations[0]).toMatchObject({ rule: "data-loss", name: "b" });
    const prod = await openRepoInfra({
      config: CONFIG,
      stage: "production",
      env,
      run,
    });
    expect((await diffWithPolicy(prod, {})).violations[0]).toMatchObject({
      rule: "protected-stage",
    });
  });

  it("applies the organisation's policy: stage count and protected kinds in the diff, regions and labels handed to the run", async () => {
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      run,
    });
    calls.length = 0;
    const { violations } = await diffWithPolicy(staging, {
      policy: {
        allowDestroy: ["b"],
        data: {
          maxStages: 1,
          protectedKinds: ["bucket"],
          allowedRegions: ["hel1"],
          requiredLabels: { team: "" },
        },
      },
    });
    // The two stages the fixture declares exceed maxStages; the bucket's kind is protected
    // even though the caller allowed it to be destroyed.
    expect(violations.map((v) => v.rule)).toEqual([
      "stage-count",
      "protected-kind",
    ]);
    const diff = calls.find((c) => c.args[0] === "diff");
    expect(JSON.parse(diff?.env.ORCHESTRATOR_POLICY as string)).toEqual({
      allowedRegions: ["hel1"],
      requiredLabels: { team: "" },
    });
    // Without a policy block the run is handed none.
    calls.length = 0;
    await diffWithPolicy(staging, {});
    expect(
      calls.find((c) => c.args[0] === "diff")?.env.ORCHESTRATOR_POLICY,
    ).toBeUndefined();
  });

  it("keeps the bundle in the work folder, with a node_modules link to the binary's own pinned install", async () => {
    await openRepoInfra({ config: CONFIG, stage: "staging", env, run });
    const dir = path.join(
      os.tmpdir(),
      "orchestrator",
      "fixture-app",
      "staging",
    );
    const input = JSON.parse(
      fs.readFileSync(path.join(dir, "clanker-input.json"), "utf8"),
    ) as { configModule: string };
    expect(input.configModule).toBe(path.join(dir, "repo-config.mjs"));
    expect(fs.existsSync(input.configModule)).toBe(true);
    // One copy of the SDK: the binary's, never the engine's newer one.
    expect(fs.readlinkSync(path.join(dir, "node_modules"))).toBe(
      path.join(".sst", "platform", "node_modules"),
    );
  });

  it("a protected stage is kept on removal, an unprotected one is not", async () => {
    const dirOf = async (stage: string) => {
      await openRepoInfra({ config: CONFIG, stage, env, run });
      const f = path.join(
        os.tmpdir(),
        "orchestrator",
        "fixture-app",
        stage,
        "sst.config.ts",
      );
      return fs.readFileSync(f, "utf8");
    };
    expect(await dirOf("production")).toContain('removal: "retain-all"');
    expect(await dirOf("staging")).toContain('removal: "remove"');
  });

  describe("preview stages", () => {
    const PREVIEW = path.join(__dirname, "fixtures", "preview.config.ts");

    it("open as an unprotected stage that is removed with its state, and an unlisted name is still refused", async () => {
      const preview = await openRepoInfra({
        config: PREVIEW,
        stage: "pr-12",
        env,
        run,
      });
      // not protected: `infra remove` needs no protected-stage confirmation
      expect(preview.protect).toBe(false);
      const f = path.join(
        os.tmpdir(),
        "orchestrator",
        "fixture-app",
        "pr-12",
        "sst.config.ts",
      );
      expect(fs.readFileSync(f, "utf8")).toContain('removal: "remove"');
      const production = await openRepoInfra({
        config: PREVIEW,
        stage: "production",
        env,
        run,
      });
      expect(production.protect).toBe(true);
      await expect(
        openRepoInfra({ config: PREVIEW, stage: "feature-x", env, run }),
      ).rejects.toThrow(/no stage `feature-x`/);
      // and a config with no preview declaration does not accept a pr stage
      await expect(
        openRepoInfra({ config: CONFIG, stage: "pr-12", env, run }),
      ).rejects.toThrow(/no stage `pr-12`/);
    });

    it("removal runs the one remove verb, with nothing protected to confirm", async () => {
      const seen: (readonly string[])[] = [];
      const record: SstRunner = async (args) => {
        seen.push(args);
        return { code: 0, stdout: "", stderr: "" };
      };
      const preview = await openRepoInfra({
        config: PREVIEW,
        stage: "pr-12",
        env,
        run: record,
      });
      await preview.driver.remove(await programEnv(preview));
      expect(seen.some((a) => a[0] === "remove")).toBe(true);
    });
  });
});
