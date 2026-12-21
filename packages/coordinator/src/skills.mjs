// The HQ's own skills, read-only, for `coordinator mcp --skills`: the skills extension of MCP
// (`io.modelcontextprotocol/skills`, on base revision `2026-07-28`) serves each skill folder of the HQ's
// `.agents/skills` (`.hq/.agents/skills` of the repository that holds the fleet file) as
// `skill://hq/<name>/SKILL.md`, every file of it as a resource beside it. It is a second path beside the
// file links every harness already reads. A client that asks `subscriptions/listen` for
// `resourcesListChanged` is sent `notifications/resources/list_changed` when the list changes; no harness
// is yet known to listen for it.
//
// What is served is read from the disk at each request, so nothing here is a copy that can go stale.
// Only what lies under `.agents/skills` is served, and no symbolic link is followed: a linked `.agents`,
// `.agents/skills` or skill folder serves nothing, and a skill with a link anywhere in it is left out
// (its manifest would not be complete). A URI names a file by plain segments; `.`, `..`, an empty
// segment or an escaped character never reach the disk, and a file is answered only if the walk of
// its skill found it.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
// The HQ: the `.hq/` folder of a repository, which holds the fleet file. The engine's own
// `packages/orchestrator/src/fleet/fleet-file.ts` is the source of both names; this package has no
// dependency, so it carries them, and the engine's guard test fails when the two differ.
export const FLEET_FILE = "factory.yml";
export const FLEET_DIR = ".hq";
// Where the skills are in the HQ folder, and the prefix of every URI this server gives them.
export const SKILLS_DIR = path.join(".agents", "skills");
export const PREFIX = "skill://hq/";
// The extension's limits for one skill: what every host accepts.
const MAX_FILES = 512;
const MAX_BYTES = 16 * 1024 * 1024;
// A skill's name (the Agent Skills naming rule), and a segment a URI may carry as it is.
const NAME = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
// A sibling's skill, linked into the folder by `hq skills sync` (packages/hq/src/skills.mjs): `<repo>--<skill>`.
const SIBLING_LINK = /^[a-z0-9]+(?:-[a-z0-9]+)*--[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MIME = { ".md": "text/markdown", ".mjs": "text/javascript", ".js": "text/javascript", ".json": "application/json", ".sh": "text/x-shellscript", ".py": "text/x-python", ".txt": "text/plain", ".yml": "application/yaml", ".yaml": "application/yaml" };

const isLink = (st) => st.isSymbolicLink();
const hasFleetFile = (hq) => exists(path.join(hq, FLEET_FILE));

/**
 * The HQ folder the engine reads, by its rule (`factoryRoot`, `discoverFleetFile`): the `.hq/` of the
 * repository `FACTORY_ROOT` names when it is set; else the `.hq/` holding the fleet file at `cwd` (or
 * `cwd` itself when it is that folder) or in a folder above it, up to the top of its git work tree and
 * never higher (outside a work tree only `cwd` is looked at). `{ hq }`, or `{ problem }` when there is none.
 */
export function findHq(cwd, env = {}) {
  if (env.FACTORY_ROOT) {
    const hq = path.join(path.resolve(env.FACTORY_ROOT), FLEET_DIR);
    return hasFleetFile(hq) ? { hq } : { problem: `FACTORY_ROOT names ${path.resolve(env.FACTORY_ROOT)}, which holds no ${path.join(FLEET_DIR, FLEET_FILE)}` };
  }
  const start = path.resolve(cwd);
  let inTree = false;
  for (let d = start; ; d = path.dirname(d)) {
    if (exists(path.join(d, ".git"))) inTree = true;
    if (path.dirname(d) === d) break;
  }
  for (let d = start; ; d = path.dirname(d)) {
    const hq = path.basename(d) === FLEET_DIR ? d : path.join(d, FLEET_DIR);
    if (hasFleetFile(hq)) return { hq };
    if (!inTree || exists(path.join(d, ".git")) || path.dirname(d) === d) break;
  }
  return { problem: `no HQ: no ${path.join(FLEET_DIR, FLEET_FILE)} in ${start}${inTree ? " or above it in its checkout" : ""}, and FACTORY_ROOT is not set` };
}

/** The skills folder `--skills` serves: `{ dir }` (`<hq>/.agents/skills`, ready to serve), or `{ problem }`. */
export function hqSkills(cwd, env = {}) {
  const found = findHq(cwd, env);
  if (found.problem) return found;
  const dir = path.join(found.hq, SKILLS_DIR);
  const problem = rootProblem(dir);
  return problem ? { problem: `the HQ at ${found.hq}: ${problem}` } : { dir };
}

function exists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Why the skills folder `dir` (`<hq>/.agents/skills`) cannot be served, or null. */
export function rootProblem(dir) {
  for (const p of [path.dirname(dir), dir]) {
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return `${p} is not there`;
    }
    if (isLink(st)) return `${p} is a symbolic link: none is followed`;
    if (!st.isDirectory()) return `${p} is not a folder`;
  }
  return null;
}

// One file's bytes, opened without following a link, and only if it is a plain file.
function readPlain(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${file} is not a plain file`);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const mimeOf = (rel, bytes) => MIME[path.extname(rel).toLowerCase()] ?? (utf8(bytes) === null ? "application/octet-stream" : "text/plain");
// The text of bytes that are UTF-8, else null.
const decoder = new TextDecoder("utf-8", { fatal: true });
function utf8(bytes) {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/**
 * One skill folder, walked: `{ entry, files }` (the extension's Skill entry, and each file's bytes by
 * its path in the folder), or `{ problem }` when it is not served.
 */
export function readSkill(dir, name) {
  if (!NAME.test(name)) return { problem: `${name}: a skill's folder is named in lowercase words joined by dashes` };
  const root = path.join(dir, name);
  let st;
  try {
    st = lstatSync(root);
  } catch {
    return { problem: `${name}: no such skill` };
  }
  if (isLink(st)) return { problem: `${name}: the folder is a symbolic link, which is not followed` };
  if (!st.isDirectory()) return { problem: `${name}: not a folder` };
  const files = new Map();
  let total = 0;
  const walk = (rel) => {
    for (const e of readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) throw new Error(`${at} is a symbolic link, which is not followed`);
      if (!SEGMENT.test(e.name)) throw new Error(`${at}: a file name the server gives no URI (letters, digits, dot, dash, underscore)`);
      if (e.isDirectory()) walk(at);
      else if (e.isFile()) {
        const bytes = readPlain(path.join(root, at));
        total += bytes.length;
        files.set(at, bytes);
        if (files.size > MAX_FILES) throw new Error(`more than ${MAX_FILES} files`);
        if (total > MAX_BYTES) throw new Error(`more than ${MAX_BYTES} bytes`);
      } else throw new Error(`${at} is not a plain file`);
    }
  };
  try {
    walk("");
  } catch (e) {
    return { problem: `${name}: ${e.message}` };
  }
  const skillMd = files.get("SKILL.md");
  if (!skillMd) return { problem: `${name}: no SKILL.md` };
  const text = utf8(skillMd);
  const read = text === null ? { problem: "SKILL.md is not UTF-8" } : frontmatter(text);
  if (read.problem) return { problem: `${name}: ${read.problem}` };
  const fm = read.value;
  if (fm.name !== name) return { problem: `${name}: SKILL.md names the skill ${JSON.stringify(fm.name)}, not its folder's name` };
  if (typeof fm.description !== "string" || !fm.description.trim()) return { problem: `${name}: SKILL.md has no description` };
  const uri = `${PREFIX}${name}/SKILL.md`;
  const entry = { uri, frontmatter: fm, resources: [...files].map(([rel, bytes]) => ({ uri: `${PREFIX}${name}/${rel}`, digest: sha256(bytes), size: bytes.length })) };
  return { entry, files };
}

/** Every skill served from `dir`, by name, and why any other folder is not: `{ skills, problems }`. */
export function listSkills(dir) {
  const problem = rootProblem(dir);
  if (problem) return { skills: [], problems: [problem] };
  const skills = [];
  const problems = [];
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    // A file beside the skills (owners.json) is not a skill; a link is reported, never followed. The
    // siblings' skills (`<repo>--<skill>`, links `hq skills sync` makes from the checkouts next to the HQ)
    // are theirs to serve, not the HQ's: they are passed over without a word.
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    if (e.isSymbolicLink() && SIBLING_LINK.test(e.name)) continue;
    const r = readSkill(dir, e.name);
    if (r.problem) problems.push(r.problem);
    else skills.push(r);
  }
  return { skills, problems };
}

/** A URI of this server as `{ name, rel }` (`rel` empty for the skill's folder), or null. */
export function parseUri(uri) {
  if (typeof uri !== "string" || !uri.startsWith(PREFIX)) return null;
  const segs = uri.slice(PREFIX.length).split("/");
  if (!segs.every((s) => SEGMENT.test(s))) return null;
  return { name: segs[0], rel: segs.slice(1).join("/") };
}

/** The file a URI names, served: `{ entry, rel, bytes }`, or `{ problem }`. */
export function readFile(dir, uri) {
  const at = parseUri(uri);
  if (!at || !at.rel) return { problem: `No skill file is served at ${uri}` };
  const problem = rootProblem(dir);
  if (problem) return { problem: `No skill file is served at ${uri}` };
  const r = readSkill(dir, at.name);
  const bytes = r.files?.get(at.rel);
  if (!bytes) return { problem: `No skill file is served at ${uri}` };
  return { entry: r.entry, rel: at.rel, bytes };
}

/** A file as `resources/read` gives it: text when it is UTF-8, else base64. */
export function contents(uri, rel, bytes) {
  const mimeType = mimeOf(rel, bytes);
  const text = utf8(bytes);
  return text === null ? { uri, mimeType, blob: bytes.toString("base64") } : { uri, mimeType, text };
}

/** Every file of every skill as `resources/list` gives it; a SKILL.md carries its skill's name and description. */
export function resourcesOf(skills) {
  const out = [];
  for (const { entry, files } of skills) {
    for (const r of entry.resources) {
      const rel = r.uri.slice(entry.uri.length - "SKILL.md".length);
      const top = rel === "SKILL.md";
      out.push({ uri: r.uri, name: top ? entry.frontmatter.name : rel, ...(top ? { description: entry.frontmatter.description } : {}), mimeType: mimeOf(rel, files.get(rel)), size: r.size });
    }
  }
  return out;
}

// ---- the frontmatter ------------------------------------------------------------------------------
// The YAML between the first two `---` lines of a SKILL.md, as the JSON object the extension carries
// verbatim. A skill's frontmatter is small and flat, so this reads the part of YAML it uses (no
// dependency): `key: value` with a plain, quoted or block (`|`, `>`) scalar, and one level of
// `key:` followed by indented `k: v` pairs or `- item`s. Anything else is reported, and that skill is
// not served, rather than served with a frontmatter that is not the author's.

const KEY = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(?:[ \t]+(.*))?$/;

/** `{ value }`, the frontmatter of `text` as an object, or `{ problem }`. */
export function frontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return { problem: "SKILL.md does not start with a frontmatter block (---)" };
  const end = lines.indexOf("---", 1);
  if (end < 0) return { problem: "the frontmatter block is not closed (---)" };
  try {
    return { value: mapping(lines.slice(1, end)) };
  } catch (e) {
    return { problem: `frontmatter: ${e.message}` };
  }
}

const indentOf = (line) => line.length - line.trimStart().length;
const blank = (line) => line.trim() === "" || line.trimStart().startsWith("#");

function mapping(lines) {
  const out = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) {
      i++;
      continue;
    }
    if (indentOf(line) !== 0) throw new Error(`line ${i + 2}: indented where a key was expected`);
    const m = KEY.exec(line.trimEnd());
    if (!m) throw new Error(`line ${i + 2}: not \`key: value\``);
    const key = m[1];
    if (Object.hasOwn(out, key)) throw new Error(`${key} is given twice`);
    const raw = (m[2] ?? "").trim();
    // The indented lines that belong to this key.
    let j = i + 1;
    while (j < lines.length && (lines[j].trim() === "" || indentOf(lines[j]) > 0)) j++;
    const body = lines.slice(i + 1, j);
    while (body.length && body[body.length - 1].trim() === "" && !/^[|>]/.test(raw)) body.pop();
    if (/^[|>]/.test(raw)) out[key] = block(raw, body, key);
    else if (raw === "" || raw.startsWith("#")) out[key] = nested(body, key);
    else {
      if (body.some((l) => !blank(l))) throw new Error(`${key}: a value over several lines is read only as a block (| or >)`);
      out[key] = scalar(raw, key);
    }
    i = j;
  }
  return out;
}

// `key:` and nothing after: null, or the indented `k: v` pairs or `- item`s under it.
function nested(body, key) {
  const rows = body.filter((l) => !blank(l));
  if (rows.length === 0) return null;
  const indent = indentOf(rows[0]);
  if (rows.some((l) => indentOf(l) !== indent)) throw new Error(`${key}: one level of nesting is read, no deeper`);
  if (rows.every((l) => /^-(?:[ \t]|$)/.test(l.trimStart()))) return rows.map((l) => scalar(l.trimStart().slice(1).trim(), key));
  const out = {};
  for (const l of rows) {
    const m = KEY.exec(l.trim());
    if (!m || m[2] === undefined || m[2].trim() === "" || /^[|>]/.test(m[2].trim())) throw new Error(`${key}: each line under it is \`k: value\` on one line, or \`- item\``);
    if (Object.hasOwn(out, m[1])) throw new Error(`${key}.${m[1]} is given twice`);
    out[m[1]] = scalar(m[2].trim(), `${key}.${m[1]}`);
  }
  return out;
}

// A block scalar: `|` keeps the lines, `>` folds them; `-` strips the final newline, `+` keeps every one.
function block(raw, body, key) {
  const m = /^([|>])([+-]?)(?:[ \t]+#.*)?$/.exec(raw);
  if (!m) throw new Error(`${key}: a block indicator is | or > with an optional + or -`);
  const [, style, chomp] = m;
  const first = body.find((l) => l.trim() !== "");
  if (first === undefined) return chomp === "+" ? "\n".repeat(body.length) : "";
  const indent = indentOf(first);
  let trailing = 0;
  while (body.length && body[body.length - 1].trim() === "") {
    body = body.slice(0, -1);
    trailing++;
  }
  const rows = body.map((l) => {
    if (l.trim() === "") return "";
    if (indentOf(l) < indent) throw new Error(`${key}: a line of the block is indented less than its first`);
    if (style === ">" && indentOf(l) > indent) throw new Error(`${key}: a folded block with a more indented line is not read`);
    return l.slice(indent);
  });
  let text = "";
  if (style === "|") text = rows.join("\n");
  else
    rows.forEach((r, n) => {
      if (r === "") text += "\n";
      else text += (n > 0 && rows[n - 1] !== "" ? " " : "") + r;
    });
  if (chomp === "-") return text;
  if (chomp === "+") return text + "\n" + "\n".repeat(trailing);
  return text + "\n";
}

// One scalar on one line: quoted, or plain with YAML's core types.
function scalar(raw, key) {
  if (raw.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(raw)) throw new Error(`${key}: an unclosed or trailing-text double-quoted value`);
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${key}: a double-quoted value with an escape JSON does not have`);
    }
  }
  if (raw.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(raw)) throw new Error(`${key}: an unclosed or trailing-text single-quoted value`);
    return raw.slice(1, -1).replaceAll("''", "'");
  }
  // A plain value ends where a comment starts.
  const v = raw.replace(/[ \t]+#.*$/, "");
  if (/^[[\]{}&*!%@`]/.test(v) || /:([ \t]|$)/.test(v) || /^[-?](?:[ \t]|$)/.test(v)) throw new Error(`${key}: a value this reader does not take as plain text (quote it)`);
  if (/^(?:~|null|Null|NULL)$/.test(v)) return null;
  if (/^(?:true|True|TRUE)$/.test(v)) return true;
  if (/^(?:false|False|FALSE)$/.test(v)) return false;
  if (/^[-+]?[0-9]+$/.test(v)) return Number(v);
  if (/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/.test(v)) return Number(v);
  if (/^(?:0x[0-9a-fA-F]+|0o[0-7]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/.test(v)) throw new Error(`${key}: a number form this reader does not take (quote it)`);
  return v;
}
