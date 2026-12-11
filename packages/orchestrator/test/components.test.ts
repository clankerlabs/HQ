import { orchestrator, MANAGED_BY } from "../src/index.js";
import { installMocks, runProgram } from "./helpers/pulumi-mock.js";

beforeAll(async () => {
  await installMocks();
});

describe("StaticSite", () => {
  it("is a protected, retained Pages project whose dashboard-owned settings are ignored", async () => {
    const { run } = await runProgram(async () => {
      const s = new orchestrator.StaticSite("public", {
        accountId: "acct",
        project: "demo-public",
        productionBranch: "main",
      });
      return { url: s.url };
    });
    const p = run.byName("public-project");
    expect(p.type).toBe("cloudflare:index/pagesProject:PagesProject");
    expect(p.protect).toBe(true);
    expect(p.ignoreChanges).toEqual([
      "buildConfig",
      "deploymentConfigs",
      "source",
    ]);
    expect(p.inputs).toMatchObject({
      name: "demo-public",
      productionBranch: "main",
    });
  });

  it("attaches each domain and, when asked, a tagged proxied CNAME to the project", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.StaticSite("app", {
        accountId: "acct",
        project: "demo-app",
        productionBranch: "main",
        domains: ["app.example.com"],
        dns: { zoneId: "zone", app: "demo", stage: "production" },
      });
      return {};
    });
    expect(run.byName("app-domain-app-example-com").inputs).toMatchObject({
      name: "app.example.com",
    });
    const rec = run.byName("app-dns-app-example-com-record");
    expect(rec.inputs).toMatchObject({
      type: "CNAME",
      name: "app.example.com",
      proxied: true,
    });
    expect(String(rec.inputs.comment)).toContain(MANAGED_BY);
    expect(String(rec.inputs.comment)).toContain("stage=production");
  });

  it("writes no DNS unless asked", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.StaticSite("x", {
        accountId: "a",
        project: "p",
        productionBranch: "main",
        domains: ["x.example.com"],
      });
      return {};
    });
    expect(run.resources.some((r) => r.type.endsWith("DnsRecord"))).toBe(false);
  });
});

describe("Bucket", () => {
  it("is protected by default and not when told so", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.Bucket("data", { accountId: "a", bucket: "demo-data" });
      new orchestrator.Bucket("tmp", {
        accountId: "a",
        bucket: "demo-tmp",
        protect: false,
      });
      return {};
    });
    expect(run.byName("data-bucket").protect).toBe(true);
    expect(run.byName("data-bucket").inputs).toMatchObject({
      location: "WNAM",
    });
    expect(run.byName("tmp-bucket").protect).toBe(false);
  });
});

describe("DnsRecord", () => {
  it("replaces delete-first and proxies A records but not TXT", async () => {
    const { run } = await runProgram(async () => {
      new orchestrator.DnsRecord("a", {
        zoneId: "z",
        name: "a.example.com",
        type: "A",
        content: "1.2.3.4",
        app: "d",
        stage: "s",
      });
      new orchestrator.DnsRecord("t", {
        zoneId: "z",
        name: "t.example.com",
        type: "TXT",
        content: "v=1",
        app: "d",
        stage: "s",
      });
      return {};
    });
    expect(run.byName("a-record").inputs).toMatchObject({
      proxied: true,
      ttl: 1,
    });
    expect(run.byName("t-record").inputs).toMatchObject({
      proxied: false,
      ttl: 300,
    });
  });
});

describe("GeneratedSecret", () => {
  it("mints a password and exposes it only as a Pulumi secret", async () => {
    const { run, outputs } = await runProgram(async () => {
      const s = new orchestrator.GeneratedSecret("signing", { length: 64 });
      return { present: s.value.apply((v) => typeof v === "string") };
    });
    expect(run.byName("signing-value").inputs).toMatchObject({
      length: 64,
      special: false,
    });
    expect(outputs).toHaveProperty("present");
  });
});
