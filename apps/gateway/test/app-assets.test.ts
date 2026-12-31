// src/app/assets.ts is what stands in for a hosted platform's static-asset
// binding when the host serves the web app. The app's worker
// (apps/client/pages/_worker.ts) depends on specific answers from that binding, so
// each is asserted here on the functions themselves, with a directory standing
// in for workerd's disk service (app-serve.test.ts runs the same module inside
// the real workerd). The header rules are the app's own `_headers` file: one
// source of truth, read here exactly as the server embeds it.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import {
  applyHeaders,
  contentType,
  parseHeaders,
  resolvePath,
  ruleMatches,
  serveAsset,
} from "../src/app/assets.ts";
import { appDir, projectRoot } from "./helpers.ts";

const HEADERS_TEXT = readFileSync(path.join(appDir(), "_headers"), "utf8");
const RULES = parseHeaders(HEADERS_TEXT);

// What workerd's disk service answers (workerd.capnp, DiskDirectory): a file
// is 200 application/octet-stream with a length, a directory a JSON listing,
// anything else 404. `asked` records every path the directory was asked for.
function disk(dir: string) {
  const asked: string[] = [];
  const read = async (p: string, method: string) => {
    asked.push(`${method} ${p}`);
    const file = path.join(dir, ...p.split("/").map(decodeURIComponent));
    if (!existsSync(file)) return new Response("Not Found", { status: 404 });
    if (statSync(file).isDirectory()) {
      return new Response(
        JSON.stringify(
          readdirSync(file).map((name) => ({ name, type: "file" })),
        ),
        { headers: { "content-type": "application/json" } },
      );
    }
    const body = readFileSync(file);
    return new Response(method === "HEAD" ? null : body, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(body.length),
      },
    });
  };
  return { read, asked };
}
const ask = (
  d: {
    read: (p: string, method: string) => Promise<Response>;
    asked: string[];
  },
  p: string,
  init?: { method: string },
) =>
  serveAsset(new Request(`https://app.example.test${p}`, init), {
    rules: RULES,
    read: d.read,
  });

test("the app's worker is the directory's own, handed on by a module that exports only a handler", async () => {
  // workerd reads every export of a worker's main module as an entrypoint.
  const assets = await import("../src/app/assets-worker.ts");
  assert.deepEqual(Object.keys(assets), ["default"]);
  assert.equal(typeof assets.default.fetch, "function");
  const entry = readFileSync(
    path.join(projectRoot, "dist", "app", "entry.js"),
    "utf8",
  );
  assert.match(
    entry,
    /from "\.\/_worker\.js"/,
    "left for the server to put beside it",
  );
});

test("a file is served by extension, never as the disk's octet-stream", () => {
  assert.equal(contentType("/index.html"), "text/html; charset=utf-8");
  assert.equal(
    contentType("/assets/app-0123abcd.js"),
    "text/javascript; charset=utf-8",
  );
  assert.equal(contentType("/assets/app.CSS"), "text/css; charset=utf-8");
  assert.equal(contentType("/favicon.svg"), "image/svg+xml");
  assert.equal(
    contentType("/manifest.webmanifest"),
    "application/manifest+json; charset=utf-8",
  );
  assert.equal(contentType("/fonts/a.woff2"), "font/woff2");
  assert.equal(contentType("/a/b"), "application/octet-stream");
  assert.equal(contentType("/a.unknownext"), "application/octet-stream");
});

test("_headers is parsed as the hosting platform reads it: path lines, Name: value, `! Name`, comments skipped", () => {
  assert.deepEqual(
    RULES.map((r) => r.path),
    ["/*", "/assets/*"],
  );
  const [all, assets] = RULES;
  assert.deepEqual(all!.unset, []);
  assert.deepEqual(
    [...all!.set.keys()],
    [
      "cache-control",
      "x-content-type-options",
      "x-frame-options",
      "referrer-policy",
      "strict-transport-security",
      "content-security-policy",
      "content-security-policy-report-only",
    ],
  );
  assert.deepEqual(assets!.unset, ["cache-control"]);
  assert.deepEqual(
    [...assets!.set],
    [["cache-control", "public, max-age=31536000, immutable"]],
  );

  const parsed = parseHeaders(
    [
      "# a comment",
      "Orphan: ignored before any path",
      "/a",
      "  X-One: 1",
      "  X-One: 2",
      "  ! X-Gone",
      "  not a header line",
      "  : no name",
      "https://other.example/*",
      "  X-Abs: 1",
      "/b/*",
      "  X-Two: a:b",
    ].join("\r\n"),
  );
  assert.deepEqual(parsed, [
    { path: "/a", set: new Map([["x-one", "1, 2"]]), unset: ["x-gone"] },
    {
      path: "https://other.example/*",
      set: new Map([["x-abs", "1"]]),
      unset: [],
    },
    { path: "/b/*", set: new Map([["x-two", "a:b"]]), unset: [] },
  ]);
  assert.deepEqual(parseHeaders(""), []);
});

test("a rule matches its exact path or a prefix ending in the one trailing `*`; nothing else is a wildcard", () => {
  assert.equal(ruleMatches("/*", "/"), true);
  assert.equal(ruleMatches("/*", "/anything/at/all.js"), true);
  assert.equal(ruleMatches("/assets/*", "/assets/app.js"), true);
  assert.equal(ruleMatches("/assets/*", "/assets"), false);
  assert.equal(ruleMatches("/assets/*", "/assetsx/app.js"), false);
  assert.equal(ruleMatches("/login", "/login"), true);
  assert.equal(ruleMatches("/login", "/login/x"), false);
  // A wildcard in the middle, a placeholder, an absolute URL: no match, silently.
  assert.equal(ruleMatches("/a/*/b", "/a/x/b"), false);
  assert.equal(ruleMatches("/a/*/*", "/a/x/y"), false);
  assert.equal(ruleMatches("/u/:id", "/u/7"), false);
  assert.equal(ruleMatches("https://other.example/*", "/x"), false);
});

test("every matching rule applies in order: a later value is appended unless the rule unsets the name first", () => {
  const page = applyHeaders(
    new Headers({ "content-type": "text/html" }),
    RULES,
    "/login",
  );
  assert.equal(page.get("cache-control"), "no-cache");
  assert.equal(page.get("x-frame-options"), "DENY");
  assert.equal(page.get("x-content-type-options"), "nosniff");
  assert.match(page.get("content-security-policy")!, /frame-ancestors 'none'/);
  // What is enforced stops an injected script: this origin's scripts only (no inline, no eval), no <base>.
  const enforced = page.get("content-security-policy");
  assert.match(enforced!, /(^|; )script-src 'self'(;|$)/);
  assert.doesNotMatch(enforced!, /unsafe-inline|unsafe-eval/);
  assert.match(enforced!, /base-uri 'none'/);
  assert.match(page.get("strict-transport-security")!, /^max-age=\d+/);
  assert.equal(page.get("content-type"), "text/html");

  // /assets/*: `! Cache-Control` drops the `/*` rule's value, so exactly one remains.
  const asset = applyHeaders(new Headers(), RULES, "/assets/app-0123abcd.js");
  assert.equal(
    asset.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(asset.get("x-frame-options"), "DENY");

  // Without the unset the two values are joined, which is why the file unsets.
  const joined = applyHeaders(
    new Headers(),
    parseHeaders(
      "/*\n  Cache-Control: no-cache\n/assets/*\n  Cache-Control: immutable\n",
    ),
    "/assets/a.js",
  );
  assert.equal(joined.get("cache-control"), "no-cache, immutable");
  // The first rule to set a name replaces what the response carried under it.
  const replaced = applyHeaders(
    new Headers({ "cache-control": "private" }),
    RULES,
    "/favicon.svg",
  );
  assert.equal(replaced.get("cache-control"), "no-cache");
  // An unset also drops a header the response itself carried.
  const dropped = applyHeaders(
    new Headers({ etag: '"x"' }),
    parseHeaders("/*\n  ! ETag\n"),
    "/a",
  );
  assert.equal(dropped.get("etag"), null);
});

test("a path is a file, a redirect, the index, or refused before the disk is asked", () => {
  assert.deepEqual(resolvePath("/assets/app-0123abcd.js"), {
    kind: "file",
    file: "/assets/app-0123abcd.js",
  });
  assert.deepEqual(resolvePath("/favicon.svg"), {
    kind: "file",
    file: "/favicon.svg",
  });
  assert.deepEqual(resolvePath("/a%20b/c%2Bd.png"), {
    kind: "file",
    file: "/a%20b/c%2Bd.png",
  });
  // The index and a directory: straight to index.html.
  assert.deepEqual(resolvePath("/"), { kind: "index" });
  assert.deepEqual(resolvePath("/assets/"), { kind: "index" });
  assert.deepEqual(resolvePath("//evil.example/x.js"), { kind: "index" });
  // A document is never served under its file name.
  assert.deepEqual(resolvePath("/index.html"), {
    kind: "redirect",
    location: "/",
  });
  assert.deepEqual(resolvePath("/about.html"), {
    kind: "redirect",
    location: "/about",
  });
  assert.deepEqual(resolvePath("/docs/index.HTML"), {
    kind: "redirect",
    location: "/docs/",
  });
  assert.deepEqual(resolvePath("/docs/a%20b.html"), {
    kind: "redirect",
    location: "/docs/a%20b",
  });
  // The deployment's own configuration and dotfiles are not files.
  for (const f of ["_headers", "_redirects", "_routes.json", "_worker.js"])
    assert.deepEqual(resolvePath(`/${f}`), { kind: "index" }, f);
  assert.deepEqual(resolvePath("/.env"), { kind: "index" });
  assert.deepEqual(resolvePath("/.git/config.js"), { kind: "index" });
  assert.deepEqual(resolvePath("/assets/.hidden.js"), { kind: "index" });
  // ... but only at the root is `_worker.js` configuration: a build may write the name deeper.
  assert.deepEqual(resolvePath("/assets/_worker.js"), {
    kind: "file",
    file: "/assets/_worker.js",
  });
  // Traversal: the URL parser removes plain dot segments, so what arrives is the encoded kind.
  for (const p of [
    "/assets/..%2f..%2f_worker.js",
    "/assets/..%2F_headers",
    "/..%5c..%5cetc%5cpasswd.txt",
    "/assets/%2e%2e%2f_worker.js",
    "/a/%2fetc%2fpasswd.txt",
    "/a%00.js",
    "/a%0a.js",
    "/assets/../_worker.js",
    "/assets/./x.js",
    "/assets/%2e%2e/_worker.js",
  ]) {
    assert.equal(resolvePath(p).kind, "refuse", p);
  }
  assert.equal(resolvePath("/bad%zz.js").kind, "refuse");
});

test("serveAsset: a file, with its type, its length and the _headers rules", async () => {
  const d = disk(appDir());
  const js = await ask(d, "/assets/app-0123abcd.js");
  assert.equal(js.status, 200);
  assert.equal(
    js.headers.get("content-type"),
    "text/javascript; charset=utf-8",
  );
  assert.equal(
    js.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  assert.equal(js.headers.get("x-content-type-options"), "nosniff");
  assert.match(await js.text(), /dataset\.booted/);
  assert.deepEqual(d.asked, ["GET /assets/app-0123abcd.js"]);

  const icon = await ask(d, "/favicon.svg?v=2");
  assert.equal(icon.status, 200);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.equal(icon.headers.get("cache-control"), "no-cache");
  assert.equal(
    icon.headers.get("content-length"),
    String(Buffer.byteLength(await icon.text())),
  );
});

test("serveAsset: `/` is index.html itself, and anything the directory lacks falls through to it (200, text/html)", async () => {
  const d = disk(appDir());
  const shell = readFileSync(
    path.join(projectRoot, "test", "fixtures", "app", "index.html"),
    "utf8",
  );
  // The worker's shell request (SHELL_PATH): never a redirect.
  const root = await ask(d, "/?app-shell=1");
  assert.equal(root.status, 200);
  assert.equal(root.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(root.headers.get("x-frame-options"), "DENY");
  assert.equal(await root.text(), shell);
  for (const p of [
    "/assets/missing-9999.js",
    "/people",
    "/c/abc",
    "/missing.png",
    "/assets/",
    "/assets/chunks.d",
    "/_worker.js",
    "/_headers",
    "/.env",
  ]) {
    const res = await ask(d, p);
    assert.equal(res.status, 200, p);
    assert.equal(
      res.headers.get("content-type"),
      "text/html; charset=utf-8",
      p,
    );
    assert.equal(await res.text(), shell, p);
  }
  // The rules follow the REQUEST path, not the file that answered it.
  const miss = await ask(d, "/assets/missing-9999.js");
  assert.equal(
    miss.headers.get("cache-control"),
    "public, max-age=31536000, immutable",
  );
  await miss.body!.cancel();
  // The deployment's configuration is never even asked of the disk.
  assert.equal(
    d.asked.some((a) => /_worker\.js|_headers|\.env/.test(a)),
    false,
  );
});

test("serveAsset: HEAD, the .html redirect, the refusals", async () => {
  const d = disk(appDir());
  const head = await ask(d, "/assets/app-0123abcd.css", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/css; charset=utf-8");
  assert.equal(Number(head.headers.get("content-length")) > 0, true);
  assert.equal(await head.text(), "");
  assert.deepEqual(d.asked, ["HEAD /assets/app-0123abcd.css"]);

  const html = await ask(d, "/index.html?x=1");
  assert.equal(html.status, 308);
  assert.equal(html.headers.get("location"), "/?x=1");
  assert.equal(html.headers.get("x-frame-options"), null);

  for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
    const res = await ask(d, "/favicon.svg", { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "GET, HEAD");
  }
  const before = d.asked.length;
  const bad = await ask(d, "/assets/..%2f..%2f_worker.js");
  assert.equal(bad.status, 400);
  assert.doesNotMatch(await bad.text(), /export default/);
  assert.equal(d.asked.length, before, "a traversal never reaches the disk");
});

test("serveAsset: a directory with no index.html is a 404, not a loop", async () => {
  const none = { read: async () => new Response("Not Found", { status: 404 }) };
  const res = await serveAsset(new Request("https://app.example.test/"), {
    rules: RULES,
    read: none.read,
  });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /no index\.html/);
});
