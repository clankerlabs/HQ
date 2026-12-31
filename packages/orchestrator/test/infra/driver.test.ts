import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import {
  InfraCommandError,
  InfraDriver,
  presentLine,
} from "../../src/infra/driver.ts";
import {
  exported,
  fakeInfra,
  memorySecrets,
  previewed,
  type FakeCall,
} from "../helpers/fake-infra.ts";

const STATE = {
  engine: async () => ({ url: "file:///nowhere", env: {} }),
  objects: () => {
    throw new Error("not asked");
  },
};

function driver(
  answer?: Parameters<typeof fakeInfra>[0] extends infer O
    ? O extends { answer?: infer A }
      ? A
      : never
    : never,
  secrets = memorySecrets(),
) {
  const cwd = tempDir("drv-");
  const { io, calls } = fakeInfra({ ...(answer ? { answer } : {}), secrets });
  const d = new InfraDriver({
    app: "acme-host",
    stage: "dev-host",
    cwd,
    env: { CLOUDFLARE_API_TOKEN: "tok-secret-value" },
    state: STATE,
    io,
  });
  return { d, cwd, calls, secrets };
}

const words = (calls: FakeCall[]) => calls.map((c) => c.args.join(" "));
const failed = async (p: Promise<unknown>): Promise<string> => {
  const e: unknown = await p.catch((x: unknown) => x);
  assert.ok(e instanceof InfraCommandError);
  return (e as Error).message;
};

describe("the stage's environment file", () => {
  it("is read once, removed, and refused when the program wrote none", () => {
    const { d, cwd } = driver();
    assert.throws(() => d.readEnv(), { message: /wrote no environment/ });
    fs.writeFileSync(d.envFile(), '{"A_B":"x y","C":"z"}\n');
    assert.deepEqual(d.readEnv(), { A_B: "x y", C: "z" });
    assert.equal(fs.existsSync(path.join(cwd, "stage-env.json")), false);
    fs.writeFileSync(d.envFile(), '{"STALE":"1"}\n');
    d.clearEnv();
    assert.equal(fs.existsSync(d.envFile()), false);
  });
});

describe("InfraDriver", () => {
  it("names the stage, says where the state is and hands over its key in the environment only", async () => {
    const { d, calls } = driver();
    await d.deploy();
    assert.deepEqual(new Set(calls.map((c) => c.stage)), new Set(["dev-host"]));
    for (const c of calls) {
      assert.equal(c.env.PULUMI_BACKEND_URL, "file:///state");
      assert.equal(c.env.PULUMI_CONFIG_PASSPHRASE, "passphrase-of-dev-host");
      assert.equal(c.env.CLOUDFLARE_API_TOKEN, "tok-secret-value");
      assert.doesNotMatch(c.args.join(" "), /passphrase|tok-secret/);
    }
  });

  it("reads a diff's steps, with what changed and what forces a replacement", async () => {
    const { d, calls } = driver((c) =>
      c.args[0] === "preview"
        ? `a line before the answer\n${previewed([
            { op: "same", urn: "u::a", type: "t:a" },
            {
              op: "replace",
              urn: "u::b",
              type: "t:b",
              diffs: ["userData"],
              keys: ["userData"],
            },
          ])}`
        : undefined,
    );
    assert.deepEqual(await d.diff(), [
      { op: "same", urn: "u::a", type: "t:a" },
      {
        op: "replace",
        urn: "u::b",
        type: "t:b",
        diffs: ["userData"],
        keys: ["userData"],
      },
    ]);
    // A diff changes nothing: only the preview is read.
    assert.deepEqual(words(calls), ["preview --json"]);
  });

  it("a stage nothing was ever applied to has its stack made, once", async () => {
    let made = false;
    const { d, calls } = driver((c) => {
      if (c.args[1] === "select") made = true;
      return c.args[0] === "preview" && !made
        ? { code: 255, stderr: "error: no stack named 'dev-host' found" }
        : undefined;
    });
    await d.diff();
    assert.deepEqual(words(calls), [
      "preview --json",
      "stack select --create",
      "preview --json",
    ]);
  });

  it("a deleted resource's type is the one it had", async () => {
    const { d } = driver((c) =>
      c.args[0] === "preview"
        ? JSON.stringify({
            steps: [{ op: "delete", urn: "u::a", oldState: { type: "t:a" } }],
          })
        : undefined,
    );
    assert.deepEqual(await d.diff(), [
      { op: "delete", urn: "u::a", type: "t:a" },
    ]);
  });

  it("a preview that printed nothing to read is an error, never an empty diff", async () => {
    const { d } = driver((c) =>
      c.args[0] === "preview" ? "hello" : undefined,
    );
    await assert.rejects(d.diff(), { message: /no answer that can be read/ });
  });

  it("a failed diff says what each resource's error was, not the JSON", async () => {
    const { d } = driver((c) =>
      c.args[0] === "preview"
        ? {
            code: 255,
            stdout: JSON.stringify({
              steps: [
                { op: "create", urn: "u::fine", newState: { type: "t" } },
              ],
              diagnostics: [
                { severity: "info", message: "reading" },
                {
                  severity: "error",
                  urn: "urn:pulumi:s::a::t:x:Y::host",
                  message: "inputs to import do not match\n",
                },
              ],
            }),
          }
        : undefined,
    );
    const message = await failed(d.diff());
    assert.ok(message.includes("the diff failed (exit 255):"), message);
    assert.ok(
      message.includes("`host`: inputs to import do not match"),
      message,
    );
    assert.ok(!message.includes("reading"), message);
    assert.ok(!message.includes("steps"), message);
  });

  it("a deploy answers the outputs in clear, without the program's own bookkeeping", async () => {
    const { d, calls } = driver((c) =>
      c.args[1] === "output"
        ? JSON.stringify({ serverIp: "1.2.3.4", _envWritten: true })
        : undefined,
    );
    assert.deepEqual(await d.deploy(), { serverIp: "1.2.3.4" });
    assert.deepEqual(words(calls), [
      "up --yes --skip-preview",
      "stack output --json --show-secrets",
    ]);
  });

  it("a failure is masked, reworded and keeps the last lines", async () => {
    const { d } = driver((c) =>
      c.args[0] === "up"
        ? { code: 1, stderr: "it broke; run pulumi refresh, then pulumi up" }
        : undefined,
    );
    const message = await failed(d.deploy());
    assert.ok(message.includes("the deploy failed (exit 1):"), message);
    assert.ok(
      message.includes("run hq infra refresh, then hq infra deploy"),
      message,
    );
    assert.doesNotMatch(message, /pulumi/);
  });

  it("rewords every command of the program that has a verb", () => {
    assert.equal(
      presentLine(
        "pulumi cancel, pulumi preview, pulumi refresh, pulumi destroy",
      ),
      "hq infra unlock, hq infra deploy, hq infra refresh, hq infra remove",
    );
  });

  it("a stage nothing was applied to is empty, and removing or refreshing it is no error; another failure is", async () => {
    const none = driver((c) =>
      c.args[1] === "select"
        ? undefined
        : { code: 255, stderr: "error: no stack named 'dev-host' found" },
    ).d;
    assert.deepEqual(await none.exportState(), { resources: [] });
    assert.deepEqual(await none.outputs(), {});
    await none.remove();
    await none.refresh();
    const denied = driver(() => ({ code: 1, stderr: "Forbidden" })).d;
    await failed(denied.exportState());
    await failed(denied.remove());
  });

  it("a removal deletes the stage's own state with its resources", async () => {
    const { d, calls } = driver();
    await d.remove();
    assert.deepEqual(words(calls), ["destroy --yes --skip-preview --remove"]);
  });

  it("lifts the marks that keep a resource from its deletion, and changes nothing else", async () => {
    const { d, calls } = driver((c) =>
      c.args[1] === "export"
        ? exported([
            { urn: "a", type: "t", protect: true, id: "1" },
            { urn: "b", type: "t", retainOnDelete: true },
          ])
        : undefined,
    );
    await d.releaseResources();
    assert.deepEqual(calls[1]!.args, ["stack", "import"]);
    assert.deepEqual(JSON.parse(calls[1]!.input!), {
      version: 3,
      deployment: {
        resources: [
          { urn: "a", type: "t", id: "1" },
          { urn: "b", type: "t" },
        ],
      },
    });
  });
});

describe("the stored values", () => {
  it("a stage reads the app-wide values under its own, and writes only where it was told", async () => {
    const { d, secrets, calls } = driver(
      undefined,
      memorySecrets({
        _fallback: { Sshared: "from-fallback", Sboth: "fallback" },
        "dev-host": { Sboth: "stage", Sown: "mine" },
      }),
    );
    assert.deepEqual(await d.listSecrets(), {
      Sshared: "from-fallback",
      Sboth: "stage",
      Sown: "mine",
    });
    assert.deepEqual(await d.listStageSecretNames(), ["Sboth", "Sown"]);
    await d.setSecrets({ Snew: "1", Sboth: "2" });
    await d.setSecrets({ Sall: "2" }, { fallback: true });
    await d.removeSecrets(["Sown", "Sshared"]);
    assert.deepEqual(secrets.stages, {
      _fallback: { Sshared: "from-fallback", Sboth: "fallback", Sall: "2" },
      "dev-host": { Sboth: "2", Snew: "1" },
    });
    // No command runs for any of it.
    assert.deepEqual(calls, []);
  });
});
