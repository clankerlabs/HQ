import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { loadHqFleet } from "../fleet/list.ts";
import { checkoutDir, gitRead, hqRelative, type GitRead } from "../fleet/hq.ts";
import { parseFleetText } from "../fleet/read.ts";
import {
  PROFILES,
  TEMPLATE_DIR,
  UNPINNED,
  renderTemplate,
  type InitProfile,
} from "./init.ts";
import { DEFAULT_REF } from "./init-fleet.ts";
import { FLEET_FILE, resolveFleetFile } from "../fleet/fleet-file.ts";
import { GITHUB_LOGIN_PATTERN } from "../schema/refs.ts";
import { memberName, normaliseRepoUrl, type Fleet } from "../schema/fleet.ts";
import { initStandard } from "../standard/init.ts";
import { loadStandard, standardSearchDirs } from "../standard/load.ts";

/**
 * `orchestrator repo new <name> [--profile <kind>] [--fleet factory.yml] [--owner <login>]
 * [--ref <sha>] [--release <tag>] [--write] [--json]`: a new repository with every
 * feature from its first commit, written as a SIBLING folder of the HQ
 * (`../<name>`, the pod's own member name) and listed in the HQ's fleet file.
 *
 * It composes what exists and copies nothing: `init --profile <standard>`
 * (`standard/init.ts`: the layout, the dev-container file, the environments config that
 * declares the standard, its rendered pipelines pinned to `--ref`), then ONE file of
 * its own, the repository's `AGENTS.md`, which points back at the HQ with a relative
 * path (its rules are the standard's own, folded in), and a `CLAUDE.md` that imports it.
 * The files are built in a scratch folder first, so the dry run (the default) prints
 * exactly what `--write` writes, and nothing exists half-made.
 *
 * The fleet edit is made with the `yaml` Document API: the file is read as a document, the
 * new entry is spliced in after the last one (a copy of the HQ entry's own `access`
 * block, and NO `allow`: the entry grants nothing), every other byte of the file stays as
 * it was, and the result is read back through the fleet schema before it is written.
 *
 * It runs no `git`, creates nothing on the code host and makes no network call: it prints
 * the commands a person runs for those.
 */

/** The standard a new repository follows unless `--standard` names another. */
const DEFAULT_STANDARD = "repo";

/** Lowercase words joined by dashes: what a member name, a folder and a unit may be. */
const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SHA = /^[0-9a-f]{40}$/;

export interface RepoNewOptions {
  name: string;
  /** A kind of repository: `static-site`, `worker` or `site-and-worker`. Default: the bare environments of the standard. */
  profile?: string | undefined;
  /** The fleet file. Default `factory.yml`; its folder is the HQ. */
  fleet?: string | undefined;
  /** The GitHub owner of the new repository. Default: the owner of the HQ's own `origin` remote. */
  owner?: string | undefined;
  /** The engine commit the rendered pipelines pin (40 hex characters). Default: a placeholder `doctor` refuses. */
  ref?: string | undefined;
  release?: string | undefined;
  /** The standard to follow (an id in the search). Default `repo`. */
  standard?: string | undefined;
  /** Extra folders of standards, first match wins (`--standards`). */
  standards?: readonly string[] | undefined;
  write: boolean;
  git?: GitRead | undefined;
  /** `--workspace-root`: where the checkouts are, for this run (`fleet/layout.ts`). */
  workspaceRoot?: string | undefined;
  /** The environment `HQ_WORKSPACE_ROOT` is read from. */
  env?: NodeJS.ProcessEnv | undefined;
}

type RepoNewStatus =
  /** Nothing was written; this is what `--write` would do. */
  | "dry-run"
  | "written"
  /** The repository and its entry are already as `--write` would make them. */
  | "unchanged"
  /** Refused: a name taken, a folder in the way, a file the schema would refuse. Exit 1. */
  | "refused"
  /** The command was wrong (or there is no fleet file). Exit 2. */
  | "usage";

export interface RepoNewResult {
  ok: boolean;
  status: RepoNewStatus;
  name: string;
  /** The folder, relative to the HQ: `../<name>`, or where the layout puts it. */
  dir: string;
  /** `https://github.com/<owner>/<name>`; empty when no owner could be found. */
  url: string;
  /** Every file of the folder, relative to it. */
  files: string[];
  /** The edit to the fleet file; `null` when there is none (a refusal before it, or an entry already there). */
  fleet: {
    file: string;
    /** The entry's text, as it is written. */
    entry: string;
    /** The entry the `access` block was copied from, as `owner/name`. */
    accessFrom: string;
    /** The change as a unified diff of the whole file. */
    diff: string;
  } | null;
  next: string[];
  errors: string[];
}

interface PlannedFile {
  path: string;
  content: string;
  executable: boolean;
}

function fail(
  status: "refused" | "usage",
  name: string,
  errors: string[],
  extra: Partial<RepoNewResult> = {},
): RepoNewResult {
  return {
    ok: false,
    status,
    name,
    dir: `../${name}`,
    url: "",
    files: [],
    fleet: null,
    next: [],
    errors,
    ...extra,
  };
}

/** Every file under `dir`, relative, sorted, with its text and whether it is executable. */
function readTree(dir: string, rel = ""): PlannedFile[] {
  const out: PlannedFile[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), {
    withFileTypes: true,
  })) {
    const p = rel === "" ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...readTree(dir, p));
    else if (e.isFile())
      out.push({
        path: p,
        content: fs.readFileSync(path.join(dir, p), "utf8"),
        executable: (fs.statSync(path.join(dir, p)).mode & 0o111) !== 0,
      });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The repository's files: `init --profile <standard>` run in a scratch folder, then the
 * rules file turned into `AGENTS.md` (the standard's own rules text under the pointer to
 * the HQ) and `CLAUDE.md` into the one-line import.
 */
function composeFiles(
  o: RepoNewOptions,
  profile: InitProfile | undefined,
): { files: PlannedFile[]; packageManager: string } | { errors: string[] } {
  const dirs = standardSearchDirs(o.standards ?? []);
  const standardId = o.standard ?? DEFAULT_STANDARD;
  let standard;
  try {
    standard = loadStandard(standardId, dirs);
  } catch (e) {
    return { errors: [(e as Error).message] };
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "repo-new-"));
  try {
    const dir = path.join(scratch, o.name);
    const r = initStandard(
      {
        dir,
        name: o.name,
        ref: o.ref,
        release: o.release,
      },
      standard,
      dirs,
      profile,
    );
    if (!r.ok) return { errors: r.errors };
    const files = readTree(dir);
    // The standard's rules file (what an agent reads before it works here) becomes the
    // body of `AGENTS.md`; whatever its first heading was, the title is `AGENTS.md`'s.
    const rulesFiles = ["AGENTS.md", "CLAUDE.md"].map((f) =>
      files.find((p) => p.path === f),
    );
    const rules = (rulesFiles.find((f) => f !== undefined)?.content ?? "")
      .replace(/^# [^\n]*\n+/, "")
      .trim();
    const agents = renderTemplate(
      fs.readFileSync(
        path.join(TEMPLATE_DIR, "..", "repo", "AGENTS.md.tpl"),
        "utf8",
      ),
      { rules },
    )
      .replace(/\n{3,}/g, "\n\n")
      .trimEnd()
      .concat("\n");
    const rest = files.filter(
      (f) => f.path !== "AGENTS.md" && f.path !== "CLAUDE.md",
    );
    rest.push(
      { path: "AGENTS.md", content: agents, executable: false },
      { path: "CLAUDE.md", content: "@AGENTS.md\n", executable: false },
    );
    rest.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { files: rest, packageManager: standard.packageManager?.name ?? "" };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The 1-based column of `offset` in `text`, and the offset where its line starts. */
function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf("\n", offset - 1) + 1;
}

interface Splice {
  /** The whole new file. */
  text: string;
  /** The entry as written, comment included. */
  entry: string;
  /** Where its `access` block came from. */
  accessFrom: string;
}

/**
 * The fleet file with the new entry after the last one. Read as a document: the `repos`
 * sequence says where the last entry ends and how the entries are indented; the entry to
 * copy `access` from is the HQ's own when the file lists the HQ, else the first one
 * (the same people may hold a pod on the new repository; they can narrow it in the file).
 * Everything else in the file is byte for byte what it was.
 */
export function spliceEntry(
  text: string,
  fleet: Fleet,
  hqSlug: string | null,
  entry: {
    url: string;
    name: string;
    ref?: string | undefined;
    /** The comment lines above it. */
    comment: readonly string[];
  },
): Splice | string {
  const doc = yaml.parseDocument(text);
  const repos = doc.get("repos", true);
  if (!yaml.isSeq(repos) || repos.flow === true || repos.items.length === 0)
    return `${FLEET_FILE} has no block list of \`repos\` to add to: add the entry by hand (a \`url\`, a \`ref\` and the \`access\` block of another entry)`;
  const items = repos.items;
  const wanted = hqSlug?.toLowerCase();
  const source =
    items.find(
      (it, i) =>
        wanted !== undefined &&
        normaliseRepoUrl(fleet.repos[i]?.url ?? "")?.slug.toLowerCase() ===
          wanted,
    ) ?? items[0];
  const sourceIndex = items.indexOf(source!);
  if (!yaml.isMap(source) || source.flow === true || !source.range)
    return `the entries of ${FLEET_FILE} are not block maps: add the entry by hand`;
  const access = source.items.find(
    (p) => yaml.isScalar(p.key) && p.key.value === "access",
  );
  if (!access || !yaml.isNode(access.key) || !access.key.range || !access.value)
    return `the entry to copy \`access\` from has none in ${FLEET_FILE}`;
  const valueEnd = (access.value as yaml.Node).range?.[1];
  if (valueEnd === undefined)
    return `cannot read where \`access\` ends in ${FLEET_FILE}: add the entry by hand`;
  const accessText = text
    .slice(access.key.range[0], valueEnd)
    .replace(/\s+$/, "");

  // How the entries sit: the dash's indent, and the column of their keys.
  const at = source.range[0];
  const start = lineStartOf(text, at);
  const lead = /^(\s*)-\s+$/.exec(text.slice(start, at));
  if (!lead)
    return `the entries of ${FLEET_FILE} do not start with \`- \`: add the entry by hand`;
  const dash = lead[1]!;
  const keys = " ".repeat(at - start);

  const last = items[items.length - 1]!;
  const lastRange = (last as yaml.Node).range;
  if (!lastRange)
    return `cannot read where the last entry ends: add the entry by hand`;
  let end = lastRange[1];
  while (end > 0 && /\s/.test(text[end - 1]!)) end--;
  const eol = text.indexOf("\n", end);
  const insertAt = eol === -1 ? text.length : eol;
  // Entries set apart by a blank line stay set apart.
  const spaced = /\n[ \t]*\n(?:[ \t]*#[^\n]*\n)*[ \t]*- /.test(text);

  const lines = [
    ...entry.comment.map((l) => `${dash}# ${l}`),
    `${dash}- url: ${entry.url}`,
    `${keys}ref: ${entry.ref ? yaml.stringify(entry.ref).trim() : DEFAULT_REF}`,
    `${keys}${accessText}`,
  ];
  const entryText = lines.join("\n");
  const out = `${text.slice(0, insertAt)}\n${spaced ? "\n" : ""}${entryText}${eol === -1 ? "\n" : ""}${text.slice(insertAt)}`;
  return {
    text: out,
    entry: entryText,
    accessFrom:
      normaliseRepoUrl(fleet.repos[sourceIndex]?.url ?? "")?.slug ?? "",
  };
}

/** A unified diff of two texts that differ in one place (the entry): three lines of context. */
export function unifiedDiff(
  file: string,
  before: string,
  after: string,
): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  if (head === a.length && head === b.length) return "";
  const from = Math.max(0, head - 3);
  const aEnd = Math.min(a.length, a.length - tail + 3);
  const bEnd = Math.min(b.length, b.length - tail + 3);
  const out = [
    `--- ${file}`,
    `+++ ${file}`,
    `@@ -${from + 1},${aEnd - from} +${from + 1},${bEnd - from} @@`,
  ];
  for (let i = from; i < head; i++) out.push(` ${a[i]}`);
  for (let i = head; i < a.length - tail; i++) out.push(`-${a[i]}`);
  for (let i = head; i < b.length - tail; i++) out.push(`+${b[i]}`);
  for (let i = a.length - tail; i < aEnd; i++) out.push(` ${a[i]}`);
  return out.join("\n");
}

/** The directory is missing, or is an empty directory. */
function emptyOrMissing(dir: string): boolean {
  if (!fs.existsSync(dir)) return true;
  return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length === 0;
}

export function repoNew(o: RepoNewOptions): RepoNewResult {
  const name = o.name;
  const usage = (...errors: string[]) => fail("usage", name, errors);
  if (!NAME.test(name) || name.length > 40)
    return usage(
      `\`${name}\` is not a repository name: lowercase words joined by dashes, at most 40 characters, starting with a letter (\`my-service\`)`,
    );
  if (
    o.profile !== undefined &&
    !(PROFILES as readonly string[]).includes(o.profile)
  )
    return usage(
      `--profile \`${o.profile}\` is not one of ${PROFILES.join(", ")} (leave it out for the bare environments)`,
    );
  if (o.ref !== undefined && !SHA.test(o.ref))
    return usage(
      `--ref \`${o.ref}\` is not a commit (40 hex characters): the pipelines pin a release's commit, never a branch or a tag`,
    );
  if (o.owner !== undefined && !GITHUB_LOGIN_PATTERN.test(o.owner))
    return usage(
      `--owner \`${o.owner}\` is not a GitHub login or organisation`,
    );

  const git = o.git ?? gitRead;
  const fleetArg = resolveFleetFile(o.fleet);
  const loaded = loadHqFleet(fleetArg, git, {
    flag: o.workspaceRoot,
    env: o.env,
  });
  if (loaded.status === "missing")
    return usage(loaded.message.replace(/^error: /, ""));
  if (loaded.status === "invalid") return fail("refused", name, loaded.errors);
  const { fleet, hq } = loaded.value;
  const text = fs.readFileSync(path.resolve(fleetArg), "utf8");
  const dir = checkoutDir(hq, { url: name });
  const dirRel = hqRelative(hq.root, dir);

  // A name the fleet already has: its folder is the member name, whoever the owner.
  const taken = fleet.repos.find((r) => memberName(r.url) === name);
  const owner =
    o.owner ??
    (taken ? normaliseRepoUrl(taken.url)?.owner : undefined) ??
    hq.repository?.split("/")[0];
  if (owner === undefined)
    return usage(
      `the HQ has no \`origin\` remote to take the owner from: say it with --owner <login> (the GitHub user or organisation that will own \`${name}\`)`,
    );
  const url = `https://github.com/${owner}/${name}`;
  const base = { url, dir: dirRel };

  const profile = o.profile as InitProfile | undefined;
  const composed = composeFiles(o, profile);
  if ("errors" in composed) return fail("usage", name, composed.errors, base);
  const planned = composed.files;
  const files = planned.map((f) => f.path);

  const identical = (): boolean =>
    planned.every((f) => {
      const p = path.join(dir, f.path);
      try {
        return (
          fs.statSync(p).isFile() && fs.readFileSync(p, "utf8") === f.content
        );
      } catch {
        return false;
      }
    });
  const alreadyThere = identical();

  if (taken) {
    const same =
      normaliseRepoUrl(taken.url)?.slug.toLowerCase() ===
      normaliseRepoUrl(url)?.slug.toLowerCase();
    if (same && alreadyThere)
      return {
        ok: true,
        status: "unchanged",
        name,
        ...base,
        files,
        fleet: null,
        next: [],
        errors: [],
      };
    const slug = normaliseRepoUrl(taken.url)?.slug ?? taken.url;
    return fail(
      "refused",
      name,
      [
        `\`${name}\` is already in ${fleetArg} (as ${slug}): every repository is a folder next to the HQ under its name, and \`repo new\` starts one once${same && fs.existsSync(dir) ? ` (the same command is a no-op only while ${dirRel} is as it was written)` : ""}. Nothing was changed; pick another name, or edit the repository by hand`,
      ],
      { ...base, files },
    );
  }
  if (!emptyOrMissing(dir))
    return fail(
      "refused",
      name,
      [
        `${dirRel} already exists and is not empty: nothing was written. \`repo new\` never writes into a folder that has files; pick another name, or add the repository to ${fleetArg} by hand`,
      ],
      { ...base, files },
    );

  const spliced = spliceEntry(text, fleet, hq.entry, {
    url,
    name,
    comment: [
      `${name}: started by \`hq repo new\`. It grants nothing yet (no \`allow\`):`,
      "add one only for what its dev-container file may ask of the host.",
    ],
  });
  if (typeof spliced === "string")
    return fail("refused", name, [spliced], { ...base, files });
  // Never write a file the engine would then refuse, or one that changed anything else.
  const parsed = parseFleetText(spliced.text, fleetArg);
  const before = fleet.repos;
  const added = parsed.fleet?.repos.at(-1);
  if (
    !parsed.fleet ||
    parsed.fleet.repos.length !== before.length + 1 ||
    added?.url !== url ||
    added.allow !== undefined
  )
    return fail(
      "refused",
      name,
      parsed.fleet
        ? [
            `the entry would not read back as written: add it to ${fleetArg} by hand`,
          ]
        : parsed.errors,
      { ...base, files },
    );
  const diff = unifiedDiff(fleetArg, text, spliced.text);

  const result: RepoNewResult = {
    ok: true,
    status: o.write ? "written" : "dry-run",
    name,
    ...base,
    files,
    fleet: {
      file: path.basename(fleetArg),
      entry: spliced.entry,
      accessFrom: spliced.accessFrom,
      diff,
    },
    next: nextSteps({
      name,
      owner,
      dir: dirRel,
      fleetArg,
      write: o.write,
      pinned: o.ref !== undefined,
      packageManager: composed.packageManager || "pnpm",
    }),
    errors: [],
  };
  if (!o.write) return result;

  for (const f of planned) {
    const target = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, {
      flag: "wx",
      mode: f.executable ? 0o755 : 0o644,
    });
  }
  const tmp = `${path.resolve(fleetArg)}.repo-new.tmp`;
  fs.writeFileSync(tmp, spliced.text);
  fs.renameSync(tmp, path.resolve(fleetArg));
  return result;
}

function nextSteps(o: {
  name: string;
  owner: string;
  dir: string;
  fleetArg: string;
  write: boolean;
  pinned: boolean;
  packageManager: string;
}): string[] {
  const repo = `${o.owner}/${o.name}`;
  const next: string[] = [];
  if (!o.write)
    next.push(
      "read the files and the entry above, then run the same command again with --write",
    );
  next.push(
    `install in the new folder: \`(cd ${o.dir} && ${o.packageManager} install)\`; it writes the lockfile \`hq standard check\` wants committed`,
  );
  if (!o.pinned)
    next.push(
      `pin the engine: set \`standard.values.engineRef\` in ${o.dir}/orchestrator.config.ts (it holds ${UNPINNED}) to the 40-character commit of the release you run and run \`hq standard sync --write --dir ${o.dir}\`, or write the folder with --ref <sha>`,
    );
  next.push(
    `replace the placeholder zone, account and image in ${o.dir}/orchestrator.config.ts and ${o.dir}/.devcontainer/devcontainer.json`,
    `make the first commit: \`git -C ${o.dir} init -b main\`, \`git -C ${o.dir} add .\`, \`git -C ${o.dir} commit -m "chore: start the repository"\``,
    `check the folder and the fleet: \`hq standard check --strict --dir ${o.dir}\`, \`hq doctor --dir ${o.dir}\`, \`hq validate ${o.fleetArg} --siblings\` (it reads only a folder that is a git checkout, so run it after the first commit)`,
    `create the empty repository ${repo} on the code host (no README, no licence), then \`git -C ${o.dir} remote add origin https://github.com/${repo}.git\` and \`git -C ${o.dir} push -u origin main\``,
    `commit the new entry in the HQ's ${path.basename(o.fleetArg)} by its own rules; the entry grants nothing until you add an \`allow\` block (docs/fleet.md)`,
  );
  return next;
}

export function renderRepoNew(r: RepoNewResult): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  if (r.status === "unchanged")
    return `${r.dir} and its entry are already as \`repo new ${r.name}\` makes them: nothing to do`;
  const written = r.status === "written";
  return [
    written
      ? `wrote ${r.dir} (${r.files.length} files) and added ${r.name} to ${r.fleet!.file}`
      : `dry run: nothing was written. \`repo new ${r.name}\` would write ${r.dir} (${r.files.length} files) and add ${r.name} to ${r.fleet!.file}`,
    "",
    `${r.dir}/`,
    ...r.files.map((f) => `  ${f}`),
    "",
    `${r.fleet!.file}: the new entry (\`access\` copied from ${r.fleet!.accessFrom}; no \`allow\`, so it grants nothing)`,
    r.fleet!.diff,
    "",
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}
