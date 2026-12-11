import * as pulumi from "@pulumi/pulumi";
import { orchestrator } from "../src/index.js";
import type { RunContext } from "../src/index.js";
import { DEFAULT_CONVENTIONS } from "../src/schema/standard.js";
import { installMocks, runProgram } from "./helpers/pulumi-mock.js";

beforeAll(async () => {
  await installMocks();
});

/** Run inside a root stack, as the engine does: a transform belongs to its stack. */
const inStack = async <T extends Record<string, unknown>>(
  body: () => Promise<T> | T,
) =>
  runProgram(async () => {
    let out = {} as T;
    await pulumi.runtime.runInPulumiStack(async () => {
      out = await body();
      return out;
    });
    return out;
  });

const ctx = (
  app: string,
  stage: string,
  protect: boolean,
  conventions: RunContext["conventions"] = DEFAULT_CONVENTIONS,
): RunContext => ({
  app,
  stage,
  protect,
  preview: false,
  conventions,
  secret: () => "",
  optionalSecret: () => undefined,
  output: () => "",
});

/** One organisation's conventions, used by every repository below. */
function standard(c: RunContext, project: string, domain: string) {
  orchestrator.presets.stageProtection(c);
  orchestrator.presets.labels({ org: "acme", app: c.app });
  const site = orchestrator.presets.site(
    c,
    { accountId: "acct", zoneId: "zone" },
    "public",
    { project, domains: [domain] },
  );
  new orchestrator.Bucket("data", {
    accountId: "acct",
    bucket: `${c.app}-data`,
  });
  return { url: site.url };
}

describe("presets", () => {
  it("two repositories using one preset differ only in their own names", async () => {
    const a = await inStack(async () =>
      standard(ctx("alpha", "production", true), "alpha-public", "a.example"),
    );
    const b = await inStack(async () =>
      standard(ctx("beta", "production", true), "beta-public", "b.example"),
    );
    const shape = (
      r: (typeof a)["run"],
      app: string,
      project: string,
      domain: string,
    ) =>
      JSON.stringify(
        r.resources.map((x) => ({
          type: x.type,
          name: x.name,
          protect: x.protect,
          ignoreChanges: x.ignoreChanges,
          inputs: x.inputs,
        })),
      )
        .split(project)
        .join("<project>")
        .split(domain)
        .join("<domain>")
        .split(domain.replace(".", "-"))
        .join("<domain>")
        .split(app)
        .join("<app>");
    expect(shape(a.run, "alpha", "alpha-public", "a.example")).toBe(
      shape(b.run, "beta", "beta-public", "b.example"),
    );
    expect(a.run.byName("public-project").protect).toBe(true);
    expect(a.run.byName("data-bucket").protect).toBe(true);
    expect(
      String(a.run.byName("public-dns-a-example-record").inputs.comment),
    ).toContain("stage=production");
  });

  it("stage protection follows the stage, whatever a component defaults to", async () => {
    const { run } = await inStack(async () =>
      standard(ctx("alpha", "staging", false), "alpha-public", "s.example"),
    );
    expect(run.byName("public-project").protect).toBe(false);
    expect(run.byName("data-bucket").protect).toBe(false);
  });

  it("labels fill what a resource leaves out and never override its own", async () => {
    const { run } = await inStack(async () => {
      orchestrator.presets.labels({ org: "acme", tier: "dev" });
      const hc = await import("@pulumi/hcloud");
      new hc.SshKey("own", {
        name: "own",
        publicKey: "ssh-ed25519 AAAA",
        labels: { tier: "own" },
      });
      new hc.SshKey("bare", { name: "bare", publicKey: "ssh-ed25519 AAAA" });
      return {};
    });
    expect(run.byName("own").inputs.labels).toEqual({
      org: "acme",
      tier: "own",
    });
    expect(run.byName("bare").inputs.labels).toEqual({
      org: "acme",
      tier: "dev",
    });
  });

  it("a resource no rule matches is untouched", async () => {
    const { run } = await inStack(async () => {
      orchestrator.presets.labels({ org: "acme" });
      new orchestrator.Bucket("x", { accountId: "a", bucket: "x" });
      return {};
    });
    expect(run.byName("x-bucket").inputs).not.toHaveProperty("labels");
  });

  it("the standard's conventions steer the presets, and an explicit argument still wins", async () => {
    const conventions = {
      productionBranch: "trunk",
      protectedTypes: ["cloudflare:index/r2Bucket:R2Bucket"],
      labels: { org: "house", tier: "base" },
    };
    const { run } = await inStack(async () => {
      const c = ctx("alpha", "production", true, conventions);
      orchestrator.presets.stageProtection(c);
      orchestrator.presets.labels({ tier: "dev" }, c);
      const site = orchestrator.presets.site(
        c,
        { accountId: "acct", zoneId: "zone" },
        "public",
        { project: "alpha-public", domains: [] },
      );
      const hc = await import("@pulumi/hcloud");
      new hc.SshKey("bare", { name: "bare", publicKey: "ssh-ed25519 AAAA" });
      new orchestrator.Bucket("data", {
        accountId: "acct",
        bucket: "alpha-data",
      });
      return { url: site.url };
    });
    // Only the types the standard names are re-protected by the preset.
    expect(run.byName("data-bucket").protect).toBe(true);
    // The standard's labels sit beneath the ones the repository names.
    expect(run.byName("bare").inputs.labels).toEqual({
      org: "house",
      tier: "dev",
    });
    expect(run.byName("public-project").inputs.productionBranch).toBe("trunk");
  });
});
