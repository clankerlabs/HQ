import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { freshSpec, REPO_ROOT } from "../helpers/specs.js";
import { dnsProvider } from "../../src/providers/dns/index.js";
import { stateFor } from "../../src/infra/state.js";
import { HostSpecSchema } from "../../src/schema/host.js";
import { orchestratorAutomation } from "../../src/infra/automation.js";
import { fakeInfra } from "../helpers/fake-infra.js";

/**
 * A provider module of the owner's own: the engine bundles the real file beside the program, over the engine's
 * own provider packages, and names the bundle in the program's input. (The module's behaviour inside the
 * program: `custom-provider.test.ts`.)
 */
describe("bundling a real module beside the program", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "custom-auto-"));
  const PROGRAM = path.join(__dirname, "fixtures", "program.ts");
  const moduleFile = path.join(
    REPO_ROOT,
    "examples",
    "providers",
    "host-provider.ts",
  );
  const open = (
    stage: string,
    bundles: { dns: string },
    providers?: Record<string, string>,
  ) =>
    orchestratorAutomation({ io: fakeInfra().io }).open({
      envVars: { ORCHESTRATOR_WORKDIR: tmp },
      entry: {
        app: "acme-hosts",
        stage,
        state: stateFor(freshSpec(), {}),
        module: PROGRAM,
        exportName: "program",
        input: { spec: { id: stage } },
        secrets: {},
        ...(providers ? { providers } : {}),
        bundles,
      },
    });

  it("writes the bundle and names it in the input", async () => {
    await open("one", { dns: moduleFile });
    const dir = path.join(tmp, "orchestrator", "acme-hosts", "one");
    const bundle = fs.readFileSync(path.join(dir, "custom-dns.cjs"), "utf8");
    // The provider package stays the program's; the engine's types are erased.
    expect(bundle).toMatch(/require\("@pulumi\/aws"\)/);
    expect(bundle).not.toContain("@clankerlabs/orchestrator");
    expect(fs.existsSync(path.join(dir, "custom-machine.cjs"))).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(dir, "input.json"), "utf8")),
    ).toEqual({
      spec: { id: "one" },
      customModules: { dns: path.join(dir, "custom-dns.cjs") },
    });
  });

  it("a package the engine carries must be at the engine's version; a missing module is named", async () => {
    await expect(
      open("two", { dns: moduleFile }, { hcloud: "1.0.0" }),
    ).rejects.toThrow(/the engine carries hcloud at 1\.\d+\.\d+/);
    await expect(
      open("three", { dns: "/nowhere/provider.ts" }),
    ).rejects.toThrow(/does not exist/);
  });

  it("the shipped example is a spec the engine accepts", () => {
    const example = HostSpecSchema.parse(
      yaml.parse(
        fs.readFileSync(
          path.join(REPO_ROOT, "examples", ".hq", "hosts", "custom.yml"),
          "utf8",
        ),
      ),
    );
    expect(example.providers).toEqual({ aws: "7.20.0" });
    expect(dnsProvider(example).podRecords(example)).toBe("program");
  });
});
