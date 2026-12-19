import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The OBJECTS of a state home, as the infrastructure binary lays them out: `<kind>/<app>/<stage>.json`
 * (the binary's checkpoint is kind `app`, then `passphrase`, `secret`, `lock`, …), the same keys in
 * a folder and in a bucket. `state export`, `import` and `move` (src/state/transfer.ts) copy a host's
 * objects through this and read nothing else of a home; the binary stays the only thing that
 * interprets them. The engine keeps its own objects beside them under kinds the binary never
 * reads: a person's pod checkpoints are `hq-checkpoints/<login>/<id>.json|.tar.gz`
 * (container/checkpoint.ts). A home that keeps part of its state outside such a store has no
 * `objects` (its backend says why).
 */
export interface StateObjects {
  /** Where the objects are, for a message (no credential). */
  readonly where: string;
  /** Every key under `prefix`. */
  list(prefix: string): Promise<string[]>;
  /** The object's bytes, or undefined when there is none. */
  get(key: string): Promise<Buffer | undefined>;
  put(key: string, data: Buffer): Promise<void>;
  /** Removes the object; one that is not there is no error. */
  delete(key: string): Promise<void>;
}

/** A key the binary writes: `<kind>/<app>/<name>` segments of plain characters, never `..`. */
function assertStateKey(key: string): void {
  const parts = key.split("/");
  if (
    parts.length < 3 ||
    parts.some((p) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(p) || p === "..")
  )
    throw new Error(`\`${key}\` is not a state object key`);
}

/**
 * A folder home: the binary's `state` folder under the home's root. Files are written 0600 and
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
      const out: string[] = [];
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
          else if (e.isFile() && r.startsWith(prefix)) out.push(r);
        }
      };
      walk(dir, "");
      return out.sort();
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
  result?: { key?: string }[];
  result_info?: { cursor?: string; is_truncated?: boolean };
  errors?: { code?: number; message?: string }[];
}

/** A Cloudflare bucket home, over the account's object API and the state token (the same calls `infra previews` reads with). */
export function cloudflareObjects(o: CloudflareObjectsOptions): StateObjects {
  const f = o.fetch ?? fetch;
  const base = `https://api.cloudflare.com/client/v4/accounts/${o.accountId}/r2/buckets/${o.bucket}/objects`;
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
      const out: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const q = new URLSearchParams({
          prefix,
          per_page: "1000",
          ...(cursor ? { cursor } : {}),
        });
        const res = await f(`${base}?${q.toString()}`, { headers: auth });
        if (!res.ok) return fail(`listing the state under ${prefix}`, res);
        const body = (await res.json()) as CloudflareBody;
        for (const item of body.result ?? []) if (item.key) out.push(item.key);
        cursor = body.result_info?.cursor;
        if (!body.result_info?.is_truncated || !cursor) return out.sort();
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
      const res = await f(url(key), {
        method: "PUT",
        headers: { ...auth, "content-type": "application/octet-stream" },
        body: new Uint8Array(data),
      });
      if (!res.ok) return fail(`writing ${key}`, res);
    },
    async delete(key) {
      const res = await f(url(key), { method: "DELETE", headers: auth });
      if (!res.ok && res.status !== 404) return fail(`removing ${key}`, res);
    },
  };
}
