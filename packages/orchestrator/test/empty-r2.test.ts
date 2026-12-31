import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fakeFetch } from "./helpers/fake-fetch.ts";
import { emptyR2Bucket, signV4 } from "../src/providers/resources/empty-r2.ts";

/** Lists, batch-deletes, aborts uploads; refuses to run half-configured. */
describe("emptyR2Bucket", () => {
  it("signs with SigV4 for region auto / service s3 (deterministic for a fixed clock)", () => {
    const h = signV4({
      accessKeyId: "AK",
      secretAccessKey: "SK",
      host: "acct.r2.cloudflarestorage.com",
      method: "GET",
      path: "/b",
      query: "list-type=2&max-keys=1000",
      body: "",
      now: new Date("2026-09-16T12:00:00Z"),
    });
    assert.equal(h["x-amz-date"], "20260916T120000Z");
    assert.match(
      h.authorization!,
      /^AWS4-HMAC-SHA256 Credential=AK\/20260916\/auto\/s3\/aws4_request,SignedHeaders=host;x-amz-content-sha256;x-amz-date,Signature=[0-9a-f]{64}$/,
    );
    assert.equal(h.host, undefined);
  });

  it("pages through the listing, deletes in batches, aborts multipart uploads", async () => {
    const page1 = `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>tok2</NextContinuationToken><Contents><Key>a</Key></Contents><Contents><Key>b&amp;c</Key></Contents></ListBucketResult>`;
    const page2 = `<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>d</Key></Contents></ListBucketResult>`;
    const uploads = `<ListMultipartUploadsResult><Upload><Key>big</Key><UploadId>u1</UploadId></Upload></ListMultipartUploadsResult>`;
    const { fetch, calls } = fakeFetch([
      (c) =>
        c.method === "GET" && c.url.includes("uploads=")
          ? { body: uploads }
          : undefined,
      (c) =>
        c.method === "GET" && c.url.includes("continuation-token=tok2")
          ? { body: page2 }
          : undefined,
      (c) =>
        c.method === "GET" && c.url.includes("list-type=2")
          ? { body: page1 }
          : undefined,
      (c) =>
        c.method === "POST" && c.url.includes("delete=")
          ? { body: "<DeleteResult/>" }
          : undefined,
      (c) => (c.method === "DELETE" ? { status: 204, body: "" } : undefined),
    ]);
    const r = await emptyR2Bucket({
      accountId: "acct",
      bucket: "b",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      fetch,
    });
    assert.deepEqual(r, { deleted: 3, abortedUploads: 1 });
    const deletes = calls.filter((c) => c.method === "POST");
    assert.equal(deletes.length, 2);
    assert.ok(deletes[0]!.body?.includes("<Key>b&amp;c</Key>"));
    assert.notEqual(deletes[0]!.headers["content-md5"], undefined);
    assert.equal(
      calls.find((c) => c.method === "DELETE")!.url,
      "https://acct.r2.cloudflarestorage.com/b/big?uploadId=u1",
    );
  });

  it("THROWS on missing credentials rather than exiting 0 with 'skipping cleanup'", async () => {
    const { fetch } = fakeFetch([]);
    await assert.rejects(
      emptyR2Bucket({
        accountId: "acct",
        bucket: "b",
        accessKeyId: "",
        secretAccessKey: "SK",
        fetch,
      }),
      { message: /all required/ },
    );
  });

  it("surfaces a failed list with the status", async () => {
    const { fetch } = fakeFetch([
      () => ({ status: 403, body: "<Error>AccessDenied</Error>" }),
    ]);
    await assert.rejects(
      emptyR2Bucket({
        accountId: "acct",
        bucket: "b",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        fetch,
      }),
      { message: /R2 list failed \(403\)/ },
    );
  });

  it("signs a continuation token once: an encoded and a raw token give the same signature", () => {
    // The listing sends the token encoded. The signature must cover that same query, so
    // an encoded token and its raw form must canonicalise to one string. Before the fix the
    // encoded form was encoded again and every page after the first was refused.
    const base = {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      host: "acct.r2.cloudflarestorage.com",
      method: "GET",
      path: "/b",
      body: "",
      now: new Date("2026-12-01T13:00:00Z"),
    };
    const encoded = signV4({
      ...base,
      query: "list-type=2&continuation-token=a%2Fb%2Bc",
    });
    const raw = signV4({
      ...base,
      query: "list-type=2&continuation-token=a/b+c",
    });
    assert.equal(encoded.authorization, raw.authorization);
  });
});
