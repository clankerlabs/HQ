import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import {
  diffWithPolicy,
  loadDefinition,
  openRepoInfra,
  programEnv,
  repoRootOf,
} from "../../src/infra/repo.ts";
import { frameworkEntry } from "../../src/infra/workdir.ts";
import {
  fakeInfra,
  fakeSecretStore,
  memorySecrets,
  previewed,
} from "../helpers/fake-infra.ts";
import { encodeSecretName } from "../../src/infra/names.ts";
import { sharedMasker } from "../../src/providers/secrets/mask.ts";

const CONFIG = path.join(
  import.meta.dirname,
  "fixtures",
  "orchestrator.config.ts",
);
const ACCOUNT = "1234567890abcdef1234567890abcdef";

describe("a repository's orchestrator.config.ts", () => {
  it("loads its definition (name, stages) without running any stage", async () => {
    const def = await loadDefinition(CONFIG);
    assert.equal(def.name, "fixture-app");
    assert.deepEqual(Object.keys(def.stages), ["staging", "production"]);
  });

  it("refuses a file that does not export a definition", async () => {
    const f = path.join(tempDir("bad-"), "x.config.ts");
    fs.writeFileSync(f, "export default 1;\n");
    await assert.rejects(loadDefinition(f), {
      message: /must `export default orchestrator.app/,
    });
  });
});

describe("openRepoInfra + diffWithPolicy", () => {
  const { io, calls } = fakeSecretStore(
    { accountId: ACCOUNT },
    {
      answer: (c) =>
        c.args[0] === "preview"
          ? previewed([
              {
                op: "delete",
                type: "cloudflare:index/r2Bucket:R2Bucket",
                urn: "urn:pulumi:s::a::cloudflare:index/r2Bucket:R2Bucket::b",
              },
            ])
          : undefined,
    },
  );
  const workdir = tempDir("wd-");
  const renderedProgram = (stage: string) =>
    fs.readFileSync(
      path.join(workdir, "orchestrator", "fixture-app", stage, "index.cjs"),
      "utf8",
    );
  const env = {
    REPLICATOR_STATE_TOKEN: "state-token-value",
    ORCHESTRATOR_WORKDIR: workdir,
  };

  it("needs the state token, and a known state account", async () => {
    await assert.rejects(
      openRepoInfra({ config: CONFIG, stage: "staging", env: {} }),
      { message: /REPLICATOR_STATE_TOKEN/ },
    );
  });

  it("keys the state by the app and the stage, protects production, and keeps secrets out of argv", async () => {
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io,
    });
    const production = await openRepoInfra({
      config: CONFIG,
      stage: "production",
      env,
      io,
    });
    assert.equal(staging.protect, false);
    assert.equal(production.protect, true);
    const pe = await programEnv(staging);
    // a relative path in the config is read from the repository's root: the folder that holds the config
    assert.equal(pe.ORCHESTRATOR_REPO_ROOT, staging.repoRoot);
    assert.equal(repoRootOf("/r/orchestrator.config.ts"), "/r");
    // the framework's own folder, where a component finds a module it ships (the mail service)
    assert.equal(
      fs.existsSync(
        path.join(pe.ORCHESTRATOR_FRAMEWORK_ROOT!, "src", "index.ts"),
      ),
      true,
    );
    assert.deepEqual(JSON.parse(pe.ORCHESTRATOR_PROGRAM_SECRETS!), {
      accountId: ACCOUNT,
    });
    assert.equal(
      calls.every((c) => !c.args.join(" ").includes(ACCOUNT)),
      true,
    );
  });

  it("registers every stored secret and the state token with the output masker, as the host path does", async () => {
    const value = "stored-secret-value-0123456789";
    const token = "state-token-for-the-masker-test";
    const lines: string[] = [];
    const write = mock.method(
      process.stderr,
      "write",
      (chunk: string | Uint8Array) => {
        lines.push(String(chunk));
        return true;
      },
    );
    const prev = process.env.GITHUB_ACTIONS;
    process.env.GITHUB_ACTIONS = "true";
    try {
      const staging = await openRepoInfra({
        config: CONFIG,
        stage: "staging",
        env: { ...env, REPLICATOR_STATE_TOKEN: token },
        io: fakeSecretStore({ apiKey: value }).io,
      });
      // The token is held from the moment the state is opened ...
      assert.equal(sharedMasker.mask(`bearer ${token}`), "bearer ***");
      // ... a stored value from the moment it is read (a program that prints it is starred out).
      assert.ok(sharedMasker.mask(`value ${value}`).includes(value));
      await staging.secretsEnv();
      assert.equal(sharedMasker.mask(`value ${value}`), "value ***");
      assert.ok(lines.includes(`::add-mask::${value}\n`));
      assert.ok(lines.includes(`::add-mask::${token}\n`));
    } finally {
      write.mock.restore();
      if (prev === undefined) delete process.env.GITHUB_ACTIONS;
      else process.env.GITHUB_ACTIONS = prev;
    }
  });

  it("hands the program the app-wide fallback, and a stage's own value wins", async () => {
    const { io: shared } = fakeInfra({
      secrets: memorySecrets({
        _fallback: {
          [encodeSecretName("sharedKey")]: "from-fallback",
          [encodeSecretName("accountId")]: "fallback-account",
        },
        staging: { [encodeSecretName("accountId")]: ACCOUNT },
      }),
    });
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io: shared,
    });
    assert.deepEqual(await staging.secretsEnv(), {
      sharedKey: "from-fallback",
      accountId: ACCOUNT,
    });
  });

  it("refuses a config whose state account is not the account the runner's token belongs to", async () => {
    const other = "11111111111111111111111111111111";
    await assert.rejects(
      openRepoInfra({
        config: CONFIG,
        stage: "staging",
        env: { ...env, ORCHESTRATOR_STATE_ACCOUNT: other },
        io,
      }),
      { message: new RegExp(`${ACCOUNT}.*${other}|${other}.*${ACCOUNT}`, "s") },
    );
    assert.notEqual(
      await openRepoInfra({
        config: CONFIG,
        stage: "staging",
        env: { ...env, ORCHESTRATOR_STATE_ACCOUNT: ACCOUNT },
        io,
      }),
      undefined,
    );
  });

  it("lists stored credentials without the names a config marks plain", async () => {
    const dir = tempDir("plain-");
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
      io,
    });
    assert.deepEqual(await plainInfra.credentialValues(), []);
    const strict = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io,
    });
    assert.deepEqual(await strict.credentialValues(), [ACCOUNT]);
  });

  it("applies the policy to the diff it ran", async () => {
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io,
    });
    const { events, violations } = await diffWithPolicy(staging, {});
    assert.equal(events.length, 1);
    assertParts(violations[0], {
      rule: "data-loss",
      name: "b",
    });
    const prod = await openRepoInfra({
      config: CONFIG,
      stage: "production",
      env,
      io,
    });
    assertParts((await diffWithPolicy(prod, {})).violations[0], {
      rule: "protected-stage",
    });
  });

  it("applies the organisation's policy: stage count and protected kinds in the diff, regions and labels handed to the run", async () => {
    const staging = await openRepoInfra({
      config: CONFIG,
      stage: "staging",
      env,
      io,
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
    assert.deepEqual(
      violations.map((v) => v.rule),
      ["stage-count", "protected-kind"],
    );
    const diff = calls.find((c) => c.args[0] === "preview");
    assert.deepEqual(JSON.parse(diff?.env.ORCHESTRATOR_POLICY as string), {
      allowedRegions: ["hel1"],
      requiredLabels: { team: "" },
    });
    // Without a policy block the run is handed none.
    calls.length = 0;
    await diffWithPolicy(staging, {});
    assert.equal(
      calls.find((c) => c.args[0] === "preview")?.env.ORCHESTRATOR_POLICY,
      undefined,
    );
  });

  it("bundles the config beside the program, with the framework's own copy in it", async () => {
    await openRepoInfra({ config: CONFIG, stage: "staging", env, io });
    const dir = path.join(workdir, "orchestrator", "fixture-app", "staging");
    const input = JSON.parse(
      fs.readFileSync(path.join(dir, "input.json"), "utf8"),
    ) as { configModule: string };
    assert.equal(input.configModule, path.join(dir, "repo-config.cjs"));
    const text = fs.readFileSync(input.configModule, "utf8");
    assert.ok(!text.includes("@clankerlabs/orchestrator"), text);
    assert.ok(text.includes("fixture-app"), text);
    assert.equal(fs.existsSync(frameworkEntry()), true);
  });

  it("a protected stage is kept on removal, an unprotected one is not", async () => {
    for (const stage of ["production", "staging"])
      await openRepoInfra({ config: CONFIG, stage, env, io });
    assert.ok(renderedProgram("production").includes("retainOnDelete"));
    assert.ok(!renderedProgram("staging").includes("retainOnDelete"));
  });

  describe("preview stages", () => {
    const PREVIEW = path.join(
      import.meta.dirname,
      "fixtures",
      "preview.config.ts",
    );

    it("open as an unprotected stage that is removed with its state, and an unlisted name is still refused", async () => {
      const preview = await openRepoInfra({
        config: PREVIEW,
        stage: "pr-12",
        env,
        io,
      });
      // not protected: `infra remove` needs no protected-stage confirmation
      assert.equal(preview.protect, false);
      assert.ok(!renderedProgram("pr-12").includes("retainOnDelete"));
      const production = await openRepoInfra({
        config: PREVIEW,
        stage: "production",
        env,
        io,
      });
      assert.equal(production.protect, true);
      await assert.rejects(
        openRepoInfra({ config: PREVIEW, stage: "feature-x", env, io }),
        { message: /no stage `feature-x`/ },
      );
      // and a config with no preview declaration does not accept a pr stage
      await assert.rejects(
        openRepoInfra({ config: CONFIG, stage: "pr-12", env, io }),
        { message: /no stage `pr-12`/ },
      );
    });

    it("removal runs the one remove verb, with nothing protected to confirm", async () => {
      const { io: recorded, calls: seen } = fakeInfra();
      const preview = await openRepoInfra({
        config: PREVIEW,
        stage: "pr-12",
        env,
        io: recorded,
      });
      await preview.driver.remove(await programEnv(preview));
      assert.deepEqual(
        seen.map((c) => [c.args[0], c.stage]),
        [["destroy", "pr-12"]],
      );
    });
  });
});
