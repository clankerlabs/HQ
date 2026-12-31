import * as crypto from "node:crypto";
import { sha256 } from "../../shared/values.ts";
import type { FetchLike } from "../ingress/cloudflare-tunnel.ts";

/**
 * Empty an R2 bucket (delete every object, abort every multipart upload)
 * — SigV4
 * over the S3 API with no dependency. It is called from exactly one place:
 * `orchestrator resources destroy` (host/resources-destroy.ts), between flipping `protect`
 * off and leaving the bucket out of the program. It is NOT a Pulumi delete
 * hook: a hook would run it on every `pulumi destroy` and make a routine
 * teardown a data wipe.
 *
 * Missing credentials THROW: skipping the
 * cleanup would make the bucket delete fail on "bucket not empty", an error
 * naming nothing. The caller has already resolved `credentialsFrom` through
 * the secrets provider, so an empty value is a bug, not a mode.
 */
export interface EmptyR2Args {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetch: FetchLike;
  log?: (line: string) => void;
}

const REGION = "auto";
const SERVICE = "s3";

function hmac(key: crypto.BinaryLike, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}
function hex(data: string | Buffer): string {
  return sha256(data);
}

/** SigV4 headers for one request. Exported for the test that pins the canonical form. */
export function signV4(a: {
  accessKeyId: string;
  secretAccessKey: string;
  host: string;
  method: string;
  path: string;
  query: string;
  body: string;
  now: Date;
  extraHeaders?: Record<string, string>;
}): Record<string, string> {
  const amzDate = a.now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const bodyHash = hex(a.body);
  const headers: Record<string, string> = {
    host: a.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": bodyHash,
    ...(a.extraHeaders ?? {}),
  };
  const sortedKeys = Object.keys(headers).sort();
  const canonicalHeaders =
    sortedKeys.map((k) => `${k}:${headers[k]}`).join("\n") + "\n";
  const signedHeaders = sortedKeys.join(";");
  const canonicalQuery = a.query
    .split("&")
    .filter(Boolean)
    // Decode, then encode once: a value the caller already encoded (a continuation
    // token) must not be encoded twice, or the signature names a different query
    // than the one sent, and every page after the first is refused.
    .map((p) =>
      p
        .split("=")
        .map((v) => encodeURIComponent(decodeURIComponent(v)))
        .join("="),
    )
    .sort()
    .join("&");
  const canonicalRequest = [
    a.method,
    a.path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    bodyHash,
  ].join("\n");
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    hex(canonicalRequest),
  ].join("\n");
  const kDate = hmac(`AWS4${a.secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, SERVICE);
  const kSigning = hmac(kService, "aws4_request");
  const signature = crypto
    .createHmac("sha256", kSigning)
    .update(stringToSign, "utf8")
    .digest("hex");
  const { host: _h, ...rest } = headers;
  return {
    ...rest,
    authorization: `AWS4-HMAC-SHA256 Credential=${a.accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`,
  };
}

/** XML text → value. Keys come back XML-escaped; unescaping them keeps a key with `&` in it deletable, so the bucket delete does not fail on "not empty". */
function unescapeXml(s: string): string {
  return s.replace(
    /&(amp|lt|gt|quot|apos|#(\d+)|#x([0-9a-fA-F]+));/g,
    (_m, name: string, dec?: string, hex?: string) => {
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[name] ?? _m;
    },
  );
}

function extractTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, "g");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(unescapeXml(m[1]!));
  return out;
}

export async function emptyR2Bucket(
  a: EmptyR2Args,
): Promise<{ deleted: number; abortedUploads: number }> {
  const log = a.log ?? (() => {});
  if (!a.accountId || !a.bucket || !a.accessKeyId || !a.secretAccessKey) {
    throw new Error(
      `emptyR2Bucket: accountId, bucket, accessKeyId and secretAccessKey are all required (bucket ${a.bucket || "?"})`,
    );
  }
  const host = `${a.accountId}.r2.cloudflarestorage.com`;
  const request = async (
    method: string,
    path: string,
    query: string,
    body = "",
    extraHeaders: Record<string, string> = {},
  ) => {
    const headers = signV4({
      accessKeyId: a.accessKeyId,
      secretAccessKey: a.secretAccessKey,
      host,
      method,
      path,
      query,
      body,
      now: new Date(),
      extraHeaders,
    });
    const res = await a.fetch(
      `https://${host}${path}${query ? `?${query}` : ""}`,
      { method, headers, ...(body ? { body } : {}) },
    );
    return { status: res.status, body: await res.text() };
  };

  let deleted = 0;
  let token: string | undefined;
  do {
    const qs = `list-type=2&max-keys=1000${token ? `&continuation-token=${encodeURIComponent(token)}` : ""}`;
    const res = await request("GET", `/${a.bucket}`, qs);
    if (res.status !== 200)
      throw new Error(
        `R2 list failed (${res.status}): ${res.body.slice(0, 300)}`,
      );
    const keys = extractTags(res.body, "Key");
    if (keys.length) {
      const body =
        '<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>' +
        keys
          .map(
            (k) =>
              `<Object><Key>${k.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</Key></Object>`,
          )
          .join("") +
        "</Delete>";
      const md5 = crypto.createHash("md5").update(body).digest("base64");
      const del = await request("POST", `/${a.bucket}`, "delete=", body, {
        "content-type": "application/xml",
        "content-md5": md5,
      });
      if (del.status !== 200)
        throw new Error(
          `R2 delete failed (${del.status}): ${del.body.slice(0, 300)}`,
        );
      deleted += keys.length;
      log(`[empty-r2] deleted ${keys.length} objects (total ${deleted})`);
    }
    token = res.body.includes("<IsTruncated>true</IsTruncated>")
      ? extractTags(res.body, "NextContinuationToken")[0]
      : undefined;
  } while (token);

  let abortedUploads = 0;
  const uploads = await request("GET", `/${a.bucket}`, "uploads=");
  if (uploads.status === 200) {
    const keys = extractTags(uploads.body, "Key");
    const ids = extractTags(uploads.body, "UploadId");
    for (let i = 0; i < keys.length; i++) {
      const keyPath = keys[i]!.split("/").map(encodeURIComponent).join("/");
      await request(
        "DELETE",
        `/${a.bucket}/${keyPath}`,
        `uploadId=${encodeURIComponent(ids[i]!)}`,
      );
      abortedUploads++;
      log(`[empty-r2] aborted multipart upload ${keys[i]}`);
    }
  }
  log(`[empty-r2] done — ${deleted} objects removed from ${a.bucket}`);
  return { deleted, abortedUploads };
}
