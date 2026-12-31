import assert from "node:assert/strict";
import { afterEach, before, describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { tempDir } from "@clankerlabs/common/testing";
import { CROSS_OUTPUTS_ENV } from "../../src/index.ts";
import { openRepoInfra, programEnv } from "../../src/infra/repo.ts";
import { orchestratorRepo } from "../../src/infra/repo-entry.ts";
import { fakeSecretStore } from "../helpers/fake-infra.ts";
import { memoryOutputsStore } from "../helpers/memory-stores.ts";
import { installMocks } from "../helpers/host-pulumi-mock.ts";

const PRODUCER = path.join(
  import.meta.dirname,
  "fixtures",
  "orchestrator.config.ts",
);
const CONSUMER = path.join(
  import.meta.dirname,
  "fixtures",
  "consumer.config.ts",
);
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const env = {
  REPLICATOR_STATE_TOKEN: "state-token-value",
  ORCHESTRATOR_WORKDIR: tempDir("wd-"),
};

/** The seams, with these values stored. */
const holding = (secrets: Record<string, string>) => ({
  io: fakeSecretStore(secrets).io,
});

describe("a consumer repository reading a producer's outputs", () => {
  it("resolves its dependsOn from the state account and hands them to the program's environment", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    // The producer publishes what its deploy returned.
    const producer = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      ...holding({}),
      outputsStore: store,
    });
    await producer.publishOutputs({
      siteUrl: "https://site.example.test",
      siteId: "abc123",
      _protect: false,
    });
    assert.deepEqual(store.docs.get("fixture-app/staging"), {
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
      ...holding({}),
      outputsStore: store,
    });
    const pe = await programEnv(consumer);
    assert.deepEqual(JSON.parse(pe[CROSS_OUTPUTS_ENV]!), {
      "fixture-app/staging#siteUrl": "https://site.example.test",
      "fixture-app/staging#siteId": "abc123",
    });
    // never through the secrets
    assert.ok(
      !pe.ORCHESTRATOR_PROGRAM_SECRETS?.includes("site.example.test"),
      pe.ORCHESTRATOR_PROGRAM_SECRETS,
    );
  });

  it("fails before anything runs when the producer has not published, naming both apps and the key", async () => {
    const consumer = await openRepoInfra({
      config: CONSUMER,
      stage: "staging",
      env,
      ...holding({}),
      outputsStore: memoryOutputsStore(ACCOUNT),
    });
    await assert.rejects(programEnv(consumer), {
      message:
        /consumer-app\/staging reads output `siteId` of fixture-app\/staging, but fixture-app\/staging has published no outputs/,
    });
  });

  it("lets a removal go on when an edge cannot be resolved (the producer may be gone)", async () => {
    const consumer = await openRepoInfra({
      config: CONSUMER,
      stage: "staging",
      env,
      ...holding({}),
      outputsStore: memoryOutputsStore(ACCOUNT),
    });
    const pe = await programEnv(consumer, undefined, { outputs: "lenient" });
    assert.equal(pe[CROSS_OUTPUTS_ENV], undefined);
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
      ...holding({}),
      outputsStore: store,
    });
    assert.equal((await programEnv(infra))[CROSS_OUTPUTS_ENV], undefined);
  });

  it("never publishes a value the app stored as a secret, nor an output named for one", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    const infra = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      ...holding({ adminToken: "s3cr3t-value-123" }),
      outputsStore: store,
    });
    await assert.rejects(
      infra.publishOutputs({ url: "https://x.test/?t=s3cr3t-value-123" }),
      { message: /hold a value stored as a secret/ },
    );
    await assert.rejects(infra.publishOutputs({ adminToken: "masked" }), {
      message: /named for a stored secret/,
    });
    assert.equal(store.docs.size, 0);
  });

  it("forgets a removed stage's outputs", async () => {
    const store = memoryOutputsStore(ACCOUNT);
    const infra = await openRepoInfra({
      config: PRODUCER,
      stage: "staging",
      env,
      ...holding({}),
      outputsStore: store,
    });
    await infra.publishOutputs({ a: "b" });
    await infra.forgetOutputs();
    assert.equal(store.docs.size, 0);
  });

  it("refuses an edge naming another state account", async () => {
    const dir = tempDir("xacct-");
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
      ...holding({}),
      outputsStore: memoryOutputsStore(ACCOUNT),
    });
    await assert.rejects(programEnv(consumer), {
      message: /same-state-account/,
    });
  });
});

describe("orchestratorRepo hands ctx.output the resolved values", () => {
  before(async () => {
    await installMocks();
  });
  afterEach(() => {
    delete process.env[CROSS_OUTPUTS_ENV];
  });

  function cfg(body: string): string {
    const dir = tempDir("entry-x-");
    const file = path.join(dir, "config.cjs");
    fs.writeFileSync(
      file,
      `exports.default = { name: "web", stages: { staging: {} }, dependsOn: [{ app: "api", stage: "staging", key: "publicUrl" }], run: ${body} };\n`,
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
    assert.equal(
      await new Promise((r) =>
        pulumi.output(out.upstream as pulumi.Input<string>).apply(r),
      ),
      "https://api.example.test",
    );
  });

  it("fails by name when the engine resolved nothing", async () => {
    await assert.rejects(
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
      { message: /web\/staging reads output `publicUrl` of api\/staging/ },
    );
  });
});
