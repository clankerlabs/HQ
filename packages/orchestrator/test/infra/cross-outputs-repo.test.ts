import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { CROSS_OUTPUTS_ENV } from "../../src/index.js";
import { openRepoInfra, programEnv } from "../../src/infra/repo.js";
import { orchestratorRepo } from "../../src/infra/repo-entry.js";
import type { SstRunner } from "../../src/infra/driver.js";
import { encodeSecretName } from "../../src/infra/names.js";
import { memoryOutputsStore } from "../../src/infra/outputs-store.js";
import { installMocks } from "../helpers/host-pulumi-mock.js";

const PRODUCER = path.join(__dirname, "fixtures", "orchestrator.config.ts");
const CONSUMER = path.join(__dirname, "fixtures", "consumer.config.ts");
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const env = {
  REPLICATOR_STATE_TOKEN: "state-token-value",
  ORCHESTRATOR_WORKDIR: os.tmpdir(),
};

/** A binary that holds the given stored secrets for every stage. */
const runWith =
  (secrets: Record<string, string>): SstRunner =>
  async (args) => ({
    code: 0,
    stderr: "",
    stdout:
      args[0] === "secret" && args[1] === "list"
        ? `# fixture-app/staging\n${Object.entries(secrets)
            .map(([k, v]) => `${encodeSecretName(k)}=${v}`)
            .join("\n")}\n`
        : "",
  });

describe("a consumer repository reading a producer's outputs", () => {
  it("resolves its dependsOn from the state account and hands them to the program's environment", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    // The producer publishes what its deploy returned.
    const producer = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: store,
    });
    await producer.publishOutputs({
      siteUrl: "https://site.example.test",
      siteId: "abc123",
      _protect: false,
    });
    expect(store.docs.get("fixture-app/staging")).toEqual({
      version: 1,
      app: "fixture-app",
      stage: "staging",
      accountId: ACCOUNT,
      outputs: { siteUrl: "https://site.example.test", siteId: "abc123" },
    });

    const consumer = await openRepoInfra({
      config: CONSUMER,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: store,
    });
    const pe = await programEnv(consumer);
    expect(JSON.parse(pe[CROSS_OUTPUTS_ENV]!)).toEqual({
      "fixture-app/staging#siteUrl": "https://site.example.test",
      "fixture-app/staging#siteId": "abc123",
    });
    // never through the secrets
    expect(pe.ORCHESTRATOR_PROGRAM_SECRETS).not.toContain("site.example.test");
  });

  it("fails before anything runs when the producer has not published, naming both apps and the key", async () => {
    const consumer = await openRepoInfra({
      config: CONSUMER,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: memoryOutputsStore(ACCOUNT),
    });
    await expect(programEnv(consumer)).rejects.toThrow(
      /consumer-app\/staging reads output `siteId` of fixture-app\/staging, but fixture-app\/staging has published no outputs/,
    );
  });

  it("lets a removal go on when an edge cannot be resolved (the producer may be gone)", async () => {
    const consumer = await openRepoInfra({
      config: CONSUMER,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: memoryOutputsStore(ACCOUNT),
    });
    const pe = await programEnv(consumer, undefined, { outputs: "lenient" });
    expect(pe[CROSS_OUTPUTS_ENV]).toBeUndefined();
  });

  it("sets no variable and reads no store for a config with no dependsOn", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    store.get = async () => {
      throw new Error("must not read");
    };
    const infra = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: store,
    });
    expect((await programEnv(infra))[CROSS_OUTPUTS_ENV]).toBeUndefined();
  });

  it("never publishes a value the app stored as a secret, nor an output named for one", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    const infra = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      run: runWith({ adminToken: "s3cr3t-value-123" }),
      outputsStore: store,
    });
    await expect(
      infra.publishOutputs({ url: "https://x.test/?t=s3cr3t-value-123" }),
    ).rejects.toThrow(/hold a value stored as a secret/);
    await expect(
      infra.publishOutputs({ adminToken: "masked" }),
    ).rejects.toThrow(/named for a stored secret/);
    expect(store.docs.size).toBe(0);
  });

  it("forgets a removed stage's outputs", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    const infra = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: store,
    });
    await infra.publishOutputs({ a: "b" });
    await infra.forgetOutputs();
    expect(store.docs.size).toBe(0);
  });

  it("refuses an edge naming another state account", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xacct-"));
    const cfg = path.join(dir, "orchestrator.config.ts");
    fs.writeFileSync(
      cfg,
      fs
        .readFileSync(CONSUMER, "utf8")
        .replace(
          '{ app: "fixture-app", stage: "staging", key: "siteId" }',
          '{ app: "fixture-app", stage: "staging", key: "siteId", accountId: "11111111111111111111111111111111" }',
        ),
    );
    const consumer = await openRepoInfra({
      config: cfg,
      stage: "staging",
      env,
      run: runWith({}),
      outputsStore: memoryOutputsStore(ACCOUNT),
    });
    await expect(programEnv(consumer)).rejects.toThrow(/same-state-account/);
  });
});

describe("orchestratorRepo hands ctx.output the resolved values", () => {
  beforeAll(async () => {
    await installMocks();
  });
  afterEach(() => {
    delete process.env[CROSS_OUTPUTS_ENV];
  });

  function cfg(body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entry-x-"));
    const file = path.join(dir, "config.cjs");
    fs.writeFileSync(
      file,
      `module.exports = { name: "web", stages: { staging: {} }, dependsOn: [{ app: "api", stage: "staging", key: "publicUrl" }], run: ${body} };\n`,
    );
    return file;
  }

  it("returns the declared edge's value from run()", async () => {
    process.env[CROSS_OUTPUTS_ENV] = JSON.stringify({
      "api/staging#publicUrl": "https://api.example.test",
    });
    const out = await orchestratorRepo(
      {
        configModule: cfg(
          '(ctx) => ({ upstream: ctx.output("api", "staging", "publicUrl") })',
        ),
        stage: "staging",
      },
      {},
      { app: "web", stage: "staging" },
    );
    await expect(
      new Promise((r) =>
        pulumi.output(out.upstream as pulumi.Input<string>).apply(r),
      ),
    ).resolves.toBe("https://api.example.test");
  });

  it("fails by name when the engine resolved nothing", async () => {
    await expect(
      orchestratorRepo(
        {
          configModule: cfg(
            '(ctx) => ({ u: ctx.output("api", "staging", "publicUrl") })',
          ),
          stage: "staging",
        },
        {},
        { app: "web", stage: "staging" },
      ),
    ).rejects.toThrow(/web\/staging reads output `publicUrl` of api\/staging/);
  });
});
