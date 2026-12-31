import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cloudflareObjects,
  s3Objects,
  type StateObjects,
} from "../../src/providers/state/objects.ts";

/** A bucket behind a fetch: absent until a request makes it, as both services answer. */
function bucketService(kind: "r2" | "s3") {
  const seen: {
    method: string;
    url: string;
    headers: Headers;
    body: string;
  }[] = [];
  let stored: Map<string, Buffer> | undefined;
  const f = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = Buffer.from((init.body as Uint8Array | string) ?? "");
    seen.push({
      method,
      url,
      headers: new Headers(init.headers),
      body: body.toString(),
    });
    const makes =
      kind === "r2"
        ? method === "POST" && u.pathname.endsWith("/r2/buckets")
        : method === "PUT" && u.pathname === "/";
    if (makes) {
      stored = new Map();
      return new Response(null, { status: 200 });
    }
    if (!stored) return new Response("{}", { status: 404 });
    const key =
      kind === "r2"
        ? u.pathname.split("/objects/")[1]
        : u.pathname.slice(1) || undefined;
    if (key === undefined) {
      const keys = [...stored.keys()].filter((k) =>
        k.startsWith(u.searchParams.get("prefix") ?? ""),
      );
      return kind === "r2"
        ? Response.json({
            result: keys.map((k) => ({ key: k, last_modified: WRITTEN })),
          })
        : new Response(
            `<ListBucketResult>${keys.map((k) => `<Contents><Key>${k}</Key><LastModified>${WRITTEN}</LastModified></Contents>`).join("")}</ListBucketResult>`,
          );
    }
    if (method === "PUT") stored.set(key, body);
    if (method === "DELETE") stored.delete(key);
    const there = stored.get(key);
    return method === "GET" && !there
      ? new Response(null, { status: 404 })
      : new Response(there ? new Uint8Array(there) : null);
  }) as typeof fetch;
  return { fetch: f, seen };
}

const WRITTEN = "2026-11-01T00:00:00Z";
const homes: Record<"r2" | "s3", (f: typeof fetch) => StateObjects> = {
  r2: (fetch) =>
    cloudflareObjects({
      accountId: "0123456789abcdef0123456789abcdef",
      bucket: "hq-state",
      token: "TOKEN-CANARY",
      fetch,
    }),
  s3: (fetch) =>
    s3Objects({
      bucket: "acme-state",
      region: "eu-west-1",
      credentials: () => ({
        accessKeyId: "KEYID",
        secretAccessKey: "SECRET-CANARY",
        sessionToken: "SESSION",
      }),
      now: () => new Date("2026-12-17T12:00:00Z"),
      fetch,
    }),
};

for (const kind of ["r2", "s3"] as const)
  describe(`a bucket home (${kind})`, () => {
    it("is empty before its first write, which makes the bucket; then holds what it was given", async () => {
      const service = bucketService(kind);
      const objects = homes[kind](service.fetch);
      assert.deepEqual(await objects.list("secret/"), []);
      assert.equal(await objects.get("secret/a/b"), undefined);
      const bytes = Buffer.from([0, 255, 10, 13]);
      await objects.put("secret/a/b", bytes);
      await objects.put(".pulumi/stacks/a/b.json", Buffer.from("{}"));
      // Made once.
      assert.equal(
        service.seen.filter((c) =>
          kind === "r2"
            ? c.method === "POST"
            : new URL(c.url).pathname === "/" && c.method === "PUT",
        ).length,
        1,
      );
      assert.equal(
        (await objects.get(".pulumi/stacks/a/b.json"))!.toString(),
        "{}",
      );
      assert.deepEqual(await objects.list("secret/"), [
        { key: "secret/a/b", lastModified: new Date(WRITTEN) },
      ]);
      await objects.delete("secret/a/b");
      assert.deepEqual(await objects.list("secret/"), []);
      assert.equal(
        service.seen.every((c) => !/CANARY/.test(c.url + c.body)),
        true,
      );
    });

    it("refuses a key that leaves the home", async () => {
      const objects = homes[kind](bucketService(kind).fetch);
      for (const key of ["../etc/passwd", "secret/../x", "secret", ".git/x"])
        await assert.rejects(objects.get(key), {
          message: /not a state object key/,
        });
    });
  });

describe("the S3 home", () => {
  it("signs each request with the session and names the region it makes the bucket in", async () => {
    const service = bucketService("s3");
    await homes.s3(service.fetch).put("secret/a/b", Buffer.from("x"));
    for (const c of service.seen) {
      assert.match(c.url, /^https:\/\/acme-state\.s3\.eu-west-1\.amazonaws/);
      assert.match(
        c.headers.get("authorization")!,
        /Credential=KEYID\/20261217\/eu-west-1\/s3\/aws4_request/,
      );
      assert.equal(c.headers.get("x-amz-security-token"), "SESSION");
    }
    assert.ok(
      service.seen[1]!.body.includes(
        "<LocationConstraint>eu-west-1</LocationConstraint>",
      ),
    );
  });

  it("says why S3 refused, and does not take it for an empty home", async () => {
    const refuse = (async () =>
      new Response("<Error><Message>Access Denied</Message></Error>", {
        status: 403,
      })) as typeof fetch;
    for (const ask of [
      (o: StateObjects) => o.list("secret/"),
      (o: StateObjects) => o.get("secret/a/b"),
    ])
      await assert.rejects(ask(homes.s3(refuse)), {
        message: /failed: S3 answered HTTP 403: Access Denied/,
      });
  });
});
