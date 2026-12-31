import assert from "node:assert/strict";
import { afterEach, before, describe, it, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { orchestratorRepo } from "../../src/infra/repo-entry.ts";
import { ENV_FILE_VARIABLE } from "../../src/infra/env-file.ts";
import { installMocks } from "../helpers/host-pulumi-mock.ts";

function config(body: string): string {
  const dir = tempDir("entry-");
  const file = path.join(dir, "config.cjs");
  fs.writeFileSync(
    file,
    `exports.default = { name: "x", stages: { staging: {} }, run: ${body} };\n`,
  );
  return file;
}

const ctx = { app: "x", stage: "staging" };

describe("orchestratorRepo's reserved __env", () => {
  before(async () => {
    await installMocks();
  });
  afterEach(() => {
    delete process.env[ENV_FILE_VARIABLE];
  });

  it("is written to the named 0600 file, once resolved, and never returned as an output", async () => {
    const file = path.join(tempDir("entry-out-"), "env.json");
    process.env[ENV_FILE_VARIABLE] = file;
    const mod = config(
      '() => ({ stage: "staging", __env: { URL: Promise.resolve("postgres://h/db?a=1"), PLAIN: "v" } })',
    );
    const out = await orchestratorRepo(
      { configModule: mod, stage: "staging" },
      {},
      ctx,
    );
    assert.deepEqual(Object.keys(out).sort(), ["_envWritten", "stage"]);
    await new Promise((resolve) =>
      (out._envWritten as pulumi.Output<boolean>).apply(resolve),
    );
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
      URL: "postgres://h/db?a=1",
      PLAIN: "v",
    });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it("writes nothing when no file is named (a diff), and still drops __env from the outputs", async () => {
    const mod = config(
      '() => ({ stage: "staging", __env: { A: "secret-value" } })',
    );
    const out = await orchestratorRepo(
      { configModule: mod, stage: "staging" },
      {},
      ctx,
    );
    assert.deepEqual(out, { stage: "staging" });
  });
});

describe("a preview stage's resources", () => {
  before(async () => {
    await installMocks();
  });

  function previewConfig(): string {
    const dir = tempDir("entry-preview-");
    const file = path.join(dir, "config.cjs");
    fs.writeFileSync(
      file,
      `exports.default = { name: "x", stages: { staging: {}, production: {} }, preview: { pattern: "pr-{number}", ttl: "7d" }, run: (ctx) => ({ stage: ctx.stage, preview: ctx.preview, protect: ctx.protect }) };\n`,
    );
    return file;
  }

  it("get a transform that removes every protect and retain mark; a listed stage gets none", async () => {
    const spy = mock.method(
      pulumi.runtime,
      "registerResourceTransform",
      () => undefined,
    );
    try {
      const out = await orchestratorRepo(
        { configModule: previewConfig(), stage: "pr-12" },
        {},
        { app: "x", stage: "pr-12" },
      );
      assert.deepEqual(out, { stage: "pr-12", preview: true, protect: false });
      assert.equal(spy.mock.callCount(), 1);
      const transform = spy.mock.calls[0]!.arguments[0] as unknown as (
        args: never,
      ) =>
        | {
            opts: Record<string, unknown>;
          }
        | undefined;
      const marked = {
        custom: true,
        type: "cloudflare:index/r2Bucket:R2Bucket",
        name: "data",
        props: {},
        opts: { protect: true, retainOnDelete: true, parent: undefined },
      };
      assertParts(transform(marked as never)!.opts, {
        protect: false,
        retainOnDelete: false,
      });
      // providers and components are left alone
      assert.equal(
        transform({ ...marked, type: "pulumi:providers:cloudflare" } as never),
        undefined,
      );
      assert.equal(transform({ ...marked, custom: false } as never), undefined);

      spy.mock.resetCalls();
      await orchestratorRepo(
        { configModule: previewConfig(), stage: "production" },
        {},
        { app: "x", stage: "production" },
      );
      assert.equal(spy.mock.callCount(), 0);
    } finally {
      spy.mock.restore();
    }
  });
});
