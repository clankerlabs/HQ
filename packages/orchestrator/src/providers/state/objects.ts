import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { signV4, type SigV4Credentials } from "../secrets/aws-sigv4.js";

export interface StateObject {
  key: string;
  /** When it was last written. */
  lastModified: Date;
}

const byKey = (a: StateObject, b: StateObject): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** An object as a bucket lists it. Its age decides what is removed, so one with no readable time is refused. */
function listed(key: string, written: string | undefined): StateObject {
  const at = Date.parse(written ?? "");
  if (Number.isNaN(at))
    throw new Error(
      `the state bucket lists ${key} without a readable last-modified time; nothing is removed on a guess`,
    );
  return { key, lastModified: new Date(at) };
}

/**
 * The OBJECTS of a state home, the same keys in a folder and in a bucket:
 *
 *   - `.pulumi/…`: the infrastructure program's own (`stacks/<app>/<stage>.json` is a stage's state, `locks/`
 *     its lock, `history/` its past). Only that program interprets them.
 *   - `passphrase/<app>/<stage>` and `secret/<app>/<stage>`: the stored values and their key (infra/secret-store.ts).
 *   - `orchestrator-outputs/<app>/<stage>` and `hq-checkpoints/<login>/<id>.json|.tar.gz`: the engine's.
 */
export interface StateObjects {
  /** Where the objects are, for a message (no credential). */
  readonly where: string;
  /** Every object under `prefix`, by key. */
  list(prefix: string): Promise<StateObject[]>;
  /** The object's bytes, or undefined when there is none. */
  get(key: string): Promise<Buffer | undefined>;
  put(key: string, data: Buffer): Promise<void>;
  /** Removes the object; one that is not there is no error. */
  delete(key: string): Promise<void>;
}

/** `<kind>/<app>/<name>` segments of plain characters, never `.` or `..`. */
function assertStateKey(key: string): void {
  const parts = key.split("/");
  if (
    parts.length < 2 ||
    parts.some((p) => !/^(?:\.pulumi|[A-Za-z0-9_][A-Za-z0-9._-]*)$/.test(p))
  )
    throw new Error(`\`${key}\` is not a state object key`);
}

/**
 * A folder home. Files are written 0600 and
 * folders 0700; the root itself is the backend's to make private (infra/state.ts).
 */
export function folderObjects(dir: string): StateObjects {
  const file = (key: string) => {
    assertStateKey(key);
    return path.join(dir, ...key.split("/"));
  };
  return {
    where: dir,
    async list(prefix) {
      const out: StateObject[] = [];
      const walk = (abs: string, rel: string) => {
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(abs, { withFileTypes: true });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
          throw e;
        }
        for (const e of entries) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) walk(path.join(abs, e.name), r);
          else if (e.isFile() && r.startsWith(prefix))
            out.push({
              key: r,
              lastModified: fs.statSync(path.join(abs, e.name)).mtime,
            });
        }
      };
      walk(dir, "");
      return out.sort(byKey);
    },
    async get(key) {
      try {
        return fs.readFileSync(file(key));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw e;
      }
    },
    async put(key, data) {
      const f = file(key);
      fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
      fs.writeFileSync(f, data, { mode: 0o600 });
    },
    async delete(key) {
      fs.rmSync(file(key), { force: true });
    },
  };
}

export interface CloudflareObjectsOptions {
  accountId: string;
  bucket: string;
  /** The state token. Sent as the bearer and never put in a message. */
  token: string;
  fetch?: typeof fetch;
}

interface CloudflareBody {
  result?: { key?: string; last_modified?: string }[];
  result_info?: { cursor?: string; is_truncated?: boolean };
  errors?: { code?: number; message?: string }[];
}

/**
 * A Cloudflare bucket home, over the account's object API and the state token (the same calls `infra previews`
 * reads with). The bucket is made by the first write.
 */
export function cloudflareObjects(o: CloudflareObjectsOptions): StateObjects {
  const f = o.fetch ?? fetch;
  const buckets = `https://api.cloudflare.com/client/v4/accounts/${o.accountId}/r2/buckets`;
  const base = `${buckets}/${o.bucket}/objects`;
  const auth = { authorization: `Bearer ${o.token}` };
  const fail = async (what: string, res: Response): Promise<never> => {
    let why = "";
    try {
      const body = (await res.json()) as CloudflareBody;
      why = (body.errors ?? [])
        .map((e) => `${e.message ?? ""}${e.code ? ` (${e.code})` : ""}`)
        .join("; ");
    } catch {
      /* not JSON */
    }
    throw new Error(
      `${what} failed: Cloudflare answered HTTP ${res.status}${why ? ` — ${why}` : ""}`,
    );
  };
  const url = (key: string) => {
    assertStateKey(key);
    return `${base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  };
  return {
    where: `the state bucket of Cloudflare account ${o.accountId.slice(0, 6)}…`,
    async list(prefix) {
      const out: StateObject[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const q = new URLSearchParams({
          prefix,
          per_page: "1000",
          ...(cursor ? { cursor } : {}),
        });
        const res = await f(`${base}?${q.toString()}`, { headers: auth });
        if (res.status === 404) return [];
        if (!res.ok) return fail(`listing the state under ${prefix}`, res);
        const body = (await res.json()) as CloudflareBody;
        for (const item of body.result ?? [])
          if (item.key) out.push(listed(item.key, item.last_modified));
        cursor = body.result_info?.cursor;
        if (!body.result_info?.is_truncated || !cursor) return out.sort(byKey);
      }
      throw new Error(
        `the state bucket lists too many objects under ${prefix}`,
      );
    },
    async get(key) {
      const res = await f(url(key), { headers: auth });
      if (res.status === 404) return undefined;
      if (!res.ok) return fail(`reading ${key}`, res);
      return Buffer.from(await res.arrayBuffer());
    },
    async put(key, data) {
      const write = () =>
        f(url(key), {
          method: "PUT",
          headers: { ...auth, "content-type": "application/octet-stream" },
          body: new Uint8Array(data),
        });
      let res = await write();
      if (res.status === 404) {
        const made = await f(buckets, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ name: o.bucket }),
        });
        // 409: another run made it meanwhile.
        if (!made.ok && made.status !== 409)
          return fail(`making the state bucket ${o.bucket}`, made);
        res = await write();
      }
      if (!res.ok) return fail(`writing ${key}`, res);
    },
    async delete(key) {
      const res = await f(url(key), { method: "DELETE", headers: auth });
      if (!res.ok && res.status !== 404) return fail(`removing ${key}`, res);
    },
  };
}

export interface S3ObjectsOptions {
  bucket: string;
  region: string;
  /** A stated endpoint (a stand-in, a VPC endpoint) in place of the region's own; the bucket is the first part of its paths. */
  endpoint?: string | undefined;
  /** Read at request time, so a role assumed meanwhile is the one in force. */
  credentials: () => SigV4Credentials;
  fetch?: typeof fetch;
  now?: () => Date;
}

const unescapeXml = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/**
 * An S3 bucket home, over signed requests (`providers/secrets/aws-sigv4.ts`). The bucket is made by the first
 * write, private as S3 makes every bucket.
 */
export function s3Objects(o: S3ObjectsOptions): StateObjects {
  const f = o.fetch ?? fetch;
  const base = o.endpoint
    ? `${new URL(o.endpoint).origin}/${o.bucket}`
    : `https://${o.bucket}.s3.${o.region}.amazonaws.com`;
  const call = async (
    what: string,
    method: string,
    url: string,
    body: Buffer = Buffer.alloc(0),
  ): Promise<Response> => {
    const { headers } = signV4({
      method,
      url,
      headers: {
        "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
      },
      body,
      region: o.region,
      service: "s3",
      credentials: o.credentials(),
      now: (o.now ?? (() => new Date()))(),
    });
    const res = await f(url, {
      method,
      headers,
      ...(method === "PUT" ? { body: new Uint8Array(body) } : {}),
    });
    if (res.ok || res.status === 404) return res;
    const why = /<Message>([^<]*)<\/Message>/.exec(await res.text())?.[1];
    throw new Error(
      `${what} failed: S3 answered HTTP ${res.status}${why ? `: ${unescapeXml(why)}` : ""}`,
    );
  };
  const url = (key: string) => {
    assertStateKey(key);
    return `${base}/${key}`;
  };
  /** us-east-1 is the region S3 takes when none is named, and it refuses its own name. */
  const makeBucket = () =>
    call(
      `making the state bucket ${o.bucket}`,
      "PUT",
      `${base}/`,
      Buffer.from(
        o.region === "us-east-1"
          ? ""
          : `<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>${o.region}</LocationConstraint></CreateBucketConfiguration>`,
      ),
    );
  return {
    where: `the state bucket ${o.bucket}`,
    async list(prefix) {
      const out: StateObject[] = [];
      let token: string | undefined;
      do {
        const q = new URLSearchParams({
          "list-type": "2",
          prefix,
          ...(token ? { "continuation-token": token } : {}),
        });
        const res = await call(
          `listing the state under ${prefix}`,
          "GET",
          `${base}/?${q.toString()}`,
        );
        if (res.status === 404) return [];
        const xml = await res.text();
        for (const [, one] of xml.matchAll(
          /<Contents>([\s\S]*?)<\/Contents>/g,
        )) {
          const key = /<Key>([^<]*)<\/Key>/.exec(one!)?.[1];
          if (key)
            out.push(
              listed(
                unescapeXml(key),
                /<LastModified>([^<]*)<\/LastModified>/.exec(one!)?.[1],
              ),
            );
        }
        const next =
          /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml);
        token = next ? unescapeXml(next[1]!) : undefined;
      } while (token);
      return out.sort(byKey);
    },
    async get(key) {
      const res = await call(`reading ${key}`, "GET", url(key));
      return res.status === 404
        ? undefined
        : Buffer.from(await res.arrayBuffer());
    },
    async put(key, data) {
      const write = () => call(`writing ${key}`, "PUT", url(key), data);
      if ((await write()).status !== 404) return;
      await makeBucket();
      await write();
    },
    async delete(key) {
      await call(`removing ${key}`, "DELETE", url(key));
    },
  };
}
