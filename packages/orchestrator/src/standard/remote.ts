import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  StandardDeclaration,
  StandardExemption,
  StandardOwn,
} from "../index.js";
import type { StandardDefinition } from "../schema/standard.js";
import { checkStandard, type StandardReport } from "./check.js";

/**
 * The standard, checked against a repository that is not on this disk: a fleet entry read
 * through the host's API at one commit (`orchestrator doctor --fleet`).
 *
 * Nothing is cloned. The commit's tree listing gives every path; the few files whose TEXT a
 * rule reads (the root `package.json` and `.gitignore`, each unit's `package.json` and
 * tsconfig) are fetched; everything else is laid down as an empty file in a scratch folder,
 * and the ordinary `checkStandard` runs on that folder. So a fleet entry and a checkout are
 * judged by the same code.
 */

/** The git-trees request for one commit, every path at once. */
export function treeRequest(
  id: { owner: string; name: string },
  sha: string,
  env: NodeJS.ProcessEnv,
): { url: string; headers: Record<string, string> } {
  const url = `https://api.github.com/repos/${encodeURIComponent(id.owner)}/${encodeURIComponent(id.name)}/git/trees/${encodeURIComponent(sha)}?recursive=1`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = env.FACTORY_GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return { url, headers };
}

/** The text between a `{` or `[` at `open` and its match, strings and comments skipped. */
function balanced(source: string, open: number): string | undefined {
  const pairs: Record<string, string> = { "{": "}", "[": "]" };
  const stack: string[] = [];
  for (let i = open; i < source.length; i++) {
    const c = source[i]!;
    if (c === '"' || c === "'" || c === "`") {
      for (i++; i < source.length && source[i] !== c; i++)
        if (source[i] === "\\") i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      i = source.indexOf("*/", i + 2);
      if (i < 0) return undefined;
      i++;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === "}" || c === "]") {
      if (stack.pop() !== c) return undefined;
      if (stack.length === 0) return source.slice(open, i + 1);
    }
  }
  return undefined;
}

/** One string property of an object literal's text: `key: "value"` (adjacent literals joined by `+` are one value). */
function stringProp(objectText: string, key: string): string | undefined {
  const m = new RegExp(
    `(?:^|[\\s,{])${key}\\s*:\\s*((?:(?:"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\$]|\\\\.)*\`)\\s*\\+?\\s*)+)`,
  ).exec(objectText);
  if (!m) return undefined;
  const parts = m[1]!.match(
    /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\$]|\\.)*`/g,
  );
  if (!parts) return undefined;
  return parts.map((p) => p.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
}

/**
 * The `standard` declaration as a config's TEXT states it, for a file that cannot be loaded.
 * `undefined`: the config declares none. `{ error }`: it declares one this reader cannot
 * follow (a computed value), which the caller reports instead of guessing.
 */
export function extractStandardDeclaration(
  source: string,
): StandardDeclaration | { error: string } | undefined {
  const at = /(?:^|[\s,{])standard\s*:\s*\{/m.exec(source);
  if (!at) return undefined;
  const block = balanced(source, at.index + at[0].length - 1);
  if (!block) return { error: "its `standard` block does not close" };
  const exemptAt = /(?:^|[\s,{])exempt\s*:\s*\[/.exec(block);
  const exemptText = exemptAt
    ? balanced(block, exemptAt.index + exemptAt[0].length - 1)
    : undefined;
  if (exemptAt && !exemptText)
    return { error: "its `standard.exempt` list does not close" };
  const head = exemptText ? block.replace(exemptText, "[]") : block;
  // `own` and `values` are read from the block with their own lists blanked, like `exempt`.
  const ownAt = /(?:^|[\s,{])own\s*:\s*\[/.exec(head);
  const ownText = ownAt
    ? balanced(head, ownAt.index + ownAt[0].length - 1)
    : undefined;
  if (ownAt && !ownText)
    return { error: "its `standard.own` list does not close" };
  const valuesAt = /(?:^|[\s,{])values\s*:\s*\{/.exec(head);
  const valuesText = valuesAt
    ? balanced(head, valuesAt.index + valuesAt[0].length - 1)
    : undefined;
  if (valuesAt && !valuesText)
    return { error: "its `standard.values` block does not close" };
  const own: StandardOwn[] = [];
  if (ownText) {
    for (let i = 1; i < ownText.length - 1; i++) {
      if (ownText[i] !== "{") {
        if (/[\s,]/.test(ownText[i]!)) continue;
        return { error: "its `standard.own` list is not plain objects" };
      }
      const one = balanced(ownText, i);
      if (!one) return { error: "an `own` entry does not close" };
      const p = stringProp(one, "path");
      const reason = stringProp(one, "reason");
      if (!p || !reason)
        return { error: "an `own` entry's `path` or `reason` is not a string" };
      own.push({ path: p, reason });
      i += one.length - 1;
    }
  }
  const values: Record<string, string | boolean> = {};
  if (valuesText) {
    for (const m of valuesText
      .slice(1, -1)
      .matchAll(
        /(?:^|[\s,])([A-Za-z]+)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(true|false))/g,
      ))
      values[m[1]!] =
        m[4] !== undefined ? m[4] === "true" : (m[2] ?? m[3] ?? "");
  }
  const profile = stringProp(head, "profile");
  if (!profile) return { error: "its `standard.profile` is not a string" };
  const sourceDir = stringProp(head, "source");
  const version = /(?:^|[\s,{])version\s*:\s*(\d+)/.exec(head);
  const exempt: StandardExemption[] = [];
  if (exemptText) {
    for (let i = 1; i < exemptText.length - 1; i++) {
      if (exemptText[i] !== "{") {
        if (/[\s,]/.test(exemptText[i]!)) continue;
        if (exemptText.startsWith("//", i)) {
          i = exemptText.indexOf("\n", i);
          if (i < 0) break;
          continue;
        }
        return { error: "its `standard.exempt` list is not plain objects" };
      }
      const one = balanced(exemptText, i);
      if (!one) return { error: "an exemption does not close" };
      const p = stringProp(one, "path");
      const reason = stringProp(one, "reason");
      if (!p || !reason)
        return { error: "an exemption's `path` or `reason` is not a string" };
      const rule = stringProp(one, "rule");
      exempt.push({ path: p, reason, ...(rule ? { rule } : {}) });
      i += one.length - 1;
    }
  }
  return {
    profile,
    ...(sourceDir ? { source: sourceDir } : {}),
    ...(version ? { version: Number(version[1]) } : {}),
    ...(exempt.length ? { exempt } : {}),
    ...(own.length ? { own } : {}),
    ...(Object.keys(values).length ? { values } : {}),
  };
}

export interface RemoteTree {
  /** Every file path of the commit. */
  paths: string[];
  /** The listing was cut short by the host: the tree is too large to judge from it. */
  truncated: boolean;
}

/** The files and the truncation flag out of a git-trees answer. */
export function parseTree(text: string): RemoteTree {
  const j = JSON.parse(text) as {
    tree?: { path?: string; type?: string }[];
    truncated?: boolean;
  };
  return {
    paths: (j.tree ?? [])
      .filter((e) => e.type === "blob" && typeof e.path === "string")
      .map((e) => e.path!),
    truncated: j.truncated === true,
  };
}

/** The paths whose text a rule reads, out of a tree's listing. */
export function pathsToRead(
  paths: string[],
  standard: StandardDefinition,
): string[] {
  const want = new Set(["package.json", ".gitignore"]);
  if (standard.packageManager) want.add(standard.packageManager.workspaceFile);
  for (const m of standard.managed) want.add(m.path);
  for (const r of standard.rendered) want.add(r.path);
  for (const p of paths)
    if (
      /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p) ||
      /^\.github\/actions\/.+\/action\.ya?ml$/.test(p)
    )
      want.add(p);
  const unitFiles = new Set(["package.json", standard.unit.tsconfig]);
  for (const p of paths) {
    const seg = p.split("/");
    for (const u of standard.units) {
      const depth = u.dir.split("/").length;
      if (
        seg.length === depth + 2 &&
        seg.slice(0, depth).join("/") === u.dir &&
        unitFiles.has(seg[depth + 1]!)
      )
        want.add(p);
    }
  }
  return paths.filter((p) => want.has(p));
}

/**
 * `checkStandard` on a tree that is only a listing: `read` supplies the text of the files a
 * rule reads (`undefined` = could not be read: the file is laid down empty, and the rule that
 * needs it reports what it sees).
 */
export async function checkStandardRemote(opts: {
  tree: RemoteTree;
  standard: StandardDefinition;
  exempt?: StandardExemption[];
  values?: Readonly<Record<string, string | boolean>>;
  own?: readonly StandardOwn[];
  /** The `name` built-in of the templates: the repository's own name (a listing has no folder to take it from). */
  name?: string;
  read: (rel: string) => Promise<string | undefined>;
}): Promise<StandardReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "standard-remote-"));
  try {
    const texts = new Map<string, string>();
    await Promise.all(
      pathsToRead(opts.tree.paths, opts.standard).map(async (p) => {
        const t = await opts.read(p);
        if (t !== undefined) texts.set(p, t);
      }),
    );
    // A managed file is judged by its bytes: one that could not be read is left out of the
    // scratch folder (a missing managed file is no finding), never laid down empty.
    const managed = new Set(opts.standard.managed.map((m) => m.path));
    const rendered = new Set(opts.standard.rendered.map((m) => m.path));
    const unread = new Set<string>();
    for (const p of opts.tree.paths) {
      if (managed.has(p) && !texts.has(p)) continue;
      // The same for a rendered file: unread, it is neither matching nor missing.
      if (rendered.has(p) && !texts.has(p)) {
        unread.add(p);
        continue;
      }
      // A path that would leave the scratch folder is not one of this tree's files.
      const f = path.resolve(dir, p);
      if (!f.startsWith(dir + path.sep)) continue;
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, texts.get(p) ?? "");
    }
    // The HQ add-on reads the bytes of rules and skills, which a listing does not hold: it is
    // judged in the HQ's own checkout (`standard check`), never from here.
    const report = checkStandard({
      dir,
      standard: opts.standard,
      hq: false,
      ...(opts.exempt ? { exempt: opts.exempt } : {}),
      ...(opts.values ? { values: opts.values } : {}),
      ...(opts.own ? { own: opts.own } : {}),
      ...(opts.name ? { name: opts.name } : {}),
    });
    if (unread.size === 0) return report;
    const findings = report.findings.filter(
      (f) => !(f.rule === "rendered-file" && unread.has(f.path)),
    );
    return {
      ...report,
      findings,
      ok: !findings.some((f) => f.severity === "error"),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
