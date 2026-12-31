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

import { isObject } from "./values.ts";
import { MANIFEST_FILE } from "./config.ts";
import { ALLOW_FORM } from "./positive.ts";

const SPECIAL = new Set(".+^${}()|[]\\?");

/** An exception of the leak gate: one rule in one file, or one literal of a positive rule. */
export interface AllowEntry {
  rule: string;
  reason: string;
  path?: string;
  paths?: string[];
  value?: string;
  sha256?: string;
}

/** A file of the copy that is not text, with the bytes it was reviewed with. */
export interface BinaryEntry {
  path: string;
  sha256: string;
  reason: string;
}

/** The leak gate's settings (`config.ts` says what each is for). */
export interface GateSettings {
  shapes: "warn" | "error";
  allow: AllowEntry[];
  binaries?: BinaryEntry[];
  rewritten?: { token: string; reason: string }[];
}

/** An export manifest. */
export interface Manifest {
  version: 1;
  export: string[];
  exclude: string[];
  /** Why a test is left out; read by the test of the manifest only. */
  excludeReasons?: Record<string, string>;
  replace: Record<string, string>;
  add?: Record<string, string>;
  optional?: string[];
  declared?: { add?: Record<string, string> };
  rewrite?: { from: string; to: string; reason?: string }[];
  gate?: GateSettings;
  acknowledged?: { path?: string; paths?: string[]; reason: string }[];
}

/** What becomes of one tracked path, with the glob or the template that says so. */
export type Classified =
  | { action: "export" | "exclude"; rule: string }
  | { action: "replace"; template: string };

export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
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

/** A record of the manifest before it is checked: its keys, their values unknown. */
type Fields<T> = { [K in keyof T]?: unknown };

const isRelativePath = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && !v.startsWith("/") && !v.includes("..");

/** A reason written out, not a word. */
const isReason = (v: unknown) => typeof v === "string" && v.trim().length >= 10;

const ALLOW_SHAPE =
  "export manifest: gate.allow entries are { path, rule, reason }, one file and one rule each, with the reason written out";

/**
 * One `gate.allow` entry. A rule with no literal to name lifts one file (`path`). A positive rule
 * (`positive.ts`) lifts a literal, named by its `value` or by the `sha256` of it, in every file or in the
 * `path` / `paths` given; a digest rule may also lift a file. An entry that names no literal for a rule that
 * needs one would lift every address, id or key in a file, which is the broad exception this refuses.
 */
function checkAllowEntry(entry: unknown): void {
  const a: Fields<AllowEntry> = isObject(entry) ? entry : {};
  const bad = (why: string) =>
    new Error(`export manifest: gate.allow ${String(a.rule ?? "?")}: ${why}`);
  if (typeof a.rule !== "string" || !isReason(a.reason))
    throw new Error(ALLOW_SHAPE);
  const form = ALLOW_FORM[a.rule];
  const paths = a.paths ?? [];
  if (
    (a.path !== undefined && typeof a.path !== "string") ||
    !Array.isArray(paths) ||
    paths.some((p) => typeof p !== "string" || !p)
  )
    throw bad("path is a string and paths a list of strings");
  if (a.path !== undefined && paths.length)
    throw bad("give path or paths, not both");
  if (!form) {
    if (!a.path || paths.length) throw new Error(ALLOW_SHAPE);
    if (a.value !== undefined || a.sha256 !== undefined)
      throw bad("this rule lifts a file, not a literal");
    return;
  }
  const hasSha = a.sha256 !== undefined;
  if (
    hasSha &&
    (typeof a.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(a.sha256))
  )
    throw bad("sha256 is 64 lower-case hex digits");
  if (a.value !== undefined && (typeof a.value !== "string" || !a.value))
    throw bad("value is the literal");
  if (form === "value") {
    if (a.value === undefined || hasSha)
      throw bad("name the literal with value");
    return;
  }
  if (a.value !== undefined)
    throw bad("name the literal with its sha256, never the literal itself");
  if (form === "sha256" && !hasSha) throw bad("name the literal with sha256");
  if (form === "path-or-sha256" && !hasSha && a.path === undefined)
    throw bad("name a file with path, or a literal with its sha256");
}

/** Validates the manifest's shape; returns it. Throws a message naming the problem. */
export function parseManifest(input: unknown): Manifest {
  const fail = (why: string) => new Error(`export manifest: ${why}`);
  if (!input || typeof input !== "object") throw fail("not an object");
  const raw: Fields<Manifest> = input;
  if (raw.version !== 1) throw fail("version must be 1");
  const { export: exported, exclude } = raw;
  for (const [key, globs] of Object.entries({ export: exported, exclude }))
    if (!Array.isArray(globs) || !globs.every(isRelativePath))
      throw fail(`${key} must be an array of repository-relative globs`);
  if (!isObject(raw.replace))
    throw fail("replace must be an object of path -> template path");
  const replace = raw.replace;
  for (const [k, v] of Object.entries(replace))
    if (!isRelativePath(v))
      throw fail(`replace ${k} -> ${v} is not a repository-relative path`);
  const add = (raw.add ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(add))
    if (!isRelativePath(v) || k in replace)
      throw fail(`add ${k} needs a template path that is not also replaced`);
  if (raw.optional !== undefined) {
    const globs = new Set<unknown>([exported, exclude].flat());
    if (
      !Array.isArray(raw.optional) ||
      raw.optional.some((g) => typeof g !== "string" || !globs.has(g))
    )
      throw fail(
        "optional is a list of entries of export or exclude that a tree may not have a file for",
      );
  }
  if (raw.declared !== undefined) {
    if (!isObject(raw.declared)) throw fail("declared must be an object");
    for (const [k, v] of Object.entries(raw.declared.add ?? {})) {
      if (!isRelativePath(v))
        throw fail(
          `declared add ${k} -> ${v} is not a repository-relative path`,
        );
      if (!isRelativePath(k) || k in add)
        throw fail(
          `declared add ${k} is not a path of the copy, or is also an add`,
        );
    }
  }
  if (raw.gate !== undefined) {
    if (!isObject(raw.gate)) throw fail("gate must be an object");
    const { shapes, allow, rewritten }: Fields<GateSettings> = raw.gate;
    if (shapes !== "warn" && shapes !== "error")
      throw fail('gate.shapes is "warn" or "error"');
    if (!Array.isArray(allow)) throw new Error(ALLOW_SHAPE);
    allow.forEach(checkAllowEntry);
    if (
      rewritten !== undefined &&
      (!Array.isArray(rewritten) ||
        !rewritten.every(
          (e) =>
            isObject(e) &&
            typeof e.token === "string" &&
            e.token &&
            isReason(e.reason),
        ))
    )
      throw fail(
        "gate.rewritten entries are { token, reason }, with the reason written out",
      );
  }
  if (raw.acknowledged !== undefined) {
    const valid = (e: unknown) => {
      if (!isObject(e) || !isReason(e.reason)) return false;
      if (e.paths === undefined) return isRelativePath(e.path);
      return (
        e.path === undefined &&
        Array.isArray(e.paths) &&
        e.paths.length > 0 &&
        e.paths.every(isRelativePath)
      );
    };
    if (!Array.isArray(raw.acknowledged) || !raw.acknowledged.every(valid))
      throw fail(
        "acknowledged entries are { path, reason } or { paths, reason }: paths of the copy, or narrow globs, and the reason written out",
      );
  }
  return input as Manifest;
}

/**
 * Classifies every path. `manifestFile` is only what an error names (the default is this repository's own
 * manifest).
 */
export function classify(
  manifest: unknown,
  paths: readonly string[],
  manifestFile = MANIFEST_FILE,
): { entries: Map<string, Classified>; errors: string[]; stale: string[] } {
  const m = parseManifest(manifest);
  const exportRes = m.export.map((g) => ({ g, re: globToRegExp(g) }));
  const excludeRes = m.exclude.map((g) => ({ g, re: globToRegExp(g) }));
  const entries = new Map<string, Classified>();
  const errors: string[] = [];
  const hits = new Set<string>();
  for (const p of paths) {
    const template = Object.hasOwn(m.replace, p) ? m.replace[p] : undefined;
    const excl = excludeRes.filter((x) => x.re.test(p));
    const exp = exportRes.filter((x) => x.re.test(p));
    excl.forEach((x) => hits.add("exclude:" + x.g));
    exp.forEach((x) => hits.add("export:" + x.g));
    if (template !== undefined) {
      hits.add("replace:" + p);
      if (exp.length || excl.length)
        errors.push(
          `${p}: replaced AND matched by ${[...exp, ...excl].map((x) => x.g).join(", ")}; one answer only`,
        );
      entries.set(p, { action: "replace", template });
    } else if (excl[0]) {
      entries.set(p, { action: "exclude", rule: excl[0].g });
    } else if (exp[0]) {
      entries.set(p, { action: "export", rule: exp[0].g });
    } else {
      errors.push(
        `${p}: not classified; add it to export, exclude or replace in ${manifestFile}`,
      );
    }
  }
  const stale: string[] = [];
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
