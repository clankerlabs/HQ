import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { REPLICA, replicaRoot } from "../replica/replica.ts";
import {
  RULE_IDS,
  STANDARD_ID,
  StandardDefinition,
  StandardOverlay,
} from "../schema/standard.ts";

/** Where the engine ships its standards (data, like the `init` templates). */
export const STANDARDS_DIR = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "standards",
);

/**
 * A standard as loaded: the definition plus the folder its templates are read from. A
 * template path is relative to that folder; one a merged base contributed is already
 * absolute (`templatePath` reads either).
 */
export interface LoadedStandard extends StandardDefinition {
  dir: string;
}

/** What the readers of templates accept: a loaded standard, or a bare definition (the engine's folder then). */
export type StandardLike = StandardDefinition & { dir?: string };

/**
 * The folders a standard is looked for in, first match wins: the caller's own (a repository's
 * `standard.source`, `--standards`, `ORCHESTRATOR_STANDARDS_DIR`), then the sets this
 * replica names (`replica.json` `standardSets`), then the engine's own.
 */
export function standardSearchDirs(first: readonly string[] = []): string[] {
  const dirs = [
    ...first.map((d) => path.resolve(d)),
    ...REPLICA.standardSets.map((d) => path.resolve(replicaRoot(), d)),
    STANDARDS_DIR,
  ];
  return [...new Set(dirs)];
}

function asDirs(dirs: string | readonly string[] | undefined): string[] {
  if (dirs === undefined) return standardSearchDirs();
  return typeof dirs === "string" ? [dirs] : [...dirs];
}

/** Every standard the folders hold, by id, each once. */
export function listStandards(
  dirs: string | readonly string[] = standardSearchDirs(),
): string[] {
  const ids = new Set<string>();
  for (const dir of asDirs(dirs)) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir))
      if (f.endsWith(".json")) ids.add(f.slice(0, -".json".length));
  }
  return [...ids].sort();
}

/** Where a template of `standard` is: its own folder, unless a merged base already made the path absolute. */
export function templatePath(standard: StandardLike, template: string): string {
  return path.isAbsolute(template)
    ? template
    : path.join(standard.dir ?? STANDARDS_DIR, template);
}

function issues(e: z.ZodError): string {
  return e.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
}

function find(
  id: string,
  dirs: string[],
): { file: string; dir: string } | undefined {
  for (const dir of dirs) {
    const file = path.join(dir, `${id}.json`);
    if (fs.existsSync(file)) return { file, dir };
  }
  return undefined;
}

/** Keyed lists merge by key: the overlay's entry replaces the base's of the same key, a new one is appended. */
function mergeBy<T>(
  base: readonly T[],
  over: readonly T[] | undefined,
  key: (t: T) => string,
): T[] {
  if (!over) return [...base];
  const out = [...base];
  for (const o of over) {
    const i = out.findIndex((b) => key(b) === key(o));
    if (i >= 0) out[i] = o;
    else out.push(o);
  }
  return out;
}

function union<T>(base: readonly T[], over: readonly T[] | undefined): T[] {
  return [...new Set([...base, ...(over ?? [])])];
}

/** The base's template paths made absolute against its own folder, so the merged standard reads them from there. */
function absoluteTemplates<T extends { template: string }>(
  entries: readonly T[],
  standard: StandardLike,
): T[] {
  return entries.map((e) => ({
    ...e,
    template: templatePath(standard, e.template),
  }));
}

/** `over` laid over `base`: lists added to (same `path` or `dir` replaces), scalars and `rules` overridden, `packageManager` replaced whole. */
function mergeStandard(
  base: LoadedStandard,
  over: StandardOverlay,
): StandardDefinition {
  const b = {
    ...base,
    files: absoluteTemplates(base.files, base),
    managed: absoluteTemplates(base.managed, base),
    rendered: absoluteTemplates(base.rendered, base),
    unitFiles: absoluteTemplates(base.unitFiles, base),
  };
  const requiredKey = (r: StandardDefinition["root"]["required"][number]) =>
    "path" in r ? r.path : r.anyOf.join("|");
  const pm = over.packageManager ?? b.packageManager;
  return {
    id: over.id,
    version: over.version,
    summary: over.summary ?? b.summary,
    root: {
      required: mergeBy(b.root.required, over.root?.required, requiredKey),
      gitignore: union(b.root.gitignore, over.root?.gitignore),
      workspaces: union(b.root.workspaces, over.root?.workspaces),
    },
    ...(pm ? { packageManager: pm } : {}),
    units: mergeBy(b.units, over.units, (u) => u.dir),
    unit: {
      required: union(b.unit.required, over.unit?.required),
      tsconfig: over.unit?.tsconfig ?? b.unit.tsconfig,
      extends: over.unit?.extends ?? b.unit.extends,
    },
    files: mergeBy(b.files, over.files, (f) => f.path),
    managed: mergeBy(b.managed, over.managed, (f) => f.path),
    rendered: mergeBy(b.rendered, over.rendered, (f) => f.path),
    init: {
      ...Object.fromEntries(
        Object.entries(b.init).map(([k, v]) => [k, templatePath(base, v)]),
      ),
      ...over.init,
    },
    values: { ...b.values, ...over.values },
    secretsAllowed: union(b.secretsAllowed, over.secretsAllowed),
    conventions: { ...b.conventions, ...over.conventions },
    unitFiles: mergeBy(b.unitFiles, over.unitFiles, (f) => f.path),
    tools: mergeBy(b.tools, over.tools, (t) => t.name),
    toolDirs: union(b.toolDirs, over.toolDirs),
    nonUnitDirs: union(b.nonUnitDirs, over.nonUnitDirs),
    rules: { ...b.rules, ...over.rules },
  };
}

function resolve(id: string, dirs: string[], chain: string[]): LoadedStandard {
  const found = STANDARD_ID.test(id) ? find(id, dirs) : undefined;
  if (!found)
    throw new Error(
      `no standard named \`${id}\` (${chain.length ? `extended by ${chain[chain.length - 1]}; ` : ""}available: ${listStandards(dirs).join(", ") || "none"})`,
    );
  const raw = JSON.parse(fs.readFileSync(found.file, "utf8")) as unknown;
  const extendsId =
    raw && typeof raw === "object" && "extends" in raw
      ? (raw as { extends: unknown }).extends
      : undefined;
  let data: StandardDefinition;
  if (extendsId !== undefined) {
    const over = StandardOverlay.safeParse(raw);
    if (!over.success)
      throw new Error(`standard ${id} is invalid: ${issues(over.error)}`);
    if (over.data.id !== id)
      throw new Error(`standard file ${id}.json says id \`${over.data.id}\``);
    if (chain.includes(id) || over.data.extends === id)
      throw new Error(
        `standard ${id} extends itself (${[...chain, id, over.data.extends].join(" -> ")})`,
      );
    const base = resolve(over.data.extends, dirs, [...chain, id]);
    data = mergeStandard(base, over.data);
  } else {
    const parsed = StandardDefinition.safeParse(raw);
    if (!parsed.success)
      throw new Error(`standard ${id} is invalid: ${issues(parsed.error)}`);
    if (parsed.data.id !== id)
      throw new Error(`standard file ${id}.json says id \`${parsed.data.id}\``);
    data = parsed.data;
  }
  const missing = RULE_IDS.filter((r) => !(r in data.rules));
  if (missing.length)
    throw new Error(
      `standard ${id} sets no severity for: ${missing.join(", ")}`,
    );
  return { ...data, dir: found.dir };
}

/**
 * The standard `id`, found in `dirs` (default: the search order above) and, when it
 * `extends` another, merged over that one.
 */
export function loadStandard(
  id: string,
  dirs?: string | readonly string[],
): LoadedStandard {
  return resolve(id, asDirs(dirs), []);
}
