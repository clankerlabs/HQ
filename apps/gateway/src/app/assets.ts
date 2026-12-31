// The web app's static files, when the HOST serves the app (`gateway-server serve`
// with GATEWAY_APP_DIR). The app's worker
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
// The worker itself is assets-worker.ts: workerd reads every export of a worker's MAIN module as an
// entrypoint, so the functions live here and the handler there.

/** What a file is served as, by its extension. Anything else is a download-safe default. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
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
};
const DEFAULT_TYPE = "application/octet-stream";

/** The Content-Type for a path: its last segment's extension, case-insensitive. */
export function contentType(pathname: string): string {
  const leaf = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0) return DEFAULT_TYPE;
  return CONTENT_TYPES[leaf.slice(dot + 1).toLowerCase()] ?? DEFAULT_TYPE;
}

/** The one document every miss falls through to. */
const INDEX = "/index.html";
/** Root files that configure the deployment and are never served. */
const NEVER_SERVED = ["_worker.js", "_headers", "_redirects", "_routes.json"];

// ---- _headers ------------------------------------------------------------------

/** One rule: the headers it sets, and the ones it takes away, for the paths it covers. */
export interface HeaderRule {
  readonly path: string;
  readonly set: Map<string, string>;
  readonly unset: string[];
}

/**
 * The rules of a `_headers` file, in file order: a line that starts with `/`
 * opens a rule for that path; under it `Name: value` sets a header and
 * `! Name` unsets one. `#` lines and blank lines are skipped. A name given
 * twice in one rule is one value, joined with a comma. A rule for an absolute
 * URL is kept (so its lines are not read as the previous rule's) and matches
 * nothing here.
 */
export function parseHeaders(text: string): HeaderRule[] {
  const rules: HeaderRule[] = [];
  for (const line of text.split(/\r?\n/).map((raw) => raw.trim())) {
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("/") || /^[^\s:]+:\/\//.test(line)) {
      rules.push({ path: line, set: new Map(), unset: [] });
      continue;
    }
    const rule = rules.at(-1);
    const [, unset, name = "", value = ""] =
      /^(?:!\s*([^\s:]+)|([^\s:]+)\s*:\s*(.+))$/.exec(line) ?? [];
    if (!rule || (!unset && !name)) continue;
    if (unset) rule.unset.push(unset.toLowerCase());
    else {
      const key = name.toLowerCase();
      const earlier = rule.set.get(key);
      rule.set.set(key, earlier === undefined ? value : `${earlier}, ${value}`);
    }
  }
  return rules;
}

/** Does a rule's path cover this request path? An exact path, or a prefix ending in the ONE trailing `*`. */
export function ruleMatches(rulePath: string, pathname: string): boolean {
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
export function applyHeaders(
  headers: Headers,
  rules: readonly HeaderRule[],
  pathname: string,
): Headers {
  const byRule = new Set<string>();
  for (const { path, set, unset } of rules) {
    if (!ruleMatches(path, pathname)) continue;
    for (const name of unset) headers.delete(name);
    for (const [name, value] of set) {
      if (byRule.has(name)) headers.append(name, value);
      else headers.set(name, value);
      byRule.add(name);
    }
  }
  return headers;
}

// ---- which file a request names -------------------------------------------------

/** What a request path asks of the directory. */
export type Wanted =
  /** Never reaches the disk. */
  | { readonly kind: "refuse"; readonly reason: string }
  /** A document under its file name: its clean path. */
  | { readonly kind: "redirect"; readonly location: string }
  /** The file to try, encoded for the disk. */
  | { readonly kind: "file"; readonly file: string }
  /** Nothing a build writes: the one document. */
  | { readonly kind: "index" };

const decoded = (part: string): string | null => {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
};
const encodedPath = (segments: readonly string[]): string =>
  segments.map(encodeURIComponent).join("/");

/**
 * What `pathname` asks for: a URL's pathname, percent-encoded, dot segments already
 * removed by the URL parser. What can still hide in it is an ENCODED
 * separator or dot segment, so every segment is decoded and judged.
 */
export function resolvePath(pathname: string): Wanted {
  const segments: string[] = [];
  for (const part of pathname.split("/").slice(1)) {
    const segment = decoded(part);
    if (segment === null)
      return {
        kind: "refuse",
        reason: "the path is not valid percent-encoding",
      };
    if (segment === "." || segment === ".." || /[/\\]|\p{Cc}/u.test(segment))
      return {
        kind: "refuse",
        reason: "the path names something outside the app",
      };
    segments.push(segment);
  }
  const folders = segments.slice(0, -1);
  const leaf = segments.at(-1) ?? "";
  // `//x` and `/a//b` name nothing a build writes.
  if (folders.includes("")) return { kind: "index" };
  if (leaf.toLowerCase().endsWith(".html")) {
    const clean =
      leaf.toLowerCase() === "index.html" ? "" : leaf.slice(0, -".html".length);
    return {
      kind: "redirect",
      location: `/${encodedPath([...folders, clean])}`,
    };
  }
  // A directory (trailing slash), a dotfile anywhere, or the deployment's own configuration: not a file.
  const isConfiguration = folders.length === 0 && NEVER_SERVED.includes(leaf);
  return leaf === "" ||
    isConfiguration ||
    segments.some((segment) => segment.startsWith("."))
    ? { kind: "index" }
    : { kind: "file", file: `/${encodedPath(segments)}` };
}

const refusal = (
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response =>
  new Response(`${message}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });

export interface AssetSource {
  readonly rules: readonly HeaderRule[];
  /** Asks the directory for a file by its encoded path. */
  readonly read: (path: string, method: string) => Promise<Response>;
}
/** Whether the directory answered with a file. workerd's disk service answers a directory with a JSON listing, and anything else for a miss. */
const isFile = ({ status, headers }: Response): boolean =>
  status === 200 &&
  !!headers.get("content-type")?.startsWith("application/octet-stream");

/** Answers one request. */
export async function serveAsset(
  { method, url }: Request,
  { rules, read }: AssetSource,
): Promise<Response> {
  if (method !== "GET" && method !== "HEAD")
    return refusal(405, "GET and HEAD only.", { allow: "GET, HEAD" });
  const { pathname, search } = new URL(url);
  const wanted = resolvePath(pathname);
  if (wanted.kind === "refuse")
    return refusal(400, `Refused: ${wanted.reason}.`);
  if (wanted.kind === "redirect")
    return new Response(null, {
      status: 308,
      headers: {
        location: wanted.location + search,
        "cache-control": "no-store",
      },
    });

  const serve = (file: string, found: Response): Response => {
    const headers = new Headers({ "content-type": contentType(file) });
    const length = found.headers.get("content-length");
    if (length) headers.set("content-length", length);
    return new Response(method === "HEAD" ? null : found.body, {
      headers: applyHeaders(headers, rules, pathname),
    });
  };
  if (wanted.kind === "file") {
    const found = await read(wanted.file, method);
    if (isFile(found)) return serve(wanted.file, found);
    await found.body?.cancel();
  }
  const index = await read(INDEX, method);
  return isFile(index)
    ? serve(INDEX, index)
    : refusal(404, "This app directory has no index.html.");
}
