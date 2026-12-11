import * as fs from "node:fs";
import * as path from "node:path";
import type { StandardExemption, StandardOwn } from "../index.js";
import type { ReplicaDeclaration } from "../replicator-config.js";
import { parse as parseYaml } from "yaml";
import { parseJsonc } from "../devcontainer/jsonc.js";
import type { FindingRule, RuleId } from "../schema/standard.js";
import { checkHq, hqFolder } from "./hq.js";
import { templatePath, type StandardLike } from "./load.js";
import { checkWorkflows } from "./workflow-rules.js";
import {
  activeRendered,
  firstDifference,
  renderEntry,
  resolveValues,
  type DeclaredValues,
} from "./render.js";

/**
 * `orchestrator standard check`: does a repository's tree follow a standard? Read-only,
 * offline, no git. What the standard SAYS is data (`standards/<id>.json`); this file is
 * the logic that reads a directory against it. Every finding names the rule, the path
 * and what to do; a path the repository's declaration exempts is reported as exempt with
 * its reason, and an exemption that excuses nothing is itself a finding, so the list
 * cannot rot.
 */
export interface StandardFinding {
  rule: FindingRule;
  severity: "error" | "warn";
  /** From the repository's root. */
  path: string;
  message: string;
  fix: string;
}

interface ExemptedFinding extends StandardFinding {
  reason: string;
}

export interface StandardReport {
  standard: { id: string; version: number };
  findings: StandardFinding[];
  exempted: ExemptedFinding[];
  /** Files the set renders: how many there are and how many are their render byte for byte (absent when the set renders none). */
  rendered?: { total: number; matching: number };
  /** The paths the repository took over (`standard.own`), each with its reason (absent when none). */
  own?: StandardOwn[];
  /** No finding of severity `error`. */
  ok: boolean;
  /** Present under `--strict`: the warnings counted as failures. */
  strict?: { warnings: number };
}

export interface StandardCheckOptions {
  dir: string;
  standard: StandardLike;
  exempt?: readonly StandardExemption[];
  /** What the repository declares for the set's templates (`standard.values`). */
  values?: DeclaredValues;
  /** Files the repository keeps itself instead of rendering them (`standard.own`). */
  own?: readonly StandardOwn[];
  /** The `name` built-in of the templates; default: the folder's slug. */
  name?: string;
  /** The config's `replicas`: with at least one, the set's `replicas.yml` is part of the render. */
  replicas?: readonly ReplicaDeclaration[];
  /**
   * The HQ add-on (`hq-skills`, `standard/hq.ts`) runs when the root holds the fleet
   * file. `false` leaves it out: a tree that is only a listing has no skill bytes to judge.
   */
  hq?: boolean;
}

const SKIP = new Set(["node_modules", "dist", "build", "coverage"]);
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Folders directly under `dir`. Dot-folders and `node_modules` (installed tooling, never part
 * of the layout) are left out; every other folder is checked, build output included.
 */
function childDirs(dir: string): string[] {
  if (!isDir(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (e) =>
        e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules",
    )
    .map((e) => e.name)
    .sort();
}

function hasTypeScript(dir: string, depth = 0): boolean {
  if (depth > 6 || !isDir(dir)) return false;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    if (e.isDirectory()) {
      if (hasTypeScript(path.join(dir, e.name), depth + 1)) return true;
    } else if (/\.(ts|tsx|mts|cts)$/.test(e.name) && !e.name.endsWith(".d.ts"))
      return true;
  }
  return false;
}

/** True when `exempt` covers `p`: the path itself, anything under it, or `dir/*`. */
function covers(exempt: string, p: string): boolean {
  const e = exempt.replace(/\/\*$/, "").replace(/\/+$/, "");
  return p === e || p.startsWith(`${e}/`);
}

/** Lockfiles a standalone unit may carry instead of being a workspace member. */
const LOCKFILES = [
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

/** The `packageManager` field of a `package.json` (an unreadable file has none). */
function packageManagerField(file: string): unknown {
  try {
    return (
      JSON.parse(fs.readFileSync(file, "utf8")) as { packageManager?: unknown }
    ).packageManager;
  } catch {
    return undefined;
  }
}

/** Whether a `package.json` pins an exact version of the package manager `name`. */
function pinsPackageManager(file: string, name: string): boolean {
  const field = packageManagerField(file);
  return (
    typeof field === "string" &&
    new RegExp(`^${name}@\\d+\\.\\d+\\.\\d+`).test(field)
  );
}

/** The dependency names a `package.json` declares (an unreadable file declares none). */
function declaredDependencies(file: string): string[] {
  try {
    const pkg = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    return [
      "dependencies",
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
    ].flatMap((k) => {
      const v = pkg[k];
      return v && typeof v === "object" ? Object.keys(v) : [];
    });
  } catch {
    return [];
  }
}

export function checkStandard(opts: StandardCheckOptions): StandardReport {
  const { dir, standard: std } = opts;
  const raw: StandardFinding[] = [];
  const add = (rule: RuleId, p: string, message: string, fix: string) =>
    raw.push({ rule, severity: std.rules[rule], path: p, message, fix });
  const at = (...segments: string[]) => path.join(dir, ...segments);
  const has = (rel: string) => fs.existsSync(at(rel));

  // root-required
  for (const req of std.root.required) {
    if ("path" in req) {
      if (!has(req.path))
        add(
          "root-required",
          req.path,
          `the root has no ${req.path} (${req.why})`,
          `add ${req.path}`,
        );
    } else if (!req.anyOf.some(has)) {
      add(
        "root-required",
        req.anyOf[0]!,
        `the root has none of ${req.anyOf.join(", ")} (${req.why})`,
        `add ${req.anyOf[0]}`,
      );
    }
  }

  // root-gitignore
  if (has(".gitignore")) {
    const lines = new Set(
      fs
        .readFileSync(at(".gitignore"), "utf8")
        .split("\n")
        .map((l) => l.trim().replace(/^\//, "").replace(/\/$/, ""))
        .filter((l) => l && !l.startsWith("#")),
    );
    for (const entry of std.root.gitignore)
      if (!lines.has(entry))
        add(
          "root-gitignore",
          ".gitignore",
          `.gitignore does not list ${entry}`,
          `add \`${entry}\` to .gitignore`,
        );
  }

  // managed-file: a file the engine owns is the engine's bytes, or it is not the file the
  // pipeline thinks it runs. Absent is fine (nobody asked for it); present and different is not.
  for (const m of std.managed) {
    if (!has(m.path)) continue;
    const want = fs.readFileSync(templatePath(std, m.template));
    const have = fs.readFileSync(at(m.path));
    if (Buffer.compare(want, have) !== 0)
      add(
        "managed-file",
        m.path,
        `${m.path} is not the engine's copy (${m.why})`,
        "run `orchestrator standard sync --write`, which refreshes it, and commit the result",
      );
  }

  // dev-tools: the tools the standard names are pinned exactly, run by a root script, and
  // configured where the standard says. The pin is the standard's; the configuration is the repository's.
  if (std.tools.length > 0 && has("package.json")) {
    let pkg: {
      scripts?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
      dependencies?: Record<string, unknown>;
    } = {};
    try {
      pkg = JSON.parse(fs.readFileSync(at("package.json"), "utf8"));
    } catch {
      /* an unreadable root is reported by the rules above */
    }
    for (const t of std.tools) {
      const pinned =
        pkg.devDependencies?.[t.name] ?? pkg.dependencies?.[t.name];
      if (pinned !== t.version)
        add(
          "dev-tools",
          "package.json",
          typeof pinned === "string"
            ? `${t.name} is \`${pinned}\`, the standard pins ${t.version} (${t.why})`
            : `${t.name} is not a root devDependency; the standard pins ${t.version} (${t.why})`,
          `run \`${std.packageManager?.name ?? "pnpm"} add --save-exact -D -w ${t.name}@${t.version}\``,
        );
      if (t.script && typeof pkg.scripts?.[t.script] !== "string")
        add(
          "dev-tools",
          "package.json",
          `the root defines no \`${t.script}\` script, which runs ${t.name}`,
          `add a \`${t.script}\` script to the root package.json (\`orchestrator standard sync\` shows the standard's root file)`,
        );
      if (t.config && !has(t.config))
        add(
          "dev-tools",
          t.config,
          `${t.config} is missing: it configures ${t.name}`,
          "run `orchestrator standard sync --write`, which creates it, and commit the result",
        );
    }
  }

  // package-manager: ONE package manager, pinned, and no other manager's lockfile anywhere.
  const pm = std.packageManager;
  if (pm && has("package.json")) {
    const field = packageManagerField(at("package.json"));
    if (!pinsPackageManager(at("package.json"), pm.name))
      add(
        "package-manager",
        "package.json",
        typeof field === "string"
          ? `package.json \`packageManager\` is \`${field}\`, not an exact ${pm.name} version`
          : `package.json declares no \`packageManager\`: nothing says which package manager, or which version of it, installs this repository`,
        `set \`packageManager\` to \`${pm.name}@${pm.version}\` (or a later exact version)`,
      );
    if (
      declaredDependencies(at("package.json")).length > 0 &&
      !has(pm.lockfile)
    )
      add(
        "package-manager",
        pm.lockfile,
        `the root declares dependencies but has no ${pm.lockfile}`,
        `run \`${pm.name} install\` and commit ${pm.lockfile}`,
      );
    const places = [
      "",
      ...std.units.flatMap((u) =>
        childDirs(at(u.dir)).map((n) => `${u.dir}/${n}/`),
      ),
    ];
    for (const place of places)
      for (const other of pm.forbidden)
        if (has(`${place}${other}`))
          add(
            "package-manager",
            `${place}${other}`,
            `${place}${other} is another package manager's lockfile; this repository installs with ${pm.name} (${pm.lockfile})`,
            `convert it (\`${pm.name} import\` reads it) and delete ${place}${other}`,
          );
  }

  // workspaces: every dependency a unit declares is installed by one lockfile. The unit is a
  // workspace member (the root's lockfile), a standalone package (its own lockfile), or it
  // declares nothing the root package.json does not declare too (the root's lockfile again).
  if (has("package.json")) {
    let declared: string[] = [];
    const rootDeps = new Set(declaredDependencies(at("package.json")));
    // Where the member list lives: the package manager's workspace file, or (a standard
    // that names no package manager) package.json's `workspaces`.
    const listFile = pm ? pm.workspaceFile : "package.json";
    const listName = pm ? pm.workspaceFile : "package.json `workspaces`";
    try {
      if (pm) {
        if (has(pm.workspaceFile)) {
          const doc = parseYaml(
            fs.readFileSync(at(pm.workspaceFile), "utf8"),
          ) as { packages?: unknown } | null;
          declared = Array.isArray(doc?.packages)
            ? doc.packages.filter((x): x is string => typeof x === "string")
            : [];
        }
      } else {
        const pkg = JSON.parse(fs.readFileSync(at("package.json"), "utf8")) as {
          workspaces?: string[] | { packages?: string[] };
        };
        declared = Array.isArray(pkg.workspaces)
          ? pkg.workspaces
          : (pkg.workspaces?.packages ?? []);
      }
    } catch {
      add(
        "workspaces",
        listFile,
        `${listFile} could not be read as ${pm ? "YAML" : "JSON"}`,
        `fix ${listFile}`,
      );
    }
    const member = (rel: string): boolean => {
      const hit = (pattern: string) =>
        pattern.replace(/^\.\//, "").replace(/\/$/, "") === rel ||
        (pattern.endsWith("/*") &&
          path.posix.dirname(rel) ===
            pattern.replace(/^\.\//, "").slice(0, -2));
      const denied = declared
        .filter((d) => d.startsWith("!"))
        .some((d) => hit(d.slice(1)));
      return !denied && declared.filter((d) => !d.startsWith("!")).some(hit);
    };
    for (const pattern of std.root.workspaces) {
      const unitDir = pattern.replace(/\/\*$/, "");
      for (const name of childDirs(at(unitDir))) {
        const rel = `${unitDir}/${name}`;
        if (member(rel)) continue;
        if (pm) {
          // A standalone unit is a workspace root of its own. With the lockfile alone,
          // an install run inside it installs the ROOT workspace and never reads it.
          if (has(`${rel}/${pm.lockfile}`)) {
            // It is installed on its own (an image build copies only its files), so
            // it pins the package manager itself.
            if (!pinsPackageManager(at(`${rel}/package.json`), pm.name))
              add(
                "package-manager",
                `${rel}/package.json`,
                `${rel} is installed on its own (it has its own ${pm.lockfile}) but its package.json pins no exact ${pm.name} in \`packageManager\``,
                `set \`packageManager\` in ${rel}/package.json to the root's value`,
              );
            if (!has(`${rel}/${pm.workspaceFile}`))
              add(
                "workspaces",
                rel,
                `${rel} carries its own ${pm.lockfile} but no ${pm.workspaceFile}: \`${pm.name} install\` run there installs the root workspace instead, and the unit's lockfile is never read`,
                `add ${rel}/${pm.workspaceFile} (\`packages: []\`), or list ${pattern} in the root ${pm.workspaceFile} and delete the unit's lockfile`,
              );
            continue;
          }
        } else if (LOCKFILES.some((l) => has(`${rel}/${l}`))) continue;
        // Neither a member nor standalone: Node resolves its imports from the root's
        // node_modules, so the root must declare every dependency the unit names.
        const missing = declaredDependencies(at(`${rel}/package.json`)).filter(
          (d) => !rootDeps.has(d),
        );
        if (missing.length === 0) continue;
        const own = pm ? `${pm.lockfile} and ${pm.workspaceFile}` : "lockfile";
        add(
          "workspaces",
          rel,
          `${rel} declares ${missing.join(", ")}, which no lockfile installs: ${listName} does not list ${pattern}, ${rel} carries no ${own} of its own, and the root package.json does not declare ${missing.length === 1 ? "it" : "them"}`,
          `add "${pattern}" to ${listName}, commit ${rel}'s own ${own} if it is a standalone package, or declare ${missing.join(", ")} in the root package.json`,
        );
      }
    }
  }

  // unit-location: a folder with a package at the root that is not under a unit folder
  const unitDirs = new Set(std.units.map((u) => u.dir.split("/")[0]!));
  // Folders `.gitignore` names: build output and caches. They are checked too: a build output
  // belongs inside the unit that produces it, never at the repository root.
  const ignored = new Set(
    has(".gitignore")
      ? fs
          .readFileSync(at(".gitignore"), "utf8")
          .split("\n")
          .map((l) => l.trim().replace(/^\//, "").replace(/\/$/, ""))
          .filter((l) => l && !l.startsWith("#") && !/[*?![/]/.test(l))
      : [],
  );
  const skipRoot = new Set([...unitDirs, ...std.nonUnitDirs]);
  // A dot-folder is configuration (.github, .husky) and is left alone, unless `.gitignore`
  // names it: then it is a cache or scratch folder, and the build-output rule applies.
  const tools = new Set(std.toolDirs);
  const rootNames = [
    ...childDirs(dir),
    ...(isDir(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [])
      .filter(
        (e) => e.isDirectory() && e.name.startsWith(".") && ignored.has(e.name),
      )
      .map((e) => e.name),
  ]
    .filter((n, i, all) => all.indexOf(n) === i && !tools.has(n))
    .sort();
  // A standard with no unit folders (an HQ that declares no profile, `hqOnlyStandard`) has
  // no layout to hold the root's folders to.
  for (const name of std.units.length ? rootNames : []) {
    if (skipRoot.has(name)) continue;
    if (has(`${name}/package.json`) || has(`${name}/tsconfig.json`)) {
      const home = std.units.map((u) => `${u.dir}/${name}`).join(" or ");
      add(
        "unit-location",
        name,
        `${name}/ is a unit at the root, outside ${std.units.map((u) => `${u.dir}/`).join(" and ")}`,
        `move it to ${home}, or exempt it with a reason`,
      );
    } else if (ignored.has(name) && name !== "node_modules") {
      add(
        "build-output",
        name,
        `${name}/ is build output at the repository root; build output belongs inside the unit that produces it`,
        `make the build write to ${std.units.map((u) => `${u.dir}/<unit>/${name}`).join(" or ")} (its own output directory), and remove the root folder`,
      );
    } else {
      add(
        "root-folder",
        name,
        `${name}/ is a root folder the standard does not know`,
        `move it under ${std.units.map((u) => `${u.dir}/`).join(" or ")} if it is code, or exempt it with a reason`,
      );
    }
  }

  // each unit
  for (const u of std.units) {
    for (const name of childDirs(at(u.dir))) {
      const rel = `${u.dir}/${name}`;
      if (!KEBAB.test(name))
        add(
          "unit-name",
          rel,
          `${rel} is not lowercase words joined by dashes`,
          `rename it to a dashed lowercase name`,
        );
      for (const need of std.unit.required)
        if (!has(`${rel}/${need}`))
          add(
            "unit-contract",
            rel,
            `${rel} has no ${need}`,
            `add ${rel}/${need}`,
          );
      if (hasTypeScript(at(rel))) {
        const cfg = `${rel}/${std.unit.tsconfig}`;
        if (!has(cfg)) {
          add(
            "unit-tsconfig",
            rel,
            `${rel} has TypeScript but no ${std.unit.tsconfig}`,
            `add ${cfg} extending ${std.unit.extends}`,
          );
        } else {
          let ok = false;
          try {
            const j = parseJsonc(fs.readFileSync(at(cfg), "utf8")) as {
              extends?: string | string[];
            };
            const list = Array.isArray(j.extends)
              ? j.extends
              : j.extends
                ? [j.extends]
                : [];
            const base = at(std.unit.extends);
            ok = list.some((e) => {
              const r = path.resolve(at(rel), e);
              return r === base || `${r}.json` === base;
            });
          } catch {
            /* an unreadable file is not extending the base */
          }
          if (!ok)
            add(
              "unit-tsconfig",
              cfg,
              `${cfg} does not extend the root's ${std.unit.extends}`,
              `set \`extends\` to the path of ${std.unit.extends}`,
            );
        }
      }
    }
  }

  // rendered-file and stale-own: a file the set renders is its render byte for byte, with the
  // repository's values, unless the repository took the path over and said why.
  const ownPaths = new Map((opts.own ?? []).map((o) => [o.path, o]));
  const renderedPaths = new Set(std.rendered.map((r) => r.path));
  for (const o of ownPaths.values())
    if (!renderedPaths.has(o.path))
      add(
        "stale-own",
        o.path,
        `\`standard.own\` lists ${o.path}, which the ${std.id} standard does not render`,
        "remove the entry: the file is the repository's already",
      );
  let matching = 0;
  let activeTotal = std.rendered.length;
  if (std.rendered.length > 0) {
    const resolved = resolveValues(std, {
      dir,
      declared: opts.values,
      name: opts.name,
      replicas: opts.replicas,
    });
    if (resolved.problems.length > 0) {
      for (const p of resolved.problems)
        add(
          "rendered-file",
          "orchestrator.config.ts",
          p.message,
          p.name === "replicas"
            ? "correct the entry in the `replicas` block of orchestrator.config.ts"
            : "set it under `standard.values` in orchestrator.config.ts",
        );
    } else {
      const active = activeRendered(std, resolved.values);
      activeTotal = active.length;
      for (const entry of active) {
        const want = renderEntry(std, entry, resolved.values);
        const own = ownPaths.get(entry.path);
        if (!has(entry.path)) {
          if (!own)
            add(
              "rendered-file",
              entry.path,
              `${entry.path} is missing (${entry.why})`,
              "run `orchestrator standard sync --write`, which renders it, and commit the result",
            );
          continue;
        }
        const have = fs.readFileSync(at(entry.path), "utf8");
        if (own) {
          if (have === want.text)
            add(
              "stale-own",
              entry.path,
              `${entry.path} is listed under \`standard.own\` but equals its render again`,
              "remove the entry, and the file follows the set",
            );
          continue;
        }
        if (have === want.text) matching++;
        else
          add(
            "rendered-file",
            entry.path,
            `${entry.path} is not the render of the ${std.id} standard (${entry.why}); ${firstDifference(want.text, have)}`,
            "run `orchestrator standard sync --write` to render it again, or list the path under `standard.own` with a reason",
          );
      }
    }
  }

  // workflow-*: every workflow and composite action, rendered or the repository's own, is held to the
  // same security rules.
  // The repository's own `stateSecret` is a secret its workflows read by design.
  const stateSecret = opts.values?.stateSecret;
  const secretsAllowed =
    typeof stateSecret === "string"
      ? [...std.secretsAllowed, stateSecret]
      : std.secretsAllowed;
  for (const f of checkWorkflows(
    dir,
    secretsAllowed,
    typeof stateSecret === "string"
      ? ["REPLICATOR_STATE_TOKEN", stateSecret]
      : undefined,
  ))
    add(f.rule, f.path, f.message, f.fix);

  // hq-skills: the HQ folder (`.hq/`) carries the rules and the skills agents read, whatever
  // profile the repository declares.
  const hq = opts.hq !== false ? hqFolder(dir) : undefined;
  if (hq) raw.push(...checkHq({ dir: hq }));

  // exemptions
  const exempt = opts.exempt ?? [];
  const used = new Set<number>();
  const findings: StandardFinding[] = [];
  const exempted: ExemptedFinding[] = [];
  for (const f of raw) {
    const i = exempt.findIndex(
      (e) => (!e.rule || e.rule === f.rule) && covers(e.path, f.path),
    );
    if (i < 0) findings.push(f);
    else {
      used.add(i);
      exempted.push({ ...f, reason: exempt[i]!.reason });
    }
  }
  exempt.forEach((e, i) => {
    if (!used.has(i))
      findings.push({
        rule: "stale-exemption",
        severity: std.rules["stale-exemption"],
        path: e.path,
        message: `the exemption for ${e.path}${e.rule ? ` (${e.rule})` : ""} excuses nothing`,
        fix: "remove it, or the rule name it limits itself to",
      });
  });

  return {
    standard: { id: std.id, version: std.version },
    findings,
    exempted,
    ...(std.rendered.length > 0
      ? { rendered: { total: activeTotal, matching } }
      : {}),
    ...(ownPaths.size > 0 ? { own: [...ownPaths.values()] } : {}),
    ok: !findings.some((f) => f.severity === "error"),
  };
}

export function applyStandardStrict(
  r: StandardReport,
  strict: boolean,
): StandardReport {
  if (!strict) return r;
  const warnings = r.findings.filter((f) => f.severity === "warn").length;
  return { ...r, ok: r.ok && warnings === 0, strict: { warnings } };
}

export function renderStandard(r: StandardReport): string {
  const lines = [`Standard ${r.standard.id} (version ${r.standard.version})`];
  if (!r.findings.length && !r.exempted.length)
    lines.push("  ok: the tree follows the standard");
  for (const f of r.findings)
    lines.push(
      `  ${f.severity === "error" ? "SKEW" : "warn"} [${f.rule}] ${f.message}`,
      `       ${f.fix}`,
    );
  for (const f of r.exempted)
    lines.push(`  exempt [${f.rule}] ${f.path}: ${f.reason}`);
  const errors = r.findings.filter((f) => f.severity === "error").length;
  const warns = r.findings.length - errors;
  lines.push(
    "",
    `${errors} to fix, ${warns} warning${warns === 1 ? "" : "s"}, ${r.exempted.length} exempt${r.strict ? ` (strict: ${r.strict.warnings} warning${r.strict.warnings === 1 ? "" : "s"} counted)` : ""}`,
  );
  return lines.join("\n");
}
