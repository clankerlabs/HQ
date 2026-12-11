// The web app's static files, when the HOST serves the app (`gateway-server serve`
// with GATEWAY_APP_DIR, lib/serve.mjs). The app's worker
// (apps/client/pages/_worker.js, run unmodified) asks an `ASSETS` binding for every
// file it serves. On a hosted static platform that binding is the platform's;
// here it is this module, over a workerd `disk` service pointed at the built
// app directory.
//
// It reproduces what that worker relies on, and nothing else:
//
//   - a file is answered 200 with a Content-Type chosen by its extension (the
//     disk service names none);
//   - a path the directory does NOT have is answered with index.html, 200,
//     text/html -- the single-page fallthrough. The worker turns that into an
//     honest 404 under /assets/ itself;
//   - `/` is index.html, never a redirect (the worker's shell request);
//   - a path ending `.html` is a 308 to its clean form, so the document is
//     never served under its file name;
//   - the rules of the `_headers` file in that same directory are applied to
//     every file answered: each matching rule in file order, `! Name` unsets,
//     a later rule's value for a name an earlier rule set is appended, and
//     only a trailing `*` is a wildcard;
//   - `_worker.js`, `_headers` and their siblings are configuration, never
//     files to hand out; dotfiles are not served;
//   - GET and HEAD only; a path that decodes to a traversal is refused before
//     the disk is asked.
//
// Dependencies: none. Web platform APIs only (Request, Response, Headers,
// URL), so test/app-assets.test.mjs runs every function here under Node with a
// directory standing in for the disk service. The worker itself is
// assets-worker.js: workerd reads every export of a worker's MAIN module as an
// entrypoint, so the functions live here and the handler there.

/** What a file is served as, by its extension. Anything else is a download-safe default. */
export const CONTENT_TYPES = Object.freeze({
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  webm: "video/webm",
});
const DEFAULT_TYPE = "application/octet-stream";

/** The Content-Type for a path: its last segment's extension, case-insensitive. */
export function contentType(pathname) {
  const leaf = String(pathname).split("/").pop() || "";
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0) return DEFAULT_TYPE;
  return CONTENT_TYPES[leaf.slice(dot + 1).toLowerCase()] ?? DEFAULT_TYPE;
}

/** The one document every miss falls through to. */
const INDEX = "/index.html";
/** Root files that configure the deployment and are never served. */
export const NEVER_SERVED = Object.freeze(["_worker.js", "_headers", "_redirects", "_routes.json"]);

// ---- _headers ------------------------------------------------------------------

/**
 * The rules of a `_headers` file, in file order: a line that starts with `/`
 * opens a rule for that path; under it `Name: value` sets a header and
 * `! Name` unsets one. `#` lines and blank lines are skipped. A name given
 * twice in one rule is one value, joined with a comma. A rule for an absolute
 * URL is kept (so its lines are not read as the previous rule's) and matches
 * nothing here.
 */
export function parseHeaders(text) {
  const rules = [];
  let rule = null;
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("/") || /^[^\s:]+:\/\//.test(line)) {
      rule = { path: line, set: [], unset: [] };
      rules.push(rule);
      continue;
    }
    if (!rule) continue;
    if (line.startsWith("!")) {
      const name = line.slice(1).trim().toLowerCase();
      if (name && !/[\s:]/.test(name)) rule.unset.push(name);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "" || /\s/.test(name) || value === "") continue;
    const had = rule.set.find((h) => h[0] === name);
    if (had) had[1] = `${had[1]}, ${value}`;
    else rule.set.push([name, value]);
  }
  return rules;
}

/** Does a rule's path cover this request path? An exact path, or a prefix ending in the ONE trailing `*`. */
export function ruleMatches(rulePath, pathname) {
  if (!rulePath.startsWith("/")) return false;
  const star = rulePath.indexOf("*");
  if (star === -1) return rulePath === pathname;
  // A wildcard anywhere but the end, or a `:placeholder`, matches nothing.
  if (star !== rulePath.length - 1 || rulePath.includes(":")) return false;
  return pathname.startsWith(rulePath.slice(0, -1));
}

/**
 * Applies every matching rule to `headers`, in file order. Within a rule the
 * unsets run first. The first rule to set a name REPLACES what the response
 * carried under it; a later rule's value for the same name is appended (so a
 * more specific rule that wants its own value unsets the name first).
 */
export function applyHeaders(headers, rules, pathname) {
  const set = new Set();
  for (const rule of rules) {
    if (!ruleMatches(rule.path, pathname)) continue;
    for (const name of rule.unset) headers.delete(name);
    for (const [name, value] of rule.set) {
      if (set.has(name)) headers.append(name, value);
      else {
        headers.set(name, value);
        set.add(name);
      }
    }
  }
  return headers;
}

// ---- which file a request names -------------------------------------------------

/**
 * What a request path asks of the directory:
 *   { refuse: status, reason }   never reaches the disk
 *   { redirect: location }       `.html` -> its clean path
 *   { file: "/a/b.js" | null }   the file to try (encoded for the disk), null = straight to index.html
 * `pathname` is a URL's pathname: percent-encoded, dot segments already
 * removed by the URL parser. What can still hide in it is an ENCODED
 * separator or dot segment, so every segment is decoded and judged.
 */
export function resolvePath(pathname) {
  if (typeof pathname !== "string" || !pathname.startsWith("/")) return { refuse: 400, reason: "not a path" };
  const segments = [];
  for (const part of pathname.split("/").slice(1)) {
    let seg;
    try {
      seg = decodeURIComponent(part);
    } catch {
      return { refuse: 400, reason: "the path is not valid percent-encoding" };
    }
    if (seg === "." || seg === ".." || /[/\\\u0000-\u001f\u007f]/.test(seg)) {
      return { refuse: 400, reason: "the path names something outside the app" };
    }
    segments.push(seg);
  }
  // `//x` and `/a//b` name nothing a build writes.
  if (segments.slice(0, -1).some((s) => s === "")) return { file: null };
  const leaf = segments[segments.length - 1];
  if (leaf.toLowerCase().endsWith(".html")) {
    const clean = leaf.toLowerCase() === "index.html" ? "" : leaf.slice(0, -5);
    const dir = segments.slice(0, -1).map(encodeURIComponent).join("/");
    return { redirect: `/${dir}${dir ? "/" : ""}${encodeURIComponent(clean)}` };
  }
  // A directory (trailing slash), a dotfile anywhere, or the deployment's own configuration: not a file.
  if (leaf === "" || segments.some((s) => s.startsWith("."))) return { file: null };
  if (segments.length === 1 && NEVER_SERVED.includes(leaf)) return { file: null };
  return { file: `/${segments.map(encodeURIComponent).join("/")}` };
}

function plain(status, message, extra) {
  return new Response(`${message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...(extra || {}) },
  });
}

/**
 * Answers one request. `read(path, method)` asks the directory for a file by
 * its encoded path and returns a Response: 200 with
 * `Content-Type: application/octet-stream` for a file (workerd's disk service
 * answers a directory with a JSON listing, which is not a file), anything else
 * for a miss.
 */
export async function serveAsset(request, { rules = [], read }) {
  const method = request.method;
  if (method !== "GET" && method !== "HEAD") return plain(405, "GET and HEAD only.", { allow: "GET, HEAD" });
  const url = new URL(request.url);
  const want = resolvePath(url.pathname);
  if (want.refuse) return plain(want.refuse, `Refused: ${want.reason}.`);
  if (want.redirect) {
    return new Response(null, { status: 308, headers: { location: want.redirect + url.search, "cache-control": "no-store" } });
  }
  const isFile = (res) => res.status === 200 && (res.headers.get("content-type") || "").startsWith("application/octet-stream");
  let served = want.file;
  let res = served ? await read(served, method) : null;
  if (!res || !isFile(res)) {
    // Not a file here: the single-page fallthrough.
    if (res && res.body) await res.body.cancel().catch(() => {});
    served = INDEX;
    res = await read(INDEX, method);
    if (!isFile(res)) return plain(404, "This app directory has no index.html.");
  }
  const headers = new Headers({ "content-type": contentType(served) });
  const length = res.headers.get("content-length");
  if (length) headers.set("content-length", length);
  applyHeaders(headers, rules, url.pathname);
  return new Response(method === "HEAD" ? null : res.body, { status: 200, headers });
}
