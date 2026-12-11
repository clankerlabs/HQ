/**
 * AWS Signature Version 4 over WebCrypto, for the one call the `aws-ses`
 * provider makes. No SDK: the canonical request, the string to sign and the
 * signing key are built as the AWS documentation states them, and the test
 * runs AWS's published test-suite vectors.
 */
import { bytesToHex, sha256Hex } from "../crypto.js";

export interface SigV4Input {
  method: string;
  url: string;
  /** Headers to send and sign (any case); `host` and `x-amz-date` are added. */
  headers: Record<string, string>;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  date: Date;
}

export interface SigV4Output {
  /** Every header to send, `authorization` included. */
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
}

/** RFC 3986 unreserved characters stay; everything else is %XX (upper case). */
function uriEncode(s: string): string {
  return encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function amzDate(d: Date): string {
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const k = await subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await subtle.sign("HMAC", k, new TextEncoder().encode(data)),
  );
}

function canonicalQuery(u: URL): string {
  const pairs: [string, string][] = [];
  u.searchParams.forEach((v, k) => pairs.push([uriEncode(k), uriEncode(v)]));
  pairs.sort(([a, av], [b, bv]) =>
    a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
  );
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

export async function signV4(input: SigV4Input): Promise<SigV4Output> {
  const u = new URL(input.url);
  const stamp = amzDate(input.date);
  const day = stamp.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers))
    headers[k.toLowerCase()] = v;
  headers.host = u.host;
  headers["x-amz-date"] = stamp;
  if (input.sessionToken) headers["x-amz-security-token"] = input.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${headers[n]!.trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");
  // The URL's path is already percent-encoded once; AWS (outside S3) wants
  // each segment encoded again.
  const path = u.pathname
    .split("/")
    .map((seg) => uriEncode(seg))
    .join("/");
  const canonicalRequest = [
    input.method.toUpperCase(),
    path || "/",
    canonicalQuery(u),
    canonicalHeaders,
    signedHeaders,
    await sha256Hex(input.body),
  ].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    stamp,
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n");
  let key = await hmac(
    new TextEncoder().encode(`AWS4${input.secretAccessKey}`),
    day,
  );
  key = await hmac(key, input.region);
  key = await hmac(key, input.service);
  key = await hmac(key, "aws4_request");
  const signature = bytesToHex(await hmac(key, stringToSign));
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, canonicalRequest, stringToSign, signature };
}
