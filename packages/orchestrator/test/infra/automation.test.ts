import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  orchestratorAutomation,
  stepsFromDiff,
} from "../../src/infra/automation.js";
import { PROVIDER_PACKAGES, renderIndex } from "../../src/infra/workdir.js";
import { stateFor } from "../../src/infra/state.js";
import {
  exported,
  fakeInfra,
  previewed,
  type FakeCall,
} from "../helpers/fake-infra.js";
import { freshSpec } from "../helpers/specs.js";

const SERVER = "hcloud:index/server:Server";
const PROGRAM = path.join(__dirname, "fixtures", "program.ts");

describe("orchestratorAutomation", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auto-"));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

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
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, "input.json"), "utf8")),
    ).toEqual({ length: 2 });
    expect((await stack.preview()).steps).toEqual([["create", SERVER, "u::a"]]);
    expect(calls.at(-1)!.cwd).toBe(dir);
    expect(calls.at(-1)!.env.ORCHESTRATOR_PROGRAM_SECRETS).toBe(
      '{"k":"a-secret-value"}',
    );
    for (const file of fs.readdirSync(dir))
      if (fs.statSync(path.join(dir, file)).isFile())
        expect(fs.readFileSync(path.join(dir, file), "utf8")).not.toContain(
          "a-secret-value",
        );
  });

  it("gives the program one copy of each provider package: the engine's own", async () => {
    const { dir } = await open();
    const engine = path.resolve(__dirname, "..", "..");
    for (const name of ["@pulumi/pulumi", ...PROVIDER_PACKAGES]) {
      const real = fs.realpathSync(path.join(dir, "node_modules", name));
      expect(real).toBe(
        path.dirname(
          fs.realpathSync(
            require.resolve(`${name}/package.json`, { paths: [engine] }),
          ),
        ),
      );
      // And each of them resolves that same copy of the SDK.
      expect(
        fs.realpathSync(
          require.resolve("@pulumi/pulumi/package.json", { paths: [real] }),
        ),
      ).toBe(fs.realpathSync(require.resolve("@pulumi/pulumi/package.json")));
    }
  });

  it("up returns the program outputs, export drops nothing", async () => {
    const { stack } = await open();
    expect(await stack.up()).toEqual({ serverIp: "9.9.9.9" });
    expect(await stack.outputs()).toEqual({ serverIp: "9.9.9.9" });
    expect((await stack.export()).resources).toHaveLength(2);
  });

  it("destroy previews every non-infrastructure resource and only removes when asked", async () => {
    const { stack, calls } = await open();
    expect((await stack.destroy({ previewOnly: true })).steps).toEqual([
      ["delete", SERVER, "u::a"],
    ]);
    const removals = () => calls.filter((c) => c.args[0] === "destroy");
    expect(removals()).toEqual([]);
    await stack.destroy();
    expect(removals()).toHaveLength(1);
  });

  it("a diff that was read and changes nothing has no steps", async () => {
    const quiet = await open("quiet", (c) =>
      c.args[0] === "preview"
        ? previewed([{ op: "same", urn: "u::a", type: "t" }])
        : undefined,
    );
    expect(await quiet.stack.preview()).toEqual({
      steps: [],
      summary: {},
    });
  });

  it("stepsFromDiff drops same steps", () => {
    expect(
      stepsFromDiff([
        { op: "same", urn: "a", type: "t" },
        { op: "update", urn: "b", type: "t" },
      ]),
    ).toEqual([["update", "t", "b"]]);
  });
});

describe("renderIndex", () => {
  const o = { app: "example-host", stage: "dev-host", exportName: "program" };

  it("is deterministic and names no secret", () => {
    expect(renderIndex(o)).toMatchSnapshot();
  });

  it("keeps every resource on removal only where the stage is protected", () => {
    expect(renderIndex(o)).not.toContain("retainOnDelete");
    expect(renderIndex({ ...o, retain: true })).toContain(
      "retainOnDelete: opts.retainOnDelete ?? true",
    );
  });
});
