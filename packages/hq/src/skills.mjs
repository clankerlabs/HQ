// The siblings' skills, shown in the HQ: every skill a repository of the fleet carries (its
// `.agents/skills`, else its `.claude/skills`) is a link in the HQ's skills folder, named
// `<repo>--<skill>`, so an agent that starts in the HQ sees `setup`, `land`, … beside
// `api--feature-billing`, …, whatever tool reads the folder (Claude Code through the link
// `.claude/skills`, Codex and Antigravity through `.agents/skills` itself). The links are generated and
// ignored by git (`.agents/skills/*--*`); `hq skills sync` makes them, removes the ones whose skill is
// gone (a dangling link, a sibling no longer checked out) and leaves everything else in the folder
// alone. A folder of that name that is not a link is a clash: nothing is written over it, the command
// says so and exits 3 (a person must act). The fleet file may name which of a repository's skills are
// linked (`repos[].skills`: `only` or `except`, names or globs): every description is read by every
// session of the HQ, so a skill nobody uses from here is better left where it is. Reads `fleet list --json`'s report and the disk, nothing else.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";

/** A skill's folder name, and a repository's name in the fleet: lowercase words joined by dashes. */
const WORD = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A link this module makes: `<repo>--<skill>`. */
export const LINK = /^([a-z0-9]+(?:-[a-z0-9]+)*)--([a-z0-9]+(?:-[a-z0-9]+)*)$/;
/** Where a repository keeps its skills, first match wins. */
const SKILL_DIRS = [
  path.join(".agents", "skills"),
  path.join(".claude", "skills"),
];

export const lstat = (p) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};
const isDir = (p) => {
  const st = lstat(p);
  return st ? st.isDirectory() : false;
};
export const real = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/** The repository folder that holds the HQ's `.hq/` folder. */
export const hqRepoDir = (list) => path.dirname(list.hq.root);

/**
 * The HQ's skills folder: `<hq>/.agents/skills` when the `.hq/` folder carries the skills (the layout
 * `standard sync` writes), else `<repository>/.agents/skills` (this repository's own layout). Null when
 * the HQ has neither.
 */
export function skillsDirOf(list) {
  const inHq = path.join(list.hq.root, ".agents", "skills");
  if (isDir(inHq)) return real(inHq);
  const atRoot = path.join(hqRepoDir(list), ".agents", "skills");
  return isDir(atRoot) ? real(atRoot) : null;
}

/** A repository's skills folder (the first of `SKILL_DIRS` that is a folder, links followed), or null. */
function repoSkillsDir(dir) {
  for (const rel of SKILL_DIRS) {
    const p = path.join(dir, rel);
    const r = real(p);
    if (r && isDir(r)) return r;
  }
  return null;
}

/** A glob of skill names as a test of a name; the fleet's schema allows letters, digits, `-`, `*` and `?` in one. */
const matches = (glob, name) =>
  new RegExp(`^${glob.replaceAll("*", ".*").replaceAll("?", ".")}$`).test(name);

/** Whether the fleet file's filter for a repository (`{only}`, `{except}` or none) lets a skill through. */
export function skillWanted(filter, name) {
  if (Array.isArray(filter?.only))
    return filter.only.some((g) => matches(g, name));
  if (Array.isArray(filter?.except))
    return !filter.except.some((g) => matches(g, name));
  return true;
}

/**
 * Every skill of every sibling that is checked out: `[{ repo, name, link, target }]`, `link` the name of
 * the link to make and `target` the skill folder. Only a folder of the sibling's own (not a link, so a
 * sibling's own generated links are not linked again) that holds a SKILL.md, named as a skill is, and that
 * the fleet file's filter lets through.
 */
export function siblingSkills(list) {
  const out = [];
  for (const r of Array.isArray(list?.repos) ? list.repos : []) {
    if (r.hq || r.present === false || !r.dir || !WORD.test(r.name ?? ""))
      continue;
    const dir = repoSkillsDir(r.dir);
    if (!dir) continue;
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1,
    )) {
      if (!e.isDirectory() || !WORD.test(e.name)) continue;
      if (!skillWanted(r.skills, e.name)) continue;
      if (!existsSync(path.join(dir, e.name, "SKILL.md"))) continue;
      out.push({
        repo: r.name,
        name: e.name,
        link: `${r.name}--${e.name}`,
        target: path.join(dir, e.name),
      });
    }
  }
  return out;
}

/**
 * What `sync` would do: `{ dir, add, remove, keep, clashes }`. `add` are links to make (or to point
 * elsewhere), `remove` links of this module's shape whose skill is gone, `keep` the links that are right,
 * `clashes` entries of that shape that are not links. `dir` is null when the HQ has no skills folder.
 */
export function planLinks(list) {
  const dir = skillsDirOf(list);
  const plan = { dir, add: [], remove: [], keep: [], clashes: [] };
  if (!dir) return plan;
  const wanted = new Map(siblingSkills(list).map((s) => [s.link, s]));
  const present = new Set();
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!LINK.test(e.name)) continue;
    if (!e.isSymbolicLink()) {
      plan.clashes.push(e.name);
      continue;
    }
    present.add(e.name);
  }
  for (const [name, s] of wanted) {
    if (plan.clashes.includes(name)) continue;
    const rel = path.relative(dir, s.target);
    const at = path.join(dir, name);
    if (present.has(name)) {
      const points = real(at);
      if (points && points === real(s.target)) {
        plan.keep.push({ link: name, target: rel });
        continue;
      }
    }
    plan.add.push({ link: name, target: rel });
  }
  for (const name of present)
    if (!wanted.has(name))
      plan.remove.push({
        link: name,
        target: safeReadlink(path.join(dir, name)),
      });
  return plan;
}

function safeReadlink(p) {
  try {
    return readlinkSync(p);
  } catch {
    return null;
  }
}

/**
 * Make the folder match the plan: `{ ...plan, written }`. With `write: false` nothing changes. A link to
 * replace is removed first; a clash is never touched.
 */
export function syncLinks(list, { write = true } = {}) {
  const plan = planLinks(list);
  if (!plan.dir || !write) return { ...plan, written: false };
  for (const r of plan.remove)
    rmSync(path.join(plan.dir, r.link), { force: true });
  for (const a of plan.add) {
    const at = path.join(plan.dir, a.link);
    if (lstat(at)) rmSync(at, { force: true });
    mkdirSync(path.dirname(at), { recursive: true });
    symlinkSync(a.target, at);
  }
  return { ...plan, written: true };
}

/** The lines `hq skills sync` prints for a plan that was applied (or would be). */
export function syncLines(result) {
  if (!result.dir)
    return [
      "skills: the HQ has no skills folder (.agents/skills), so nothing is linked",
    ];
  const lines = [`skills: ${result.dir}`];
  for (const a of result.add)
    lines.push(
      `${result.written ? "linked" : "would link"} ${a.link} -> ${a.target}`,
    );
  for (const r of result.remove)
    lines.push(
      `${result.written ? "removed" : "would remove"} ${r.link}${r.target ? ` (-> ${r.target})` : ""}`,
    );
  for (const c of result.clashes)
    lines.push(
      `clash: ${c} is not a link; move it away, then run hq skills sync again`,
    );
  lines.push(
    `${result.add.length} linked, ${result.remove.length} removed, ${result.keep.length} kept`,
  );
  return lines;
}
