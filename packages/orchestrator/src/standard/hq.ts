import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { replicaRoot } from "../replica.js";
import {
  FLEET_FILE,
  FLEET_DIR,
  fleetFileIn,
  hasFleetFile,
} from "../fleet/fleet-file.js";
import { gitRead } from "../fleet/hq.js";
import { relativeInside, resolveLayout } from "../fleet/layout.js";
import {
  AGENT_FILES_MODES,
  WorkspaceSchema,
  type FleetWorkspace,
  type AgentFilesMode,
} from "../schema/fleet.js";
import {
  HQ_RULE_ID,
  HqSet,
  DEFAULT_CONVENTIONS,
  ENGINE_SECRETS,
  RULE_IDS,
  type RuleId,
} from "../schema/standard.js";
import type { StandardFinding } from "./check.js";
import { STANDARDS_DIR, type LoadedStandard } from "./load.js";

/** What a pointer of `hq.json` writes for the fleet file: the name itself lives in `fleet-file.ts` only. */
const FLEET_FILE_POINTER = "{fleetFile}";

/** The text a pointer asks the rules file to carry. */
export function pointerText(text: string): string {
  return text === FLEET_FILE_POINTER ? FLEET_FILE : text;
}

/**
 * The HQ add-on. The HQ is whichever repository holds the fleet file: it carries the
 * rules file and the skills every coding agent reads, for itself and for the repositories
 * beside it. Being the HQ is a fact (the file is at the root), not a layout profile, so
 * this applies on top of whatever profile the repository declares, or of none.
 *
 * What an HQ holds is DATA (`standards/hq/hq.json`): the files it starts with, the link,
 * what the rules file must point at, and the names of the default skills. The default skills
 * and the worker rules are the ENGINE's bytes, read from the engine checkout's own root
 * (`.agents/` beside `distribution.json`): there is no second copy under this package.
 *
 * `checkHq` is the one rule (`hq-skills`) `standard check` gains, `syncHq` is what
 * `standard sync` and `init fleet` write. Nothing here knows an agent program by name.
 */
const HQ_SET_FILE = path.join(STANDARDS_DIR, "hq", "hq.json");

let cached: HqSet | undefined;

export function loadHqSet(file = HQ_SET_FILE): HqSet {
  if (file === HQ_SET_FILE && cached) return cached;
  const parsed = HqSet.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (!parsed.success)
    throw new Error(
      `${file} is not a valid HQ set: ${parsed.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ")}`,
    );
  if (file === HQ_SET_FILE) cached = parsed.data;
  return parsed.data;
}

/** The HQ folder of `dir`: `dir` itself when it is the `.hq/` folder, else its `.hq/`; `undefined` when it holds none. */
export function hqFolder(dir: string): string | undefined {
  if (path.basename(path.resolve(dir)) === FLEET_DIR && hasFleetFile(dir))
    return dir;
  const inside = path.join(dir, FLEET_DIR);
  return hasFleetFile(inside) ? inside : undefined;
}

/** Does `dir` hold an HQ? */
export function isHq(dir: string): boolean {
  return hqFolder(dir) !== undefined;
}

/**
 * The standard an HQ is judged by when it declares no profile: no layout rule has anything
 * to say (no unit folders, no required files), so the HQ rule is the whole check.
 */
export function hqOnlyStandard(set: HqSet = loadHqSet()): LoadedStandard {
  return {
    id: "hq",
    version: set.version,
    summary: set.summary,
    root: { required: [], gitignore: [], workspaces: [] },
    units: [],
    unit: {
      required: [],
      tsconfig: "tsconfig.json",
      extends: "tsconfig.base.json",
    },
    files: [],
    managed: [],
    rendered: [],
    init: {},
    values: {},
    secretsAllowed: ENGINE_SECRETS,
    conventions: DEFAULT_CONVENTIONS,
    unitFiles: [],
    tools: [],
    toolDirs: [],
    nonUnitDirs: [],
    rules: Object.fromEntries(RULE_IDS.map((r) => [r, "error"])) as Record<
      RuleId,
      "error" | "warn"
    >,
    dir: STANDARDS_DIR,
  };
}

export interface HqOptions {
  dir: string;
  set?: HqSet;
  /** Where the engine's own skills are read from. Default: the engine checkout's root. */
  engineRoot?: string;
}

const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

function real(p: string): string | undefined {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Every file under `dir`, as paths from it, sorted. */
function filesUnder(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesUnder(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function sameBytes(a: string, b: string): boolean {
  try {
    return Buffer.compare(fs.readFileSync(a), fs.readFileSync(b)) === 0;
  } catch {
    return false;
  }
}

/**
 * The engine-owned files of an HQ: each default skill's files and the other managed files,
 * as `{ rel, source }` (`rel` from the HQ's root). A default the engine checkout does not
 * hold contributes nothing, and an HQ that IS the engine checkout owns them itself.
 */
function engineOwned(
  dir: string,
  set: HqSet,
  engineRoot: string,
): { group: string; rel: string; source: string }[] {
  if (real(engineRoot) === real(path.dirname(dir))) return [];
  const out: { group: string; rel: string; source: string }[] = [];
  for (const name of set.skills.defaults) {
    const src = path.join(engineRoot, set.skills.dir, name);
    if (!isDir(src)) continue;
    for (const f of filesUnder(src))
      out.push({
        group: `${set.skills.dir}/${name}`,
        rel: `${set.skills.dir}/${name}/${f}`,
        source: path.join(src, f),
      });
  }
  for (const m of set.managed) {
    const source = path.join(engineRoot, m.path);
    if (fs.existsSync(source)) out.push({ group: m.path, rel: m.path, source });
  }
  return out;
}

/** The frontmatter of a skill file: the YAML between the first two `---` lines. */
export function skillFrontmatter(
  text: string,
): Record<string, unknown> | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return undefined;
  try {
    const doc = parseYaml(m[1]!) as unknown;
    return doc && typeof doc === "object" && !Array.isArray(doc)
      ? (doc as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The `hq-skills` findings of an HQ. Read-only, offline. */
export function checkHq(opts: HqOptions): StandardFinding[] {
  const set = opts.set ?? loadHqSet();
  const dir = path.resolve(opts.dir);
  const engineRoot = opts.engineRoot ?? replicaRoot();
  const out: StandardFinding[] = [];
  const add = (p: string, message: string, fix: string) =>
    out.push({
      rule: HQ_RULE_ID,
      severity: set.severity,
      path: p,
      message,
      fix,
    });
  const at = (rel: string) => path.join(dir, rel);
  const sync =
    "run `orchestrator standard sync --write`, which creates it, and commit the result";
  const { mode, workspace } = hqFacts(dir);
  const nested = nestedRootNotIgnored(dir, workspace);
  const gitignoreFinding = (): void => {
    if (nested)
      out.push({
        rule: "root-gitignore",
        severity: set.severity,
        path: ".gitignore",
        message: `the workspace root \`${nested}\` is inside the HQ and git does not ignore it: the checkouts would be committed as part of the HQ`,
        fix: `add \`${nested}/\` to .gitignore`,
      });
  };
  // `none`: the engine writes no agent file here and checks none.
  if (mode === "none") {
    gitignoreFinding();
    return out;
  }

  // The rules file carries the pointers: where the repositories are listed, what to do
  // without a fleet file, what to read before changing a sibling, where the skills are.
  const rules = set.rules.path;
  if (!fs.existsSync(at(rules)))
    add(
      rules,
      `the HQ has no ${rules}: the rules every agent reads first`,
      sync,
    );
  else {
    const text = fs.readFileSync(at(rules), "utf8");
    for (const p of set.rules.pointers) {
      // `{fleetFile}` is the fleet file's name (`fleet-file.ts`).
      const wanted = pointerText(p.text);
      const found = text.includes(wanted);
      if (!found)
        add(
          rules,
          `${rules} does not say \`${wanted}\` (${p.why})`,
          `add a line to ${rules} that names \`${wanted}\``,
        );
    }
  }

  // Every skill is a folder with one file in the common shape.
  const skills = set.skills;
  if (isDir(at(skills.dir))) {
    const allowed = new Set([
      ...skills.frontmatter,
      ...skills.frontmatterOptional,
    ]);
    for (const e of fs.readdirSync(at(skills.dir), { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const rel = `${skills.dir}/${e.name}`;
      const file = `${rel}/${skills.file}`;
      if (!fs.existsSync(at(file))) {
        add(
          rel,
          `${rel} has no ${skills.file}`,
          `add ${file}, or remove ${rel}`,
        );
        continue;
      }
      const text = fs.readFileSync(at(file), "utf8");
      const fm = skillFrontmatter(text);
      if (!fm) {
        add(
          file,
          `${file} does not start with a frontmatter block (\`---\`, ${skills.frontmatter.join(", ")}, \`---\`)`,
          `start ${file} with the block`,
        );
      } else {
        if (!KEBAB.test(e.name) || fm.name !== e.name)
          add(
            file,
            `${file} names the skill \`${String(fm.name ?? "")}\`; its folder is \`${e.name}\` (lowercase words joined by dashes, the same in both)`,
            `set \`name: ${e.name}\`, or rename the folder`,
          );
        if (typeof fm.description !== "string" || !fm.description.trim())
          add(
            file,
            `${file} has no description: an agent chooses a skill by it`,
            "add `description:` saying when to use the skill",
          );
        const extra = Object.keys(fm).filter((k) => !allowed.has(k));
        if (extra.length)
          add(
            file,
            `${file} carries frontmatter only some tools read: ${extra.join(", ")} (the common shape is ${skills.frontmatter.join(" and ")}, and ${skills.frontmatterOptional.join(", ")} where a skill says who wrote it)`,
            `remove ${extra.join(", ")} from the frontmatter`,
          );
      }
      const lines = text.replace(/\n$/, "").split("\n").length;
      if (lines > skills.maxLines)
        add(
          file,
          `${file} is ${lines} lines; a skill is at most ${skills.maxLines}`,
          `move detail into ${rel}/references/ or a docs page and link it`,
        );
    }
  } else
    add(
      skills.dir,
      `the HQ has no ${skills.dir}: the skills every agent reads`,
      sync,
    );

  // The engine's own skills and worker rules are the engine's bytes (absent is no finding,
  // as with any managed file; `standard sync --write` adds and refreshes them).
  const drift = new Map<string, string[]>();
  for (const f of engineOwned(dir, set, engineRoot)) {
    if (!fs.existsSync(at(f.group))) continue;
    if (!sameBytes(f.source, at(f.rel)))
      drift.set(f.group, [...(drift.get(f.group) ?? []), f.rel]);
  }
  for (const [group, files] of drift)
    add(
      group,
      `${group} is not the engine's copy (${files.join(", ")}): a default skill is the same in every HQ`,
      "run `orchestrator standard sync --write`, which refreshes it, and commit the result; a local need goes in a skill of its own, never in an edit of a default one",
    );

  // `pointer`: the host repository's rules file names this HQ's, so an agent started anywhere in
  // the repository finds it. The engine never edits that file.
  if (mode === "pointer") {
    const host = hostRules(dir);
    if (host) {
      const text = host.file
        ? fs.readFileSync(path.join(host.top, host.file), "utf8")
        : "";
      if (!text.includes(host.pointer))
        out.push({
          rule: HQ_RULE_ID,
          severity: set.severity,
          path: host.file ?? "AGENTS.md",
          message: host.file
            ? `${host.file} does not point at \`${host.pointer}\` (the rules every agent reads for the repositories of the fleet)`
            : `the repository has no AGENTS.md or CLAUDE.md that points at \`${host.pointer}\``,
          fix: `add a line to ${host.file ?? "AGENTS.md"} that names \`${host.pointer}\`${host.file === undefined ? ", in a new file" : ""}`,
        });
    }
  }

  // A layout that puts the checkouts INSIDE the repository (`workspace.root: repos`) must be
  // ignored by its git, or `git add .` records each checkout as a gitlink.
  gitignoreFinding();

  return out;
}

/**
 * The layout root of the HQ at `dir` when it is a folder INSIDE the HQ that its git does not
 * ignore, else `null`. Reads the fleet file's `workspace:` and the local file; an unreadable
 * file, no git, or a root that is the HQ itself or outside it has nothing to say here (the
 * fleet verbs and the other checks refuse an unreadable file on their own).
 */
function nestedRootNotIgnored(
  dir: string,
  workspace: FleetWorkspace | undefined | null,
): string | null {
  if (workspace === null) return null;
  const layout = resolveLayout(dir, workspace);
  // Nothing said: the root is the folder above the HQ, never inside it.
  if (layout.status !== "ok" || layout.layout.source === "default") return null;
  // The git work tree the HQ is in: the HQ itself, or the repository an embedded HQ (`.hq/`) lives in.
  const top = gitRead(["-C", dir, "rev-parse", "--show-toplevel"]);
  if (top === null || top === "") return null;
  const rel = relativeInside(top, layout.layout.root);
  if (rel === null) return null;
  // A folder not made yet is tested through a child, which every ignore pattern for it matches.
  return gitRead(["-C", top, "check-ignore", "-q", "--", `${rel}/x`]) === null
    ? rel
    : null;
}

/**
 * What the HQ's fleet file says about its own folder, read once: the agent files the
 * engine writes and checks (`agentFiles:`, else `pointer`: the HQ lives inside a repository
 * that has its own rules) and
 * the `workspace:` block (`undefined` when it has none, `null` when it is not valid). An
 * unreadable file says nothing: the verbs that read it refuse it on their own.
 */
function hqFacts(dir: string): {
  mode: AgentFilesMode;
  workspace: FleetWorkspace | undefined | null;
} {
  type Raw = { agentFiles?: unknown; workspace?: unknown } | null;
  const raw: Raw = (() => {
    try {
      return parseYaml(fs.readFileSync(fleetFileIn(dir), "utf8")) as Raw;
    } catch {
      return null; // an unreadable file is refused by the verbs that read it
    }
  })();
  const given = raw?.agentFiles;
  const mode =
    typeof given === "string" &&
    (AGENT_FILES_MODES as readonly string[]).includes(given)
      ? (given as AgentFilesMode)
      : "pointer";
  if (raw === null || raw.workspace === undefined)
    return { mode, workspace: undefined };
  const parsed = WorkspaceSchema.safeParse(raw.workspace);
  return { mode, workspace: parsed.success ? parsed.data : null };
}

/** Which agent files the engine writes and checks in the HQ folder (see `hqFacts`). */
export function agentFilesMode(dir: string): AgentFilesMode {
  return hqFacts(dir).mode;
}

/**
 * The host repository's rules file an embedded HQ must be named in, and the path to write
 * there: the git work tree's CLAUDE.md when it exists (Claude Code reads AGENTS.md only when
 * there is no CLAUDE.md), else its AGENTS.md. `null` when the HQ folder is the work tree
 * itself or there is no git. `file` is undefined when the repository has neither.
 */
function hostRules(
  dir: string,
): { top: string; file: string | undefined; pointer: string } | null {
  const top = gitRead(["-C", dir, "rev-parse", "--show-toplevel"]);
  if (top === null || top === "") return null;
  const rel = relativeInside(top, dir);
  if (rel === null) return null;
  const file = ["CLAUDE.md", "AGENTS.md"].find((f) =>
    fs.existsSync(path.join(top, f)),
  );
  return { top, file, pointer: `${rel}/AGENTS.md` };
}

export interface HqSyncResult {
  created: string[];
  kept: string[];
  refreshed: string[];
  /** What could not be written, and what to do instead. */
  next: string[];
}

/**
 * What an HQ is given: the files it starts with (never overwritten), the link, and the
 * engine's own skills and worker rules (added when absent, refreshed when they differ).
 * Without `write` nothing is written and the result says what would be.
 */
export function syncHq(opts: HqOptions & { write: boolean }): HqSyncResult {
  const set = opts.set ?? loadHqSet();
  const dir = path.resolve(opts.dir);
  const engineRoot = opts.engineRoot ?? replicaRoot();
  const r: HqSyncResult = {
    created: [],
    kept: [],
    refreshed: [],
    next: [],
  };
  const at = (rel: string) => path.join(dir, rel);
  const put = (rel: string, bytes: Buffer, flag: "wx" | "w") => {
    if (!opts.write) return;
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), bytes, { flag });
  };

  const { mode } = hqFacts(dir);
  // `none`: the engine writes no agent file here.
  if (mode === "none") return r;

  // The HQ folder's own AGENTS.md and the engine's skills only.
  for (const f of set.files) {
    if (fs.existsSync(at(f.path))) {
      r.kept.push(f.path);
      continue;
    }
    r.created.push(f.path);
    put(f.path, fs.readFileSync(path.join(STANDARDS_DIR, f.template)), "wx");
  }

  // Engine-owned bytes first, so the folder a link points at exists before the link does.
  const newGroups = new Set<string>();
  for (const f of engineOwned(dir, set, engineRoot)) {
    const bytes = fs.readFileSync(f.source);
    if (newGroups.has(f.group)) put(f.rel, bytes, "w");
    else if (!fs.existsSync(at(f.group))) {
      newGroups.add(f.group);
      r.created.push(f.group);
      put(f.rel, bytes, "w");
    } else if (!sameBytes(f.source, at(f.rel))) {
      r.refreshed.push(f.rel);
      put(f.rel, bytes, "w");
    }
  }

  // The repository's own rules file is never edited. A repository with none gets one, once, that names the HQ's.
  const host = hostRules(dir);
  if (host) {
    if (host.file === undefined) {
      r.created.push("AGENTS.md (at the repository's root)");
      if (opts.write)
        fs.writeFileSync(
          path.join(host.top, "AGENTS.md"),
          `# AGENTS.md\n\nThe rules every agent reads first are in \`${host.pointer}\`.\n`,
          { flag: "wx" },
        );
    } else if (
      !fs
        .readFileSync(path.join(host.top, host.file), "utf8")
        .includes(host.pointer)
    )
      r.next.push(
        `add a line to ${host.file} that names \`${host.pointer}\` (the engine never edits the repository's own rules file)`,
      );
  }
  return r;
}
