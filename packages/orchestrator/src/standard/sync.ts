import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { REPLICA } from "../replica/replica.ts";
import { UNPINNED, renderTemplate, slugOf } from "../init/init.ts";
import { checkStandard, type StandardReport } from "./check.ts";
import { hqFolder, loadHqSet, syncHq } from "./hq.ts";
import { templatePath, type StandardLike } from "./load.ts";
import type { StandardExemption, StandardOwn } from "../index.ts";
import type { ReplicaDeclaration } from "../replicator/targets.ts";
import {
  activeRendered,
  renderEntry,
  resolveValues,
  type DeclaredValues,
} from "./render.ts";

/**
 * What a standard WRITES: `standard sync` (the files a repository starts with, created when
 * absent and never overwritten), `standard new` (a unit that already follows the contract) and
 * `standard adopt` (the plan for moving an existing tree onto the standard; it moves nothing).
 * Templates are data under the standard's own folder (the engine's `standards/`, or a set
 * of your own), filled with `%%name%%`.
 */
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** The TypeScript version the engine's own tree is built with: a new repository starts on it. */
function typescriptVersion(): string {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(
        path.resolve(
          import.meta.dirname,
          "..",
          "..",
          "..",
          "..",
          "package.json",
        ),
        "utf8",
      ),
    ) as { devDependencies?: Record<string, string> };
    return pkg.devDependencies?.typescript ?? "6.0.3";
  } catch {
    return "6.0.3";
  }
}

function template(standard: StandardLike, rel: string): string {
  return fs.readFileSync(templatePath(standard, rel), "utf8");
}

export interface SyncOptions {
  dir: string;
  standard: StandardLike;
  /** The package name written into the root `package.json` and README; default: the folder's name. */
  name?: string | undefined;
  /** The release commit the CI caller pins (40 hex characters); default: a placeholder `doctor` refuses. */
  ref?: string | undefined;
  release?: string | undefined;
  /** What the repository declares for the set's templates (`standard.values`). */
  values?: DeclaredValues | undefined;
  /** Paths the repository keeps itself (`standard.own`): never written. */
  own?: readonly StandardOwn[] | undefined;
  /** The config's `replicas`: with at least one, `replicas.yml` is rendered, one job per replica. */
  replicas?: readonly ReplicaDeclaration[] | undefined;
  /** Write the files. Without it, nothing is written and the result says what would be. */
  write: boolean;
}

export interface SyncResult {
  standard: { id: string; version: number };
  /** Created (or, without `write`, to be created). */
  created: string[];
  /** Already there: left exactly as they are. */
  kept: string[];
  /** Managed files that differed from the engine's copy: rewritten (or, without `write`, to be). */
  refreshed: string[];
  next: string[];
}

function standardValues(
  opts: Pick<SyncOptions, "dir" | "name" | "ref" | "release">,
): Record<string, string> {
  return {
    name: opts.name ?? slugOf(path.basename(path.resolve(opts.dir))),
    engineRepo: REPLICA.engineRepository,
    ref: opts.ref ?? UNPINNED,
    release: opts.release ?? (opts.ref ? "release" : "unpinned"),
    typescript: typescriptVersion(),
  };
}

export function standardSync(opts: SyncOptions): SyncResult {
  const dir = path.resolve(opts.dir);
  if (opts.ref !== undefined && !/^[0-9a-f]{40}$/.test(opts.ref))
    throw new Error(
      `--ref \`${opts.ref}\` is not a commit (40 hex characters): the caller workflow pins a release's commit, never a branch or a tag`,
    );
  const values = standardValues(opts);
  const pm = opts.standard.packageManager;
  if (pm) values.packageManager = `${pm.name}@${pm.version}`;
  // A tool the standard pins renders as `%%<name>%%` (a name of letters only), so a root
  // package.json template carries the one pin and never a copy of it.
  for (const t of opts.standard.tools)
    if (/^[A-Za-z]+$/.test(t.name)) values[t.name] = t.version;
  if (!KEBAB.test(values.name!))
    throw new Error(
      `--name \`${values.name}\` must be lowercase words joined by dashes`,
    );
  const created: string[] = [];
  const kept: string[] = [];
  // A repository with an HQ gets the HQ set for its `.hq/` folder on top of its profile's files.
  const hqDir = hqFolder(dir);
  const hq = hqDir ? loadHqSet() : undefined;
  for (const f of opts.standard.files) {
    const target = path.join(dir, f.path);
    if (fs.existsSync(target)) {
      kept.push(f.path);
      continue;
    }
    created.push(f.path);
    if (opts.write) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(
        target,
        renderTemplate(template(opts.standard, f.template), values),
        {
          flag: "wx",
        },
      );
    }
  }
  // The engine's own files are the one thing sync overwrites, and only where one already
  // exists and differs: a managed file is never added to a repository that does not hold it.
  const refreshed: string[] = [];
  for (const m of opts.standard.managed) {
    const target = path.join(dir, m.path);
    if (!fs.existsSync(target)) continue;
    const want = fs.readFileSync(templatePath(opts.standard, m.template));
    if (Buffer.compare(want, fs.readFileSync(target)) === 0) continue;
    refreshed.push(m.path);
    if (opts.write) fs.writeFileSync(target, want);
  }
  // The rendered tier: the set's templates filled with the repository's values. A file that is
  // missing is created and one that differs is rendered again; a path the repository owns is left alone.
  const own = new Set((opts.own ?? []).map((o) => o.path));
  let unpinned = false;
  if (opts.standard.rendered.length > 0) {
    const resolved = resolveValues(opts.standard, {
      dir,
      name: values.name,
      // `--ref` is the engine commit the pipelines pin, when the set asks for one and the config gives none.
      declared: {
        ...("engineRef" in (opts.standard.values ?? {}) && opts.ref
          ? { engineRef: opts.ref }
          : {}),
        ...opts.values,
      },
      builtins: values,
      lenient: true,
      replicas: opts.replicas,
    });
    if (resolved.problems.length > 0)
      throw new Error(resolved.problems.map((p) => p.message).join("; "));
    for (const entry of activeRendered(opts.standard, resolved.values)) {
      if (own.has(entry.path)) {
        kept.push(entry.path);
        continue;
      }
      const want = renderEntry(opts.standard, entry, resolved.values);
      if (want.text.includes(UNPINNED)) unpinned = true;
      const target = path.join(dir, entry.path);
      const exists = fs.existsSync(target);
      if (exists && fs.readFileSync(target, "utf8") === want.text) continue;
      (exists ? refreshed : created).push(entry.path);
      if (opts.write) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, want.text);
      }
    }
  }
  const next: string[] = [];
  if (unpinned)
    next.push(
      `pin the engine: set \`standard.values.engineRef\` in orchestrator.config.ts to the 40-character commit of the release you run, then run \`hq standard sync --write\` again`,
    );
  if (hq) {
    const h = syncHq({ dir: hqDir!, set: hq, write: opts.write });
    created.push(...h.created);
    kept.push(...h.kept);
    refreshed.push(...h.refreshed);
    next.push(...h.next);
  }
  if (kept.includes("package.json"))
    next.push(
      pm
        ? `package.json already existed and was kept: set its \`packageManager\` to ${pm.name}@${pm.version} and list ${opts.standard.root.workspaces.join(" and ")} in ${pm.workspaceFile} (\`hq standard check\` says what is missing)`
        : `package.json already existed and was kept: make sure its \`workspaces\` lists ${opts.standard.root.workspaces.join(" and ")} (\`hq standard check\` says which are missing)`,
    );
  if (pm)
    next.push(
      `run \`${pm.name} install\` and commit ${pm.lockfile} (the pipeline installs from it and nothing else)`,
    );
  next.push("run `hq standard check` to see what is left");
  return {
    standard: { id: opts.standard.id, version: opts.standard.version },
    created,
    kept,
    refreshed,
    next,
  };
}

export function renderSync(r: SyncResult, write: boolean): string {
  const lines = [`Standard ${r.standard.id} (version ${r.standard.version})`];
  for (const f of r.created)
    lines.push(`  ${write ? "wrote" : "would write"} ${f}`);
  for (const f of r.refreshed)
    lines.push(
      `  ${write ? "refreshed" : "would refresh"} ${f} (the engine's copy)`,
    );
  for (const f of r.kept) lines.push(`  kept  ${f} (already there)`);
  if (!r.created.length && !r.refreshed.length)
    lines.push("  nothing to write");
  else if (!write)
    lines.push("", "Dry run. Run again with --write to apply them.");
  lines.push("next:", ...r.next.map((n, i) => `  ${i + 1}. ${n}`));
  return lines.join("\n");
}

// ── a new unit ──────────────────────────────────────────────────────────────

export interface NewUnitOptions {
  dir: string;
  standard: StandardLike;
  kind: string;
  name: string;
  /** The release commit a unit's templates pin (a dependency on the engine repository); default: a placeholder `doctor` refuses. */
  ref?: string | undefined;
  release?: string | undefined;
}

export function standardNewUnit(opts: NewUnitOptions): string[] {
  const dir = path.resolve(opts.dir);
  const home = opts.standard.units.find((u) => u.kind === opts.kind);
  if (!home)
    throw new Error(
      `\`${opts.kind}\` is not a kind of unit in ${opts.standard.id} (${opts.standard.units.map((u) => u.kind).join(", ")})`,
    );
  if (!KEBAB.test(opts.name))
    throw new Error(
      `\`${opts.name}\` must be lowercase words joined by dashes (\`my-app\`)`,
    );
  const unitDir = path.join(dir, home.dir, opts.name);
  if (fs.existsSync(unitDir))
    throw new Error(
      `${path.join(home.dir, opts.name)} already exists; nothing was written`,
    );
  if (opts.ref !== undefined && !/^[0-9a-f]{40}$/.test(opts.ref))
    throw new Error(
      `--ref \`${opts.ref}\` is not a commit (40 hex characters): a unit pins a release's commit, never a branch or a tag`,
    );
  const rootBase = path.join(dir, opts.standard.unit.extends);
  // A unit's templates see the standard's values too (the engine repository, the
  // pinned commit): a set may make every new unit depend on a package of its own.
  const values = {
    ...standardValues({ dir, ref: opts.ref, release: opts.release }),
    unit: opts.name,
    extends: path.relative(unitDir, rootBase).split(path.sep).join("/"),
  };
  const written: string[] = [];
  for (const f of opts.standard.unitFiles) {
    const target = path.join(unitDir, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      renderTemplate(template(opts.standard, f.template), values),
      {
        flag: "wx",
      },
    );
    written.push(path.join(home.dir, opts.name, f.path));
  }
  return written;
}

// ── the plan for an existing tree ───────────────────────────────────────────

interface AdoptMove {
  from: string;
  /** Where it could go, by kind. */
  to: { kind: string; path: string }[];
  /** Files elsewhere in the repository that mention `from/`. */
  references: { files: number; sample: string[] } | null;
  why: string;
}

export interface AdoptPlan {
  standard: { id: string; version: number };
  /** Folders at the root that belong under a unit folder. */
  moves: AdoptMove[];
  /** Files `standard sync --write` would create. */
  create: string[];
  /** Everything else the check reports, which a person edits. */
  edits: { rule: string; path: string; fix: string }[];
  /** What the declaration would need to keep a path where it is. */
  exemptable: string[];
  report: StandardReport;
}

function referencesTo(dir: string, name: string): AdoptMove["references"] {
  try {
    const out = execFileSync(
      "git",
      ["-C", dir, "grep", "-l", "-F", "-e", `${name}/`, "--", `:!${name}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const files = out.split("\n").filter(Boolean);
    return { files: files.length, sample: files.slice(0, 5) };
  } catch (e) {
    // `git grep` exits 1 for "no match" and fails outside a repository.
    return (e as { status?: number }).status === 1
      ? { files: 0, sample: [] }
      : null;
  }
}

export function standardAdopt(opts: {
  dir: string;
  standard: StandardLike;
  exempt?: readonly StandardExemption[];
}): AdoptPlan {
  const dir = path.resolve(opts.dir);
  const report = checkStandard({
    dir,
    standard: opts.standard,
    ...(opts.exempt ? { exempt: opts.exempt } : {}),
  });
  const moves: AdoptMove[] = [];
  const edits: AdoptPlan["edits"] = [];
  const known = new Set(opts.standard.files.map((f) => f.path));
  const create: string[] = [];
  for (const f of report.findings) {
    if (f.rule === "unit-location" || f.rule === "root-folder") {
      moves.push({
        from: f.path,
        to: opts.standard.units.map((u) => ({
          kind: u.kind,
          path: `${u.dir}/${f.path}`,
        })),
        references: referencesTo(dir, f.path),
        why: f.message,
      });
    } else if (f.rule === "root-required" && known.has(f.path)) {
      create.push(f.path);
    } else if (f.rule === "root-required" && f.path === "CLAUDE.md") {
      create.push("CLAUDE.md");
    } else {
      edits.push({ rule: f.rule, path: f.path, fix: f.fix });
    }
  }
  return {
    standard: report.standard,
    moves,
    create,
    edits,
    exemptable: moves.map((m) => m.from),
    report,
  };
}

export function renderAdopt(p: AdoptPlan): string {
  const lines = [
    `Plan to bring this tree to ${p.standard.id} (version ${p.standard.version}). Nothing was changed.`,
  ];
  if (p.create.length)
    lines.push(
      "",
      "Files to add (`hq standard sync --write` creates them, never overwriting):",
      ...p.create.map((f) => `  ${f}`),
    );
  if (p.moves.length) {
    lines.push("", "Folders to move (choose where each belongs):");
    for (const m of p.moves) {
      lines.push(`  ${m.from}/`);
      for (const t of m.to)
        lines.push(`    git mv ${m.from} ${t.path}   # a ${t.kind}`);
      lines.push(
        m.references === null
          ? "    references: not a git repository, search for the path by hand"
          : `    ${m.references.files} other file${m.references.files === 1 ? "" : "s"} mention ${m.from}/${m.references.sample.length ? `, for example ${m.references.sample.join(", ")}` : ""}`,
      );
    }
    lines.push(
      "",
      "A folder that cannot move yet stays where it is when the declaration exempts it with a reason (`standard.exempt` in orchestrator.config.ts).",
    );
  }
  if (p.edits.length) {
    lines.push("", "Edits:");
    for (const e of p.edits) lines.push(`  [${e.rule}] ${e.path}: ${e.fix}`);
  }
  if (!p.create.length && !p.moves.length && !p.edits.length)
    lines.push("", "Nothing to do: the tree follows the standard.");
  return lines.join("\n");
}
