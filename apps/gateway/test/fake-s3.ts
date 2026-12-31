// A small S3-compatible store for the cluster tests: the part of the protocol workerd's cluster mode uses
// (GET, HEAD, PUT, DELETE, list-objects-v2 with a prefix), with the conditional writes it relies on:
// `If-None-Match: *` makes an object only if there is none, `If-Match: <etag>` replaces it only if it is
// still the one the caller read. Signatures are not checked. Everything is kept in memory.
import crypto from "node:crypto";
import http from "node:http";
import { listen } from "@clankerlabs/common/testing";

const escapeXml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export async function startFakeS3() {
  const objects = new Map<
    string,
    { body: Buffer; etag: string; type: string; modified: Date }
  >();
  const writes: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://store");
      // /<bucket>/<key>: the key keeps any empty path segment (a prefix that ends in "/" and a key that starts with one).
      const bucket = url.pathname.split("/")[1] ?? "";
      const key = decodeURIComponent(url.pathname.slice(bucket.length + 2));
      const fail = (code: string, status: number) => {
        res.writeHead(status, { "content-type": "application/xml" });
        res.end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`);
      };
      const cur = objects.get(key);
      if (req.method === "PUT") {
        if (req.headers["if-none-match"] === "*" && cur)
          return fail("PreconditionFailed", 412);
        if (
          req.headers["if-match"] &&
          (!cur || cur.etag !== req.headers["if-match"])
        )
          return fail("PreconditionFailed", 412);
        const etag = `"${crypto.createHash("md5").update(body).digest("hex")}"`;
        objects.set(key, {
          body,
          etag,
          type: req.headers["content-type"] ?? "application/octet-stream",
          modified: new Date(),
        });
        writes.push(key);
        res.writeHead(200, { etag });
        return res.end();
      }
      if (req.method === "DELETE") {
        if (
          req.headers["if-match"] &&
          cur &&
          cur.etag !== req.headers["if-match"]
        )
          return fail("PreconditionFailed", 412);
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      if (req.method === "GET" && url.searchParams.get("list-type")) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects]
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : 1));
        res.writeHead(200, { "content-type": "application/xml" });
        return res.end(
          `<?xml version="1.0"?><ListBucketResult><Name>${bucket}</Name><Prefix>${escapeXml(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>` +
            keys
              .map(
                ([k, o]) =>
                  `<Contents><Key>${escapeXml(k)}</Key><LastModified>${o.modified.toISOString()}</LastModified><ETag>${o.etag}</ETag><Size>${o.body.length}</Size></Contents>`,
              )
              .join("") +
            "</ListBucketResult>",
        );
      }
      if (req.method === "GET" || req.method === "HEAD") {
        if (!cur) return fail("NoSuchKey", 404);
        res.writeHead(200, {
          etag: cur.etag,
          "content-type": cur.type,
          "content-length": cur.body.length,
          "last-modified": cur.modified.toUTCString(),
        });
        return res.end(req.method === "HEAD" ? undefined : cur.body);
      }
      return fail("NotImplemented", 501);
    });
  });
  const { url } = await listen(server);
  return {
    url,
    /** Every key written so far, in order. */
    writes,
    /** The keys held now that start with `prefix`. */
    keys: (prefix = "") =>
      [...objects.keys()].filter((k) => k.startsWith(prefix)),
    stop: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
