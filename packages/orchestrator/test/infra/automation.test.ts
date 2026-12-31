import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  orchestratorAutomation,
  stepsFromDiff,
} from "../../src/infra/automation.ts";
import { PROVIDER_PACKAGES, renderIndex } from "../../src/infra/workdir.ts";
import { stateFor } from "../../src/infra/state.ts";
import {
  exported,
  fakeInfra,
  previewed,
  type FakeCall,
} from "../helpers/fake-infra.ts";
import { freshSpec } from "../helpers/specs.ts";

const SERVER = "hcloud:index/server:Server";
const PROGRAM = path.join(import.meta.dirname, "fixtures", "program.ts");

describe("orchestratorAutomation", () => {
  const tmp = tempDir("auto-");
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const open = async (
    stage = "dev-host",
    answer?: (c: FakeCall) => string | undefined,
  ) => {
    const { io, calls } = fakeInfra({
      answer: (c) =>
        answer?.(c) ??
        (c.args[0] === "preview"
          ? previewed([{ op: "create", urn: "u::a", type: SERVER }])
          : c.args[1] === "export"
            ? exported([
                { urn: "u::s", type: "pulumi:pulumi:Stack" },
                { urn: "u::a", type: SERVER },
              ])
            : c.args[1] === "output"
              ? JSON.stringify({ serverIp: "9.9.9.9" })
              : undefined),
    });
    const stack = await orchestratorAutomation({ io }).open({
      envVars: { ORCHESTRATOR_WORKDIR: tmp, CLOUDFLARE_API_TOKEN: "t" },
      entry: {
        app: "example-host",
        stage,
        state: stateFor(freshSpec(), {}),
        module: PROGRAM,
        exportName: "program",
        input: { length: 2 },
        secrets: { k: "a-secret-value" },
      },
    });
    return {
      stack,
      calls,
      dir: path.join(tmp, "orchestrator", "example-host", stage),
    };
  };

  it("writes the program and a secret-free input, and hands secrets over in the environment only", async () => {
    const { stack, calls, dir } = await open();
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(dir, "input.json"), "utf8")),
      { length: 2 },
    );
    assert.deepEqual((await stack.preview()).steps, [
      ["create", SERVER, "u::a"],
    ]);
    assert.equal(calls.at(-1)!.cwd, dir);
    assert.equal(
      calls.at(-1)!.env.ORCHESTRATOR_PROGRAM_SECRETS,
      '{"k":"a-secret-value"}',
    );
    for (const file of fs.readdirSync(dir))
      if (fs.statSync(path.join(dir, file)).isFile())
        assert.ok(
          !fs
            .readFileSync(path.join(dir, file), "utf8")
            .includes("a-secret-value"),
        );
  });

  it("gives the program one copy of each provider package: the engine's own", async () => {
    const { dir } = await open();
    const engine = path.resolve(import.meta.dirname, "..", "..");
    for (const name of ["@pulumi/pulumi", ...PROVIDER_PACKAGES]) {
      const real = fs.realpathSync(path.join(dir, "node_modules", name));
      assert.equal(
        real,
        path.dirname(
          fs.realpathSync(
            createRequire(import.meta.filename).resolve(
              `${name}/package.json`,
              { paths: [engine] },
            ),
          ),
        ),
      );
      // And each of them resolves that same copy of the SDK.
      assert.equal(
        fs.realpathSync(
          createRequire(import.meta.filename).resolve(
            "@pulumi/pulumi/package.json",
            { paths: [real] },
          ),
        ),
        fs.realpathSync(
          createRequire(import.meta.filename).resolve(
            "@pulumi/pulumi/package.json",
          ),
        ),
      );
    }
  });

  it("up returns the program outputs, export drops nothing", async () => {
    const { stack } = await open();
    assert.deepEqual(await stack.up(), { serverIp: "9.9.9.9" });
    assert.deepEqual(await stack.outputs(), { serverIp: "9.9.9.9" });
    assert.equal((await stack.export()).resources.length, 2);
  });

  it("destroy previews every non-infrastructure resource and only removes when asked", async () => {
    const { stack, calls } = await open();
    assert.deepEqual((await stack.destroy({ previewOnly: true })).steps, [
      ["delete", SERVER, "u::a"],
    ]);
    const removals = () => calls.filter((c) => c.args[0] === "destroy");
    assert.deepEqual(removals(), []);
    await stack.destroy();
    assert.equal(removals().length, 1);
  });

  it("a diff that was read and changes nothing has no steps", async () => {
    const quiet = await open("quiet", (c) =>
      c.args[0] === "preview"
        ? previewed([{ op: "same", urn: "u::a", type: "t" }])
        : undefined,
    );
    assert.deepEqual(await quiet.stack.preview(), {
      steps: [],
      summary: {},
    });
  });

  it("stepsFromDiff drops same steps", () => {
    assert.deepEqual(
      stepsFromDiff([
        { op: "same", urn: "a", type: "t" },
        { op: "update", urn: "b", type: "t" },
      ]),
      [["update", "t", "b"]],
    );
  });
});

describe("renderIndex", () => {
  const o = { app: "example-host", stage: "dev-host", exportName: "program" };

  it("is deterministic and names no secret", () => {
    assert.equal(
      renderIndex(o),
      `// Rendered by the engine for example-host/dev-host; never edited, never committed.
const fs = require("node:fs");
const path = require("node:path");
module.exports = () =>
  require("./program.cjs")["program"](
    JSON.parse(fs.readFileSync(path.join(__dirname, "input.json"), "utf8")),
    JSON.parse(process.env.ORCHESTRATOR_PROGRAM_SECRETS ?? "{}"),
    { app: "example-host", stage: "dev-host" },
  );
`,
    );
  });

  it("keeps every resource on removal only where the stage is protected", () => {
    assert.ok(!renderIndex(o).includes("retainOnDelete"));
    assert.ok(
      renderIndex({ ...o, retain: true }).includes(
        "retainOnDelete: opts.retainOnDelete ?? true",
      ),
    );
  });
});
