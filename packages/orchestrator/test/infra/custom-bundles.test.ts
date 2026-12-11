import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { REPO_ROOT } from "../helpers/specs.js";
import { dnsProvider } from "../../src/providers/dns/index.js";
import { hostProviderKeys } from "../../src/providers/packages.js";
import { HostSpecSchema } from "../../src/schema/host.js";
import { orchestratorAutomation } from "../../src/infra/automation.js";
import type { SstRunner } from "../../src/infra/driver.js";

/**
 * A provider module of the owner's own, on the binary's side: the engine
 * bundles the real file beside the entry, links the pinned provider packages,
 * names the bundle in the program's input and initialises the spec's packages.
 * (The module's behaviour inside the program: `custom-provider.test.ts`; the
 * whole path with the real binary: a test against a mock cloud.)
 */
describe("the binary's side: bundling a real module beside the entry", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "custom-auto-"));
  const run: SstRunner = async () => ({ code: 0, stdout: "[]", stderr: "" });
  const moduleFile = path.join(
    REPO_ROOT,
    "examples",
    "providers",
    "host-provider.ts",
  );
  const open = (extraProviders: Record<string, string>, stage: string) =>
    orchestratorAutomation({ run, providers: { hcloud: "1.32.1" } }).open({
      stackName: `acme-hosts/${stage}`,
      envVars: { ORCHESTRATOR_WORKDIR: tmp },
      entry: {
        app: "acme-hosts",
        stage,
        home: "local",
        module: "/m.ts",
        exportName: "x",
        input: { spec: { id: stage } },
        secrets: {},
        providerKeys: Object.keys(extraProviders),
        extraProviders,
        bundles: { compute: moduleFile, dns: moduleFile },
      },
    });

  it("writes the bundles, links the pinned packages, names them in the input and initialises the spec's packages", async () => {
    await open({ examplecloud: "1.2.3" }, "one");
    const dir = path.join(tmp, "orchestrator", "acme-hosts", "one");
    const bundle = fs.readFileSync(
      path.join(dir, "custom-compute.mjs"),
      "utf8",
    );
    // The provider package stays external; the engine's types are erased.
    expect(bundle).toMatch(/from "@pulumi\/aws"/);
    expect(bundle).not.toContain("@clankerlabs/orchestrator");
    expect(fs.existsSync(path.join(dir, "custom-dns.mjs"))).toBe(true);
    expect(fs.readlinkSync(path.join(dir, "node_modules"))).toBe(
      path.join(".sst", "platform", "node_modules"),
    );
    const input = JSON.parse(
      fs.readFileSync(path.join(dir, "clanker-input.json"), "utf8"),
    );
    expect(input).toEqual({
      spec: { id: "one" },
      customModules: {
        compute: path.join(dir, "custom-compute.mjs"),
        dns: path.join(dir, "custom-dns.mjs"),
      },
    });
    const entry = fs.readFileSync(path.join(dir, "sst.config.ts"), "utf8");
    expect(entry).toContain('providers: {"examplecloud":"1.2.3"}');
  });

  it("a package the engine carries must be at the engine's version; a missing module is named", async () => {
    await expect(open({ aws: "6.0.0" }, "two")).rejects.toThrow(
      /the engine carries aws at 7\.20\.0/,
    );
    await expect(open({ aws: "7.20.0" }, "three")).resolves.toBeDefined();
    await expect(
      orchestratorAutomation({ run }).open({
        stackName: "acme-hosts/four",
        envVars: { ORCHESTRATOR_WORKDIR: tmp },
        entry: {
          app: "acme-hosts",
          stage: "four",
          home: "local",
          module: "/m.ts",
          exportName: "x",
          input: {},
          bundles: { compute: "/nowhere/provider.ts" },
        },
      }),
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
    expect(hostProviderKeys(example)).toEqual(["aws"]);
  });
});
