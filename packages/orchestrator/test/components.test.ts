import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { assertParts } from "@clankerlabs/common/testing";
import { runProgram } from "./helpers/pulumi-monitor.ts";
import { orchestrator, MANAGED_BY } from "../src/index.ts";
import { installMocks } from "./helpers/pulumi-mock.ts";

before(async () => {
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
    assert.equal(p.type, "cloudflare:index/pagesProject:PagesProject");
    assert.equal(p.protect, true);
    assert.deepEqual(p.ignoreChanges, [
      "buildConfig",
      "deploymentConfigs",
      "source",
    ]);
    assertParts(p.inputs, {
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
    assertParts(run.byName("app-domain-app-example-com").inputs, {
      name: "app.example.com",
    });
    const rec = run.byName("app-dns-app-example-com-record");
    assertParts(rec.inputs, {
      type: "CNAME",
      name: "app.example.com",
      proxied: true,
    });
    assert.ok(String(rec.inputs.comment).includes(MANAGED_BY));
    assert.ok(String(rec.inputs.comment).includes("stage=production"));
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
    assert.equal(
      run.resources.some((r) => r.type.endsWith("DnsRecord")),
      false,
    );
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
    assert.equal(run.byName("data-bucket").protect, true);
    assertParts(run.byName("data-bucket").inputs, {
      location: "WNAM",
    });
    assert.equal(run.byName("tmp-bucket").protect, false);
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
    assertParts(run.byName("a-record").inputs, {
      proxied: true,
      ttl: 1,
    });
    assertParts(run.byName("t-record").inputs, {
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
    assertParts(run.byName("signing-value").inputs, {
      length: 64,
      special: false,
    });
    assert.ok("present" in outputs);
  });
});
