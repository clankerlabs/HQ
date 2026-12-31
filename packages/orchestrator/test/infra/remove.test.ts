import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import type { InfraIo } from "../../src/infra/driver.ts";
import { exported, fakeInfra, memorySecrets } from "../helpers/fake-infra.ts";
import { RemovalRefusedError, removeStage } from "../../src/infra/remove.ts";
import { memoryOutputsStore } from "../helpers/memory-stores.ts";
import { openRepoInfra } from "../../src/infra/repo.ts";
import { fakeFetch, type Route } from "../helpers/fake-fetch.ts";

/**
 * `orchestrator infra remove` empties a stage's buckets before it deletes the stage, so a stage that
 * holds objects is removed with nobody at the keyboard. The program and Cloudflare are faked.
 */
const PREVIEW = path.join(import.meta.dirname, "fixtures", "preview.config.ts");
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "state-token-value-123";
const env = {
  REPLICATOR_STATE_TOKEN: TOKEN,
  ORCHESTRATOR_WORKDIR: tempDir("wd-"),
};

const BUCKET_TYPE = "cloudflare:index/r2Bucket:R2Bucket";

interface Fake {
  urn: string;
  type: string;
  protect?: boolean;
  retainOnDelete?: boolean;
}

/**
 * The program over a state that holds the given resources, every command recorded in order. A removal does what
 * the real one does: it stops at a protected resource, and it drops a retained one from the state while the
 * cloud keeps it. `cloud` is what still exists.
 */
function program(
  given: Fake[],
  o: {
    secrets?: Record<string, Record<string, string>>;
    stuck?: boolean;
    gone?: string[];
  } = {},
) {
  let resources = given.map((r) => ({ ...r }));
  let cloud = given.map((r) => r.urn);
  const isGone = (r: Fake) => o.gone?.includes(r.urn);
  const values = memorySecrets(o.secrets);
  const { io, calls } = fakeInfra({
    secrets: values,
    answer: ({ args, input }) => {
      const words = args.slice(0, 2).join(" ");
      if (words === "stack export") return exported(resources);
      if (words === "stack import")
        resources = JSON.parse(input!).deployment.resources;
      if (args[0] === "refresh")
        resources = resources.filter((r) => !isGone(r));
      if (args[0] !== "destroy" || o.stuck) return undefined;
      if (resources.some(isGone))
        return { code: 1, stderr: "Error: 404 Not Found (10009)" };
      if (resources.some((r) => r.protect))
        return { code: 1, stderr: "Error: it is protected" };
      const kept = resources.filter((r) => r.retainOnDelete).map((r) => r.urn);
      cloud = cloud.filter((u) => kept.includes(u));
      resources = [];
      return undefined;
    },
  });
  return {
    io,
    values,
    verbs: () =>
      calls.map((c) =>
        c.args[0] === "stack" ? c.args.slice(0, 2).join(" ") : c.args[0]!,
      ),
    cloud: () => cloud,
  };
}

const bucket = (name: string) => ({
  urn: `urn:pulumi:pr-12::fixture-app::${BUCKET_TYPE}::${name}`,
  type: BUCKET_TYPE,
  id: name,
  custom: true,
  outputs: { name, accountId: ACCOUNT },
});

/** The Cloudflare token's own id, and an R2 bucket with two objects and one unfinished upload. */
function cloudflare(extra: Route[] = []) {
  const listed = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>a</Key></Contents><Contents><Key>b</Key></Contents></ListBucketResult>`;
  const uploads = `<ListMultipartUploadsResult><Upload><Key>big</Key><UploadId>u1</UploadId></Upload></ListMultipartUploadsResult>`;
  return fakeFetch([
    ...extra,
    (c) =>
      c.url.endsWith("/user/tokens/verify")
        ? { body: { success: true, result: { id: "token-id" } } }
        : undefined,
    (c) =>
      c.method === "GET" && c.url.includes("uploads=")
        ? { body: uploads }
        : undefined,
    (c) =>
      c.method === "GET" && c.url.includes("list-type=2")
        ? { body: listed }
        : undefined,
    (c) =>
      c.method === "POST" && c.url.includes("delete=")
        ? { body: "<DeleteResult/>" }
        : undefined,
    (c) => (c.method === "DELETE" ? { status: 204, body: "" } : undefined),
  ]);
}

const open = (stage: string, io: InfraIo) =>
  openRepoInfra({
    config: PREVIEW,
    stage,
    env,
    io,
    outputsStore: memoryOutputsStore(ACCOUNT),
  });

describe("removeStage empties a bucket before the stage is deleted", () => {
  it("lists and deletes the objects, aborts the upload, and only then runs the remove verb", async () => {
    const b = program([bucket("shop-pr-12")]);
    const cf = cloudflare();
    const lines: string[] = [];
    const infra = await open("pr-12", b.io);
    const line = await removeStage(
      infra,
      {},
      {
        env,
        fetch: cf.fetch,
        log: (l) => lines.push(l),
      },
    );
    assert.equal(
      line,
      "fixture-app/pr-12 removed: 1 resource(s) deleted, none left",
    );
    // the bucket was read from the stage's own state, before anything was deleted
    assert.ok(b.verbs().indexOf("stack export") > -1);
    assert.ok(b.verbs().indexOf("stack export") < b.verbs().indexOf("destroy"));
    const s3 = cf.calls.filter((c) => c.url.includes("r2.cloudflarestorage"));
    assert.ok(s3.length > 0);
    assert.equal(
      s3.every((c) => c.url.startsWith(`https://${ACCOUNT}.r2.cloud`)),
      true,
    );
    assert.equal(
      s3.some((c) => c.method === "POST" && c.body?.includes("<Key>a")),
      true,
    );
    assert.ok(
      s3
        .find((c) => c.method === "DELETE")!
        .url.includes("/shop-pr-12/big?uploadId=u1"),
    );
    // the S3 pair is derived from the state token: its id is the access key
    assert.ok(s3[0]!.headers.authorization?.includes("Credential=token-id/"));
    assert.ok(lines.join("\n").includes("emptying the bucket shop-pr-12"));
    // the token is never in a line the verb printed
    assert.ok(!lines.join("\n").includes(TOKEN));
  });

  it("a stage with no bucket is removed with no request to Cloudflare", async () => {
    const b = program([
      {
        urn: "urn:pulumi:pr-12::fixture-app::cloudflare:index/zone:Zone::z",
        type: "cloudflare:index/zone:Zone",
      },
    ]);
    const cf = cloudflare();
    await removeStage(
      await open("pr-12", b.io),
      {},
      {
        env,
        fetch: cf.fetch,
      },
    );
    assert.deepEqual(cf.calls, []);
    assert.ok(b.verbs().includes("destroy"));
  });

  it("a token that gives no S3 credential is said so, and the removal goes on", async () => {
    const b = program([bucket("shop-pr-12")]);
    const cf = fakeFetch([
      (c) =>
        c.url.endsWith("/tokens/verify")
          ? {
              status: 403,
              body: { success: false, errors: [{ code: 1, message: "no" }] },
            }
          : undefined,
    ]);
    const lines: string[] = [];
    await removeStage(
      await open("pr-12", b.io),
      {},
      {
        env,
        fetch: cf.fetch,
        log: (l) => lines.push(l),
      },
    );
    assert.match(lines.join("\n"), /warning: .*shop-pr-12.* not emptied/);
    assert.ok(b.verbs().includes("destroy"));
  });

  it("a bucket the credential reached but could not be emptied stops the removal before anything is deleted", async () => {
    const b = program([bucket("shop-pr-12")]);
    const cf = fakeFetch([
      (c) =>
        c.url.endsWith("/user/tokens/verify")
          ? { body: { success: true, result: { id: "token-id" } } }
          : undefined,
      (c) =>
        c.url.includes("r2.cloudflarestorage")
          ? { status: 403, body: "<Error>AccessDenied</Error>" }
          : undefined,
    ]);
    await assert.rejects(
      removeStage(await open("pr-12", b.io), {}, { env, fetch: cf.fetch }),
      { message: /R2 list failed \(403\)/ },
    );
    assert.ok(!b.verbs().includes("destroy"));
  });
});

describe("removed means gone", () => {
  const SITE_TYPE = "cloudflare:index/pagesProject:PagesProject";
  const confirm = "remove production";
  const production = () => [
    { ...bucket("shop"), protect: true, retainOnDelete: true },
    {
      urn: `urn:pulumi:production::fixture-app::${SITE_TYPE}::site`,
      type: SITE_TYPE,
      retainOnDelete: true,
      outputs: { name: "shop-site", accountId: ACCOUNT },
    },
  ];
  const site = (deployments: string[]): Route[] => [
    (c) => {
      if (!c.url.includes("/pages/projects/shop-site")) return undefined;
      const id = /deployments\/([^?]+)/.exec(c.url)?.[1];
      if (c.method === "DELETE") {
        deployments.splice(deployments.indexOf(id!), 1);
        return { body: { success: true } };
      }
      return c.url.includes("/deployments")
        ? { body: { result: deployments.map((x) => ({ id: x })) } }
        : { body: { result: { canonical_deployment: { id: "live" } } } };
    },
  ];

  it("a protected stage loses its marks, its objects and its old deployments, and then every resource", async () => {
    const b = program(production());
    const deployments = ["live", "old-1", "old-2"];
    const cf = cloudflare(site(deployments));
    const lines: string[] = [];
    const line = await removeStage(
      await open("production", b.io),
      { confirm },
      { env, fetch: cf.fetch, log: (l) => lines.push(l) },
    );
    assert.deepEqual(b.cloud(), []);
    assert.deepEqual(deployments, ["live"]);
    assert.equal(
      line,
      "fixture-app/production removed: 2 resource(s) deleted, none left",
    );
    assert.deepEqual(b.verbs(), [
      "stack export",
      "refresh",
      "stack export",
      // The marks are lifted in the state itself: read whole, written back.
      "stack export",
      "stack import",
      "destroy",
      "stack export",
    ]);
    assert.match(lines.join("\n"), /stored secrets .* are kept/);
    assert.match(lines.join("\n"), /still declares production/);
  });

  it("the mail records of a domain stay, because deleting them turns mail off for the whole zone", async () => {
    const type = "cloudflare:index/emailRoutingDns:EmailRoutingDns";
    const mail = {
      urn: `urn:pulumi:production::fixture-app::${type}::mail-inbound-dns`,
      type,
      outputs: { name: "in.example.com" },
    };
    // With the marks the component sets, and with none: a state from elsewhere is held to the same.
    for (const marks of [{ protect: true, retainOnDelete: true }, {}]) {
      const b = program([bucket("shop"), { ...mail, ...marks }]);
      const lines: string[] = [];
      const line = await removeStage(
        await open("production", b.io),
        { confirm },
        { env, fetch: cloudflare().fetch, log: (l) => lines.push(l) },
      );
      assert.deepEqual(b.cloud(), [mail.urn]);
      assert.ok(line.includes("1 resource(s) deleted, none left"), line);
      assert.match(
        lines.join("\n"),
        /kept the mail records of in\.example\.com/,
      );
    }
  });

  it("a resource someone already deleted by hand does not stop the removal", async () => {
    const [shop, website] = production();
    const b = program([shop!, website!], { gone: [shop!.urn] });
    const cf = cloudflare(site(["live"]));
    const lines: string[] = [];
    const line = await removeStage(
      await open("production", b.io),
      { confirm },
      { env, fetch: cf.fetch, log: (l) => lines.push(l) },
    );
    assert.ok(line.includes("1 resource(s) deleted, none left"), line);
    assert.ok(lines.includes("1 resource(s) were already gone"));
    // a bucket that is gone is not emptied
    assert.equal(
      cf.calls.some((c) => c.url.includes("r2.cloudflare")),
      false,
    );
  });

  it("without the exact confirmation it lists what would go and changes nothing", async () => {
    for (const typed of [undefined, "remove", "remove staging", "*"]) {
      const b = program(production());
      const cf = cloudflare();
      const failed = removeStage(
        await open("production", b.io),
        { confirm: typed },
        { env, fetch: cf.fetch },
      );
      await assert.rejects(failed, RemovalRefusedError);
      await assert.rejects(failed, {
        message:
          /holds 2 resource\(s\)[^]*R2Bucket shop[^]*PagesProject site[^]*--confirm "remove production"/,
      });
      assert.deepEqual(cf.calls, []);
      assert.ok(!b.verbs().includes("refresh"));
      assert.ok(!b.verbs().includes("stack import"));
      assert.ok(!b.verbs().includes("destroy"));
    }
  });

  it("a kind the organisation protects stops the removal, confirmed or not", async () => {
    const b = program(production());
    await assert.rejects(
      removeStage(await open("production", b.io), {
        confirm,
        policy: { protectedKinds: ["bucket"] },
      }),
      { message: /protected-kind[^]*shop/ },
    );
    assert.ok(!b.verbs().includes("destroy"));
  });

  it("a resource the state still holds afterwards is a failure that names it", async () => {
    const b = program([bucket("shop-pr-12")], { stuck: true });
    await assert.rejects(
      removeStage(
        await open("pr-12", b.io),
        {},
        {
          env,
          fetch: cloudflare().fetch,
        },
      ),
      { message: /not gone: 1 resource\(s\) are left[^]*shop-pr-12/ },
    );
  });

  it("deletes the stage's own stored secrets only when asked, never the shared ones", async () => {
    for (const withSecrets of [false, true]) {
      const b = program(production(), {
        secrets: {
          _fallback: { SharedKey: "a" },
          production: { OwnKey: "b" },
        },
      });
      await removeStage(
        await open("production", b.io),
        { confirm, withSecrets },
        { env, fetch: cloudflare(site(["live"])).fetch },
      );
      assert.deepEqual(b.values.stages, {
        _fallback: { SharedKey: "a" },
        production: withSecrets ? {} : { OwnKey: "b" },
      });
    }
  });
});
