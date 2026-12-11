// A pointer to a path the copy does not have. A page of the copy that links to a file, or names one in
// backticks, must point at something the copy carries; the folders the copy leaves out (the plan and operator
// notes and the scratch folder) are never named at all. The rule states a fact instead of pointing.
// Plain Node, no dependency.
import path from "node:path";

/** Folders the copy has none of, whatever they hold: named nowhere. */
export const EXCLUDED_PREFIXES = [
  ["docs", "plan"],
  ["docs", "operator"],
  [".local"],
].map((parts) => `${parts.join("/")}/`);

const EXCLUDED_RE = new RegExp(
  `(?<![A-Za-z0-9_.@-])(?:${EXCLUDED_PREFIXES.map((p) => p.replace(/[./]/g, "\\$&")).join("|")})`,
);

const PATHISH = /^[A-Za-z0-9_.@][A-Za-z0-9_.@/-]*\/[A-Za-z0-9_.@/-]*$/;

/**
 * The pointers of one file: [{ line, id }]. `ctx`:
 *   file      the file's path in the copy
 *   exists    (copy-relative path) => whether the copy carries it
 *   topLevel  the first path segments the copy or the source has
 */
export function findPointers(text, ctx) {
  const found = [];
  const markdown = /\.mdx?$/i.test(ctx.file);
  const lines = text.split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 4000) continue;
    const at = i + 1;
    if (EXCLUDED_RE.test(line))
      found.push({ line: at, id: "pointer-excluded" });
    if (markdown) {
      const f = /^\s*(```+|~~~+)/.exec(line);
      if (f) {
        if (!fence) fence = f[1][0];
        else if (f[1][0] === fence) fence = null;
        continue;
      }
      if (fence) continue;
      for (const m of line.matchAll(
        /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g,
      ))
        if (!linkResolves(m[1], ctx))
          found.push({ line: at, id: "pointer-link" });
      const ref = /^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+"[^"]*")?\s*$/.exec(line);
      if (ref && !linkResolves(ref[1], ctx))
        found.push({ line: at, id: "pointer-link" });
    }
    for (const m of line.matchAll(/`([^`\n]+)`/g)) {
      const p = repositoryPath(m[1], ctx);
      if (p && !EXCLUDED_RE.test(p) && !resolves(p, ctx))
        found.push({ line: at, id: "pointer-path" });
    }
  }
  return found;
}

/**
 * Whether a repository path is in the copy: from the root, or from the folder of the file that names it or
 * one of that folder's parents (a comment says `schema/fleet.ts` for the file beside it, a README says
 * `src/index.ts` for its own package).
 */
function resolves(p, ctx) {
  if (ctx.exists(p)) return true;
  for (
    let dir = path.posix.dirname(ctx.file);
    dir !== ".";
    dir = path.posix.dirname(dir)
  )
    if (ctx.exists(path.posix.join(dir, p))) return true;
  return false;
}

/** Whether a markdown link target resolves in the copy (a URL, a mail address or an anchor always does). */
function linkResolves(target, ctx) {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target) || target.startsWith("//"))
    return true;
  if (target.startsWith("#") || /[{}$<]/.test(target)) return true;
  let p = target.replace(/[?#].*$/, "");
  if (!p) return true;
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep the raw text
  }
  const resolved = p.startsWith("/")
    ? path.posix.normalize(p.slice(1))
    : path.posix.normalize(path.posix.join(path.posix.dirname(ctx.file), p));
  if (resolved.startsWith("..")) return false;
  return ctx.exists(resolved || ".");
}

/**
 * A backticked text that names a path of this repository, as a copy-relative path; null when it is
 * something else (a command, a URL, a pattern, an adopter's own file). A path counts only when its first
 * segment is a folder or file of this repository, so `src/index.ts` of an example is never read as ours.
 */
function repositoryPath(raw, ctx) {
  let p = raw
    .trim()
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/[.,;:]+$/, "");
  if (/[\s<>{}*$~…|=()\\"']/.test(p) || p.includes("...") || p.includes("//"))
    return null;
  if (!PATHISH.test(p) || p.startsWith("./") || p.startsWith("../"))
    return null;
  p = p.replace(/\/+$/, "");
  const top = p.split("/")[0];
  if (!ctx.topLevel.has(top)) return null;
  return p;
}
