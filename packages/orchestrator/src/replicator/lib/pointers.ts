// A pointer to a path the copy does not have. A page of the copy that links to a file, or names one in
// backticks, must point at something the copy carries; the folders the copy leaves out (the plan and operator
// notes and the scratch folder) are never named at all. The rule states a fact instead of pointing.
// Plain Node, no dependency.
import path from "node:path";

/** Folders the copy has none of, whatever they hold: named nowhere. */
const EXCLUDED_PREFIXES = [
  ["docs", "plan"],
  ["docs", "operator"],
  [".local"],
].map((parts) => `${parts.join("/")}/`);

/** The file that is read, and what the copy holds. */
export interface PointerContext {
  /** The file's path in the copy. */
  file: string;
  /** Whether the copy carries a path. */
  exists: (path: string) => boolean;
  /** The first path segments the copy or the source has. */
  topLevel: ReadonlySet<string>;
}

export interface Pointer {
  id: "pointer-excluded" | "pointer-link" | "pointer-path";
  line: number;
}

const EXCLUDED_RE = new RegExp(
  `(?<![A-Za-z0-9_.@-])(?:${EXCLUDED_PREFIXES.map((p) => p.replace(/[./]/g, "\\$&")).join("|")})`,
);

const PATHISH = /^[A-Za-z0-9_.@][A-Za-z0-9_.@/-]*\/[A-Za-z0-9_.@/-]*$/;

/** The pointers of one file that lead nowhere. */
export function findPointers(text: string, ctx: PointerContext): Pointer[] {
  const found: Pointer[] = [];
  const markdown = /\.mdx?$/i.test(ctx.file);
  let fence: string | null = null;
  for (const [i, line] of text.split("\n").entries()) {
    if (line.length > 4000) continue;
    const at = i + 1;
    if (EXCLUDED_RE.test(line))
      found.push({ line: at, id: "pointer-excluded" });
    if (markdown) {
      const f = /^\s*(```+|~~~+)/.exec(line);
      if (f) {
        const mark = f[1]!.charAt(0);
        if (!fence) fence = mark;
        else if (mark === fence) fence = null;
        continue;
      }
      if (fence) continue;
      for (const m of line.matchAll(
        /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g,
      ))
        if (!linkResolves(m[1]!, ctx))
          found.push({ line: at, id: "pointer-link" });
      const ref = /^\s*\[[^\]]+\]:\s*<?(\S+?)>?(?:\s+"[^"]*")?\s*$/.exec(line);
      if (ref && !linkResolves(ref[1]!, ctx))
        found.push({ line: at, id: "pointer-link" });
    }
    for (const m of line.matchAll(/`([^`\n]+)`/g)) {
      const p = repositoryPath(m[1]!, ctx);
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
function resolves(p: string, ctx: PointerContext): boolean {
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
function linkResolves(target: string, ctx: PointerContext): boolean {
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
function repositoryPath(raw: string, ctx: PointerContext): string | null {
  let p = raw
    .trim()
    .replace(/:\d+(?:-\d+)?$/, "")
    .replace(/[.,;:]+$/, "");
  if (/[\s<>{}*$~…|=()\\"']/.test(p) || p.includes("...") || p.includes("//"))
    return null;
  if (!PATHISH.test(p) || p.startsWith("./") || p.startsWith("../"))
    return null;
  p = p.replace(/\/+$/, "");
  const top = p.split("/")[0]!;
  if (!ctx.topLevel.has(top)) return null;
  return p;
}
