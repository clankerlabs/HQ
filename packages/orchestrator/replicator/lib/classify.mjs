// The export manifest's reader: which tracked files a public copy carries, which it leaves out and
// which it replaces with a template. Plain Node, no dependency; the exporter and the guard test
// both read replicas/hq.json through this module.
//
// Glob syntax (deliberately small): `**` matches any number of path segments, `*` one segment's
// characters, anything else is literal. A path is claimed by:
//   - `replace`: an exact key (its template is written instead of the file);
//   - `exclude`: a glob that carves it out, even where an `export` glob also matches;
//   - `export`: a glob that carries it.
// `declared.add` lists files the copy carries only where its target declares its deployment values
// (the release and infrastructure workflows of a copy that publishes a site); they are not tracked files,
// so nothing classifies them.
// A claimed path with no claim is an error (a new file nobody classified); a `replace` key matched
// by `export` or `exclude` is an error (two answers); an entry matching no tracked file is stale, unless the
// manifest lists it in `optional`: a file only some trees have (the release workflow of a copy that deploys
// is there when it declares its deployment) is named once and is no error where it is absent.

import { MANIFEST_FILE } from "./config.mjs";
import { ALLOW_FORM } from "./positive.mjs";

const SPECIAL = new Set(".+^${}()|[]\\?");

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (SPECIAL.has(c)) {
      re += "\\" + c;
    } else {
      re += c;
    }
  }
  return new RegExp("^" + re + "$");
}

/**
 * One `gate.allow` entry. The older rules lift one file and one rule (`path`). A positive rule
 * (`positive.mjs`) lifts a literal, named by its `value` or by the `sha256` of it, in every file or in the
 * `path` / `paths` given; a digest rule may also lift a file. An entry that names no literal for a rule that
 * needs one would lift every address, id or key in a file, which is the broad exception this refuses.
 */
function checkAllowEntry(a) {
  const form = ALLOW_FORM[a?.rule];
  const bad = (why) =>
    new Error(`export manifest: gate.allow ${a?.rule ?? "?"}: ${why}`);
  if (
    !a ||
    typeof a.rule !== "string" ||
    typeof a.reason !== "string" ||
    a.reason.trim().length < 10
  )
    throw new Error(
      "export manifest: gate.allow entries are { path, rule, reason }, one file and one rule each, with the reason written out",
    );
  const paths = a.paths === undefined ? [] : a.paths;
  if (
    (a.path !== undefined && typeof a.path !== "string") ||
    !Array.isArray(paths) ||
    paths.some((p) => typeof p !== "string" || !p)
  )
    throw bad("path is a string and paths a list of strings");
  if (a.path !== undefined && paths.length)
    throw bad("give path or paths, not both");
  if (!form) {
    if (typeof a.path !== "string" || !a.path || paths.length)
      throw new Error(
        "export manifest: gate.allow entries are { path, rule, reason }, one file and one rule each, with the reason written out",
      );
    if (a.value !== undefined || a.sha256 !== undefined)
      throw bad("this rule lifts a file, not a literal");
    return;
  }
  const hasSha = typeof a.sha256 === "string";
  if (a.sha256 !== undefined && (!hasSha || !/^[0-9a-f]{64}$/.test(a.sha256)))
    throw bad("sha256 is 64 lower-case hex digits");
  if (a.value !== undefined && (typeof a.value !== "string" || !a.value))
    throw bad("value is the literal");
  if (form === "value") {
    if (typeof a.value !== "string" || hasSha)
      throw bad("name the literal with value");
  } else {
    if (a.value !== undefined)
      throw bad("name the literal with its sha256, never the literal itself");
    if (form === "sha256" && !hasSha) throw bad("name the literal with sha256");
    if (form === "path-or-sha256" && !hasSha && typeof a.path !== "string")
      throw bad("name a file with path, or a literal with its sha256");
  }
}

/** Validates the manifest's shape; returns it. Throws a message naming the problem. */
export function parseManifest(raw) {
  if (!raw || typeof raw !== "object")
    throw new Error("export manifest: not an object");
  if (raw.version !== 1) throw new Error("export manifest: version must be 1");
  for (const key of ["export", "exclude"]) {
    if (
      !Array.isArray(raw[key]) ||
      raw[key].some(
        (g) =>
          typeof g !== "string" || !g || g.startsWith("/") || g.includes(".."),
      )
    )
      throw new Error(
        `export manifest: ${key} must be an array of repository-relative globs`,
      );
  }
  if (
    !raw.replace ||
    typeof raw.replace !== "object" ||
    Array.isArray(raw.replace)
  )
    throw new Error(
      "export manifest: replace must be an object of path -> template path",
    );
  for (const [k, v] of Object.entries(raw.replace)) {
    if (typeof v !== "string" || !v || v.startsWith("/") || v.includes(".."))
      throw new Error(
        `export manifest: replace ${k} -> ${v} is not a repository-relative path`,
      );
  }
  for (const [k, v] of Object.entries(raw.add ?? {})) {
    if (
      typeof v !== "string" ||
      !v ||
      v.startsWith("/") ||
      v.includes("..") ||
      k in (raw.replace ?? {})
    )
      throw new Error(
        `export manifest: add ${k} needs a template path that is not also replaced`,
      );
  }
  if (raw.optional !== undefined) {
    const entries = new Set([...raw.export, ...raw.exclude]);
    if (
      !Array.isArray(raw.optional) ||
      raw.optional.some((g) => typeof g !== "string" || !entries.has(g))
    )
      throw new Error(
        "export manifest: optional is a list of entries of export or exclude that a tree may not have a file for",
      );
  }
  if (raw.declared !== undefined) {
    const d = raw.declared;
    if (!d || typeof d !== "object" || Array.isArray(d))
      throw new Error("export manifest: declared must be an object");
    for (const [k, v] of Object.entries(d.add ?? {})) {
      if (typeof v !== "string" || !v || v.startsWith("/") || v.includes(".."))
        throw new Error(
          `export manifest: declared add ${k} -> ${v} is not a repository-relative path`,
        );
      if (k.startsWith("/") || k.includes("..") || k in (raw.add ?? {}))
        throw new Error(
          `export manifest: declared add ${k} is not a path of the copy, or is also an add`,
        );
    }
  }
  if (raw.gate !== undefined) {
    const g = raw.gate;
    if (!g || typeof g !== "object" || Array.isArray(g))
      throw new Error("export manifest: gate must be an object");
    if (g.shapes !== "warn" && g.shapes !== "error")
      throw new Error('export manifest: gate.shapes is "warn" or "error"');
    if (!Array.isArray(g.allow))
      throw new Error(
        "export manifest: gate.allow entries are { path, rule, reason }, one file and one rule each, with the reason written out",
      );
    for (const a of g.allow) checkAllowEntry(a);
    const reviewed = (key, shape) => {
      if (g[key] === undefined) return;
      if (
        !Array.isArray(g[key]) ||
        g[key].some(
          (e) =>
            !e ||
            typeof e[shape] !== "string" ||
            !e[shape] ||
            typeof e.reason !== "string" ||
            e.reason.trim().length < 10,
        )
      )
        throw new Error(
          `export manifest: gate.${key} entries are { ${shape}, reason }, with the reason written out`,
        );
    };
    reviewed("rewritten", "token");
  }
  if (raw.acknowledged !== undefined) {
    const list = raw.acknowledged;
    const patterns = (e) =>
      typeof e?.path === "string" && e.paths === undefined
        ? [e.path]
        : Array.isArray(e?.paths) && e.path === undefined && e.paths.length
          ? e.paths
          : null;
    if (
      !Array.isArray(list) ||
      list.some((e) => {
        const ps = patterns(e);
        return (
          !ps ||
          ps.some(
            (g) =>
              typeof g !== "string" ||
              !g ||
              g.startsWith("/") ||
              g.includes(".."),
          ) ||
          typeof e.reason !== "string" ||
          e.reason.trim().length < 10
        );
      })
    )
      throw new Error(
        "export manifest: acknowledged entries are { path, reason } or { paths, reason }: paths of the copy, or narrow globs, and the reason written out",
      );
  }
  return raw;
}

/**
 * Classifies every path. Returns { entries: Map<path, {action, rule?, template?}>, errors: string[],
 * stale: string[] }. action is "export" | "exclude" | "replace". `manifestFile` is only what an error
 * names (the default is this repository's own manifest).
 */
export function classify(manifest, paths, manifestFile = MANIFEST_FILE) {
  const m = parseManifest(manifest);
  const exportRes = m.export.map((g) => ({ g, re: globToRegExp(g) }));
  const excludeRes = m.exclude.map((g) => ({ g, re: globToRegExp(g) }));
  const entries = new Map();
  const errors = [];
  const hits = new Set();
  for (const p of paths) {
    const replaced = Object.prototype.hasOwnProperty.call(m.replace, p);
    const excl = excludeRes.filter((x) => x.re.test(p));
    const exp = exportRes.filter((x) => x.re.test(p));
    excl.forEach((x) => hits.add("exclude:" + x.g));
    exp.forEach((x) => hits.add("export:" + x.g));
    if (replaced) {
      hits.add("replace:" + p);
      if (exp.length || excl.length)
        errors.push(
          `${p}: replaced AND matched by ${[...exp, ...excl].map((x) => x.g).join(", ")}; one answer only`,
        );
      entries.set(p, { action: "replace", template: m.replace[p] });
    } else if (excl.length) {
      entries.set(p, { action: "exclude", rule: excl[0].g });
    } else if (exp.length) {
      entries.set(p, { action: "export", rule: exp[0].g });
    } else {
      errors.push(
        `${p}: not classified; add it to export, exclude or replace in ${manifestFile}`,
      );
    }
  }
  const stale = [];
  const optional = new Set(m.optional ?? []);
  for (const g of m.exclude)
    if (!hits.has("exclude:" + g) && !optional.has(g))
      stale.push(`exclude ${g}`);
  for (const g of m.export)
    if (!hits.has("export:" + g) && !optional.has(g)) stale.push(`export ${g}`);
  for (const k of Object.keys(m.replace))
    if (!hits.has("replace:" + k)) stale.push(`replace ${k}`);
  return { entries, errors, stale };
}
