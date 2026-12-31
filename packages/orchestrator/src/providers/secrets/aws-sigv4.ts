import { createHmac } from "node:crypto";
import { sha256 } from "../../shared/values.ts";

/**
 * AWS Signature Version 4, the part a JSON API call needs. The engine has no
 * AWS SDK dependency: the secrets-manager
 * provider is a few signed POSTs, and this is the signature. It is pinned by
 * the published test vectors (`test/aws-sigv4.test.ts`), so a mistake here is
 * a failing test, not a refused request on a real account.
 */
export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
}

const hex = (data: string | Uint8Array) => sha256(data);
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, as the signature wants: unreserved characters stay, the rest are %XX. */
const encode = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** `YYYYMMDD'T'HHMMSS'Z'`. */
export function amzDate(now: Date): string {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

export interface SignedRequest {
  /** Every header to send with the request: the caller's, `x-amz-date`, the session token when there is one, and `authorization`. `host` is signed but not listed: the client sets it from the URL. */
  headers: Record<string, string>;
}

export function signV4(o: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | Uint8Array;
  region: string;
  service: string;
  credentials: SigV4Credentials;
  now: Date;
}): SignedRequest {
  const url = new URL(o.url);
  const date = amzDate(o.now);
  const day = date.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.headers)) headers[k.toLowerCase()] = v;
  headers["x-amz-date"] = date;
  if (o.credentials.sessionToken)
    headers["x-amz-security-token"] = o.credentials.sessionToken;

  // `host` is signed from the URL; the others are the ones being sent.
  const toSign: Record<string, string> = { ...headers, host: url.host };
  const names = Object.keys(toSign).sort();
  const canonicalHeaders = names
    .map((n) => `${n}:${toSign[n]!.trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");
  const query = [...url.searchParams.entries()]
    .map(([k, v]) => [encode(k), encode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    o.method.toUpperCase(),
    url.pathname || "/",
    query,
    canonicalHeaders,
    signedHeaders,
    hex(o.body),
  ].join("\n");
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", date, scope, hex(canonical)].join(
    "\n",
  );
  const key = hmac(
    hmac(
      hmac(hmac(`AWS4${o.credentials.secretAccessKey}`, day), o.region),
      o.service,
    ),
    "aws4_request",
  );
  const signature = createHmac("sha256", key)
    .update(stringToSign)
    .digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${o.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers };
}
