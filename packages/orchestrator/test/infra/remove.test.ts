import * as os from "node:os";
import * as path from "node:path";
import type { SstRunner } from "../../src/infra/driver.js";
import { removeStage } from "../../src/infra/remove.js";
import { memoryOutputsStore } from "../../src/infra/outputs-store.js";
import { openRepoInfra } from "../../src/infra/repo.js";
import { fakeFetch, type Route } from "../helpers/fake-fetch.js";

/**
 * `orchestrator infra remove` empties a stage's buckets before it deletes the stage, so a stage that
 * holds objects is removed with nobody at the keyboard. The binary and Cloudflare are faked.
 */
const PREVIEW = path.join(__dirname, "fixtures", "preview.config.ts");
const ACCOUNT = "1234567890abcdef1234567890abcdef";
const TOKEN = "state-token-value-123";
const env = {
  REPLICATOR_STATE_TOKEN: TOKEN,
  ORCHESTRATOR_WORKDIR: os.tmpdir(),
};

const BUCKET_TYPE = "cloudflare:index/r2Bucket:R2Bucket";

/** The binary: its checkpoint holds the given resources, and every verb is recorded in order. */
function binary(resources: unknown[]) {
  const verbs: string[] = [];
  const run: SstRunner = async (args) => {
    verbs.push(args.slice(0, 2).join(" "));
    if (args[0] === "state" && args[1] === "export")
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({ latest: { resources } }),
      };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { run, verbs };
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

const open = (stage: string, run: SstRunner) =>
  openRepoInfra({
    config: PREVIEW,
    stage,
    env,
    run,
    outputsStore: memoryOutputsStore(ACCOUNT),
  });

describe("removeStage empties a bucket before the stage is deleted", () => {
  it("lists and deletes the objects, aborts the upload, and only then runs the remove verb", async () => {
    const b = binary([bucket("shop-pr-12")]);
    const cf = cloudflare();
    const lines: string[] = [];
    const infra = await open("pr-12", b.run);
    const line = await removeStage(infra, [], {
      env,
      fetch: cf.fetch,
      log: (l) => lines.push(l),
    });
    expect(line).toBe("fixture-app/pr-12 removed");
    // the bucket was read from the stage's own state, before anything was deleted
    expect(b.verbs.indexOf("state export")).toBeGreaterThan(-1);
    expect(b.verbs.indexOf("state export")).toBeLessThan(
      b.verbs.indexOf("remove --stage"),
    );
    const s3 = cf.calls.filter((c) => c.url.includes("r2.cloudflarestorage"));
    expect(s3.length).toBeGreaterThan(0);
    expect(
      s3.every((c) => c.url.startsWith(`https://${ACCOUNT}.r2.cloud`)),
    ).toBe(true);
    expect(
      s3.some((c) => c.method === "POST" && c.body?.includes("<Key>a")),
    ).toBe(true);
    expect(s3.find((c) => c.method === "DELETE")!.url).toContain(
      "/shop-pr-12/big?uploadId=u1",
    );
    // the S3 pair is derived from the state token: its id is the access key
    expect(s3[0]!.headers.authorization).toContain("Credential=token-id/");
    expect(lines.join("\n")).toContain("emptying the bucket shop-pr-12");
    // the token is never in a line the verb printed
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("a stage with no bucket is removed with no request to Cloudflare", async () => {
    const b = binary([
      {
        urn: "urn:pulumi:pr-12::fixture-app::cloudflare:index/zone:Zone::z",
        type: "cloudflare:index/zone:Zone",
      },
    ]);
    const cf = cloudflare();
    await removeStage(await open("pr-12", b.run), [], {
      env,
      fetch: cf.fetch,
    });
    expect(cf.calls).toEqual([]);
    expect(b.verbs).toContain("remove --stage");
  });

  it("a protected stage is retained by its removal, so nothing in its buckets is touched", async () => {
    const b = binary([bucket("shop-production")]);
    const cf = cloudflare();
    await removeStage(await open("production", b.run), ["*"], {
      env,
      fetch: cf.fetch,
    });
    expect(cf.calls).toEqual([]);
    expect(b.verbs).not.toContain("state export");
    expect(b.verbs).toContain("remove --stage");
  });

  it("a token that gives no S3 credential is said so, and the removal goes on", async () => {
    const b = binary([bucket("shop-pr-12")]);
    const cf = fakeFetch([
      (c) =>
        c.url.endsWith("/user/tokens/verify")
          ? {
              status: 403,
              body: { success: false, errors: [{ code: 1, message: "no" }] },
            }
          : undefined,
    ]);
    const lines: string[] = [];
    await removeStage(await open("pr-12", b.run), [], {
      env,
      fetch: cf.fetch,
      log: (l) => lines.push(l),
    });
    expect(lines.join("\n")).toMatch(/warning: .*shop-pr-12.* not emptied/);
    expect(b.verbs).toContain("remove --stage");
  });

  it("a bucket the credential reached but could not be emptied stops the removal before anything is deleted", async () => {
    const b = binary([bucket("shop-pr-12")]);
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
    await expect(
      removeStage(await open("pr-12", b.run), [], { env, fetch: cf.fetch }),
    ).rejects.toThrow(/R2 list failed \(403\)/);
    expect(b.verbs).not.toContain("remove --stage");
  });
});
