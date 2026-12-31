import * as fs from "node:fs";
import * as path from "node:path";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.ts";
import {
  compareVersions,
  parseRange,
  parseVersion,
  satisfies,
  type Version,
} from "../replica/engine-range.ts";
import { isSha, normaliseRepoUrl } from "../schema/fleet.ts";
import {
  fleetEntries,
  renderDiscoveryLine,
  type DiscoveryRuleReport,
  type EntrySource,
} from "./discover.ts";
import { parseFleetText } from "./read.ts";
import { CONFIG_FILE } from "./repo-files.ts";
import { REPLICA } from "../replica/replica.ts";
import {
  DEPENDENCY_FILE,
  LOCKFILE,
  dependencyPins,
  rewriteDependencyPins,
  type DependencyPinChange,
} from "./dependency-pin.ts";
import {
  bumpPrEffects,
  bumpPrStateOf,
  type BumpPrEffect,
} from "./bump-pr-lifecycle.ts";

/**
 * `orchestrator fleet bump --to <release> [--open-prs] [--repos a/b,c/d]`: moves
 * every repository of the fleet to one release of the engine.
 *
 * A repository pins the engine in its caller workflows: the 40-character commit
 * on every `uses: …/orchestrator-*.yml@<sha>`, on `orchestrator_ref:`, on an
 * `ENGINE_REF`/`TOOLKIT_REF` env value and on an `engine_ref:` input; and in its
 * root `package.json`, when a dependency names a folder of the engine repository
 * by commit (`fleet/dependency-pin.ts`). A bump resolves the release tag to its
 * commit, rewrites those pins (and the `# <tag>` comment beside each), and — only
 * with `--open-prs` — opens ONE branch and ONE pull request per repository through
 * the GitHub API, with the caller's own token. Without `--open-prs` it is a dry
 * run: it lists every file and the pin it would write, and writes nothing anywhere.
 * A moved dependency pin leaves the lockfile behind: the row and the pull request
 * say `pnpm install` must refresh it (a repository that forbids pull requests runs
 * `fleet bump --dir <checkout> --write` in its own tree, then installs and pushes).
 *
 * Nobody is skipped silently. Every entry of the fleet gets a row: a
 * repository that cannot be read says why, one with no caller says so, one whose
 * declared engine range excludes the release is `blocked` until the range is
 * moved on purpose (`--widen-range` raises an excluded upper bound for you).
 *
 * All GitHub traffic goes through `BumpGithub`, so tests run on a fake and
 * nothing is pushed.
 */

/** The engine's own repository: where release tags are resolved. */
export const ENGINE_REPO = REPLICA.engineRepository;

export interface BumpGithub {
  /** The commit a release tag of `repo` points at (an annotated tag is peeled). */
  tagCommit(repo: string, tag: string): Promise<string>;
  defaultBranch(repo: string): Promise<string>;
  branchHead(repo: string, branch: string): Promise<string>;
  /** Paths of the files directly under `dir` at `ref`; `[]` when the folder does not exist. */
  listDir(repo: string, ref: string, dir: string): Promise<string[]>;
  /** The file's text at `ref`, or `undefined` when it does not exist. */
  readFile(
    repo: string,
    ref: string,
    file: string,
  ): Promise<string | undefined>;
  /** The URL of an open pull request from `branch`, if there is one. */
  findPull(repo: string, branch: string): Promise<string | undefined>;
  /** Does `branch` exist in `repo`? A missing branch is `false`, never an error. */
  branchExists(repo: string, branch: string): Promise<boolean>;
  createBranch(repo: string, branch: string, fromSha: string): Promise<void>;
  /** Moves an existing `branch` to `toSha`, whatever it held (a forced update of the ref). */
  resetBranch(repo: string, branch: string, toSha: string): Promise<void>;
  writeFile(
    repo: string,
    branch: string,
    file: string,
    content: string,
    message: string,
  ): Promise<void>;
  openPull(
    repo: string,
    pr: { head: string; base: string; title: string; body: string },
  ): Promise<string>;
}

// ── the rewrite ─────────────────────────────────────────────────────────────

export interface PinChange {
  file: string;
  line: number;
  from: string;
  to: string;
}

const ENGINE_USES = new RegExp(
  `^(\\s*(?:-\\s+)?uses:\\s*${ENGINE_REPO.replace("/", "\\/")}\\/\\.github\\/(?:workflows|actions)\\/[^@\\s]+@)([^\\s#]+)([ \\t]*#.*)?$`,
  "i",
);
const REF_LINE = /^(\s*orchestrator_ref:\s*)(["']?)([^\s#"']+)\2([ \t]*#.*)?$/;
// A workflow that keeps the commit in one env value (`ENGINE_REF: <sha>`, the
// form a repository with several callers uses) or hands it to a reusable workflow
// as `engine_ref:`. Only a value that already IS a commit is a pin here.
const ENV_REF_LINE =
  /^(\s*(?:[A-Z][A-Z0-9_]*_)?(?:ENGINE|TOOLKIT)_REF:\s*)(["']?)([0-9a-f]{40})\2([ \t]*#.*)?$/;
const INPUT_REF_LINE =
  /^(\s*engine_ref:\s*)(["']?)([0-9a-f]{40})\2([ \t]*#.*)?$/;

// A repository whose pipelines a set renders keeps the release in ONE value of its config
// (`standard.values.engineRef`); the rendered workflows carry the same commit, and the next
// `standard sync --write` of the new engine renders them again from it.
const VALUE_REF_LINE =
  /^(\s*engineRef:\s*)(["'])([0-9a-f]{40})\2(,?)([ \t]*\/\/.*)?$/;

/** Moves `engineRef` of a config's `standard.values` to `sha`, with `// <tag>` beside it. */
export function rewriteValuePin(
  file: string,
  text: string,
  sha: string,
  tag: string,
): { text: string; changes: PinChange[]; found: boolean } {
  const changes: PinChange[] = [];
  let found = false;
  const lines = text.split("\n").map((line, i) => {
    const m = VALUE_REF_LINE.exec(line);
    if (!m) return line;
    found = true;
    const rewritten = `${m[1]}${m[2]}${sha}${m[2]}${m[4]} // ${tag}`;
    if (rewritten === line.replace(/[ \t]+$/, "")) return line;
    changes.push({ file, line: i + 1, from: m[3]!, to: sha });
    return rewritten;
  });
  return { text: lines.join("\n"), changes, found };
}

/** Does one line of a workflow pin the engine? */
function isPinLine(line: string): boolean {
  return (
    ENGINE_USES.test(line) ||
    REF_LINE.test(line) ||
    ENV_REF_LINE.test(line) ||
    INPUT_REF_LINE.test(line)
  );
}

/** Rewrites every engine pin in one workflow file to `sha`, with `# <tag>` beside it. */
export function rewritePins(
  file: string,
  text: string,
  sha: string,
  tag: string,
): { text: string; changes: PinChange[] } {
  const changes: PinChange[] = [];
  const lines = text.split("\n").map((line, i) => {
    const uses = ENGINE_USES.exec(line);
    const ref = uses
      ? null
      : (REF_LINE.exec(line) ??
        ENV_REF_LINE.exec(line) ??
        INPUT_REF_LINE.exec(line));
    const m = uses ?? ref;
    if (!m) return line;
    const pin = uses ? uses[2]! : ref![3]!;
    if (pin.includes("${{")) return line; // computed by the workflow, not a pin
    const rewritten = uses
      ? `${uses[1]}${sha} # ${tag}`
      : `${ref![1]}${sha} # ${tag}`;
    if (rewritten === line.replace(/[ \t]+$/, "")) return line;
    changes.push({ file, line: i + 1, from: pin, to: sha });
    return rewritten;
  });
  return { text: lines.join("\n"), changes };
}

/**
 * The range with its excluded upper bound raised past `version`, or `undefined`
 * when the range cannot be fixed that way (the release is below the lower bound).
 */
export function widenRange(
  range: string,
  version: Version,
): string | undefined {
  const parsed = parseRange(range);
  if ("error" in parsed) return undefined;
  const widened = parsed.comparators.map((c) =>
    (c.op === "<" || c.op === "<=") && compareVersions(version, c.version) >= 0
      ? `<${version.major + 1}.0.0`
      : c.text,
  );
  const next = widened.join(" ");
  const again = parseRange(next);
  return "comparators" in again && satisfies(version, again.comparators)
    ? next
    : undefined;
}

const RANGE_FILES = [
  ".devcontainer/devcontainer.json",
  ".devcontainer.json",
  CONFIG_FILE,
];

/** The engine range a file declares, from its text (the same two shapes `orchestrator doctor` reads). */
export function declaredRange(file: string, text: string): string | undefined {
  const m = file.endsWith(".json")
    ? /"engine"\s*:\s*"([^"]+)"/.exec(text)
    : /\bengine:\s*["']([^"']+)["']/.exec(text);
  return m?.[1];
}

// ── the plan ────────────────────────────────────────────────────────────────

interface FileBump {
  file: string;
  text: string;
  changes: PinChange[];
  /** `from` → `to` when the file's declared engine range was widened. */
  range?: { from: string; to: string } | undefined;
  /** The dependency pins moved in a `package.json`. */
  dependencies?: DependencyPinChange[] | undefined;
  /** The lockfile a moved dependency pin leaves behind, to refresh with `pnpm install`. */
  lockfile?: string | undefined;
  /** The config's `standard.values.engineRef` moved: the files the set renders are rendered again by `standard sync --write`. */
  render?: boolean | undefined;
}

/** What `planRepoFiles` reads: a repository's files at one ref, wherever they are. */
interface RepoReader {
  /** Paths of the files directly under `dir` (`.` is the root); `[]` when it does not exist. */
  listDir(dir: string): Promise<string[]>;
  readFile(file: string): Promise<string | undefined>;
}

/** The files one repository would change for `sha`, read through `reader`; shared by the fleet plan and the local one. */
async function planRepoFiles(
  reader: RepoReader,
  o: {
    version: Version;
    tag: string;
    sha: string;
    widenRange?: boolean | undefined;
  },
): Promise<{ files: FileBump[]; pinned: boolean; blocked?: string }> {
  const workflows = (await reader.listDir(".github/workflows")).filter((f) =>
    /\.ya?ml$/.test(f),
  );
  const files: FileBump[] = [];
  let pinned = false;
  for (const f of workflows) {
    const body = await reader.readFile(f);
    if (body === undefined) continue;
    pinned ||= body.split("\n").some(isPinLine);
    const r = rewritePins(f, body, o.sha, o.tag);
    if (r.changes.length)
      files.push({ file: f, text: r.text, changes: r.changes });
  }
  // the release a set renders its pipelines from: `standard.values.engineRef` of the config
  const config = await reader.readFile(CONFIG_FILE);
  if (config !== undefined) {
    const r = rewriteValuePin(CONFIG_FILE, config, o.sha, o.tag);
    pinned ||= r.found;
    if (r.changes.length)
      files.push({
        file: CONFIG_FILE,
        text: r.text,
        changes: r.changes,
        render: true,
      });
  }
  // the shared package: a root package.json dependency on a folder of the engine repository
  const pkg = await reader.readFile(DEPENDENCY_FILE);
  if (pkg !== undefined && dependencyPins(pkg).length) {
    pinned = true;
    const r = rewriteDependencyPins(DEPENDENCY_FILE, pkg, o.sha);
    if (r.changes.length) {
      const root = await reader.listDir(".");
      files.push({
        file: DEPENDENCY_FILE,
        text: r.text,
        changes: [],
        dependencies: r.changes,
        lockfile: root.includes(LOCKFILE) ? LOCKFILE : undefined,
      });
    }
  }
  if (!pinned) return { files, pinned };
  // the declared engine range must contain the release
  for (const f of RANGE_FILES) {
    const body = await reader.readFile(f);
    const range = body === undefined ? undefined : declaredRange(f, body);
    if (range === undefined) continue;
    const parsedRange = parseRange(range);
    if (
      "comparators" in parsedRange &&
      satisfies(o.version, parsedRange.comparators)
    )
      continue;
    const wider = o.widenRange ? widenRange(range, o.version) : undefined;
    if (wider === undefined || body === undefined)
      return {
        files,
        pinned,
        blocked: `${f} declares engine ${range}, which excludes ${o.tag}${o.widenRange ? " and cannot be widened (the release is below its lower bound)" : ": move the range deliberately, or pass --widen-range to raise its upper bound"}`,
      };
    files.push({
      file: f,
      text: body.replace(range, wider),
      changes: [],
      range: { from: range, to: wider },
    });
  }
  return { files, pinned };
}

/** `source` says whether the fleet file names the repository or a `discover` rule found it. */
type RepoBump = (
  | {
      slug: string;
      status: "bump";
      base: string;
      baseSha: string;
      files: FileBump[];
    }
  | {
      slug: string;
      status: "up-to-date" | "no-callers" | "not-selected" | "pending";
    }
  | { slug: string; status: "blocked" | "unreachable"; reason: string }
) & { source: EntrySource };

export interface BumpPlan {
  tag: string;
  sha: string;
  repos: RepoBump[];
  /** One report per `discover` rule (absent without rules); an unreachable rule is named, never skipped. */
  discovery?: DiscoveryRuleReport[];
}

export interface BumpOptions {
  fleetFile: string;
  /** The release tag (`v1.26.0`). */
  to: string;
  /** Only these `owner/name` slugs; the rest are listed as `not-selected`. */
  only?: string[] | undefined;
  /** Raise an excluded upper bound of a declared engine range instead of blocking. */
  widenRange?: boolean | undefined;
  github: BumpGithub;
  readFile?: (p: string) => string;
  /**
   * The seam `discover:` rules list an organisation through (the fleet reader's
   * `fetchText`). Without it a fleet with rules reports each one unreachable.
   */
  fetchText?: (url: string, headers: Record<string, string>) => Promise<string>;
  env?: NodeJS.ProcessEnv;
}

/** Everything a bump would write, read from GitHub; nothing is written. */
export async function planBump(o: BumpOptions): Promise<BumpPlan> {
  const version = parseVersion(o.to);
  if (!version || o.to.includes("+"))
    throw new Error(
      `--to \`${o.to}\` is not a release tag (\`v1.26.0\`, \`v1.26.0-rc.1\`)`,
    );
  const text = (o.readFile ?? ((p: string) => fs.readFileSync(p, "utf8")))(
    path.resolve(o.fleetFile),
  );
  const parsed = parseFleetText(text, o.fleetFile);
  if (!parsed.fleet) throw new Error(parsed.errors.join("\n"));
  const sha = await o.github
    .tagCommit(ENGINE_REPO, o.to)
    .catch((e: unknown) => {
      throw new Error(
        `cannot resolve release ${o.to} of ${ENGINE_REPO} to a commit (${(e as Error).message})`,
      );
    });
  if (!isSha(sha))
    throw new Error(`release ${o.to} resolved to \`${sha}\`, not a commit`);

  const only = o.only?.map((s) => normaliseRepoUrl(s)?.slug ?? s);
  // The entries the fleet really has: the explicit list plus what `discover`
  // rules joined (the same expansion `fleet status` reads).
  const expanded = await fleetEntries(parsed.fleet, {
    fetchText:
      o.fetchText ??
      (async () => {
        throw new Error("no GitHub listing is available to this run");
      }),
    env: o.env ?? process.env,
  });
  const repos: RepoBump[] = [];
  for (const { repo: entry, source } of expanded.entries) {
    const id = normaliseRepoUrl(entry.url)!;
    const label = entry.enabled ? id.slug : `${id.slug} (disabled)`;
    if (only && !only.includes(id.slug)) {
      repos.push({ slug: label, status: "not-selected", source });
      continue;
    }
    try {
      const base = isSha(entry.ref)
        ? await o.github.defaultBranch(id.slug)
        : entry.ref;
      const baseSha = await o.github.branchHead(id.slug, base);
      const planned = await planRepoFiles(
        {
          listDir: (dir) => o.github.listDir(id.slug, baseSha, dir),
          readFile: (file) => o.github.readFile(id.slug, baseSha, file),
        },
        { version, tag: o.to, sha, widenRange: o.widenRange },
      );
      if (!planned.pinned)
        repos.push({ slug: label, status: "no-callers", source });
      else if (planned.blocked)
        repos.push({
          slug: label,
          status: "blocked",
          reason: planned.blocked,
          source,
        });
      else if (planned.files.length === 0)
        repos.push({ slug: label, status: "up-to-date", source });
      else
        repos.push({
          slug: label,
          status: "bump",
          base,
          baseSha,
          files: planned.files,
          source,
        });
    } catch (e) {
      repos.push({
        slug: label,
        status: "unreachable",
        reason: (e as Error).message,
        source,
      });
    }
  }
  // Found by a `plan-only` rule: not entries, not bumped, but never silent.
  for (const f of expanded.pending)
    repos.push({
      slug: f.slug,
      status: only && !only.includes(f.slug) ? "not-selected" : "pending",
      source: "discovered",
    });
  return {
    tag: o.to,
    sha,
    repos,
    ...(expanded.discovery.length ? { discovery: expanded.discovery } : {}),
  };
}

// ── one checkout, in place ──────────────────────────────────────────────────

export interface LocalBumpOptions {
  /** The repository's checkout. */
  dir: string;
  to: string;
  /** The release's commit, when known; otherwise `tagCommit` resolves the tag. */
  sha?: string | undefined;
  tagCommit?: ((repo: string, tag: string) => Promise<string>) | undefined;
  widenRange?: boolean | undefined;
}

/** A repository's own checkout read from disk: files only, no git, no GitHub. */
function localReader(dir: string): RepoReader {
  const at = (rel: string) => path.join(dir, rel);
  return {
    async listDir(sub) {
      const d = at(sub);
      if (!fs.existsSync(d)) return [];
      return fs
        .readdirSync(d, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => (sub === "." ? e.name : path.posix.join(sub, e.name)));
    },
    async readFile(rel) {
      const f = at(rel);
      return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : undefined;
    },
  };
}

/**
 * The plan for ONE checkout (`fleet bump --dir`): the files it would write, read
 * from disk; `applyLocalBump` writes them. For a repository whose rule is a direct
 * push to its trunk (no pull request), this is the bump: run it, `pnpm install`
 * when a dependency pin moved, run the repository's checks, push.
 */
export async function planLocalBump(o: LocalBumpOptions): Promise<BumpPlan> {
  const version = parseVersion(o.to);
  if (!version || o.to.includes("+"))
    throw new Error(
      `--to \`${o.to}\` is not a release tag (\`v1.26.0\`, \`v1.26.0-rc.1\`)`,
    );
  if (o.sha !== undefined && !isSha(o.sha))
    throw new Error(`--sha \`${o.sha}\` is not a 40-character commit`);
  const sha =
    o.sha ??
    (await (
      o.tagCommit ??
      (async () => {
        throw new Error("no GitHub seam resolves the release tag; pass --sha");
      })
    )(ENGINE_REPO, o.to));
  if (!isSha(sha))
    throw new Error(`release ${o.to} resolved to \`${sha}\`, not a commit`);
  const dir = path.resolve(o.dir);
  const slug = path.basename(dir);
  const planned = await planRepoFiles(localReader(dir), {
    version,
    tag: o.to,
    sha,
    widenRange: o.widenRange,
  });
  const repo: RepoBump = !planned.pinned
    ? { slug, status: "no-callers", source: "explicit" }
    : planned.blocked
      ? { slug, status: "blocked", reason: planned.blocked, source: "explicit" }
      : planned.files.length === 0
        ? { slug, status: "up-to-date", source: "explicit" }
        : {
            slug,
            status: "bump",
            base: "the working tree",
            baseSha: "local",
            files: planned.files,
            source: "explicit",
          };
  return { tag: o.to, sha, repos: [repo] };
}

/** Writes a local plan's files into the checkout; the paths written. */
export function applyLocalBump(plan: BumpPlan, dir: string): string[] {
  const written: string[] = [];
  for (const r of plan.repos) {
    if (r.status !== "bump") continue;
    for (const f of r.files) {
      fs.writeFileSync(path.join(path.resolve(dir), f.file), f.text);
      written.push(f.file);
    }
  }
  return written;
}

// ── applying it ─────────────────────────────────────────────────────────────

export type BumpOutcome =
  | { slug: string; result: "opened" | "exists"; url: string }
  | { slug: string; result: "failed"; reason: string };

export const bumpBranch = (tag: string) => `orchestrator/bump-${tag}`;

/**
 * One branch and one pull request per repository that has something to change.
 *
 * Where a repository stands is read from GitHub on every run (`bump-pr-lifecycle.ts`): a branch
 * an earlier run left without a pull request (it died after creating it, or the pull request
 * was closed unmerged) is reset to the base and finished, never a failure on every later run.
 */
export async function openBumpPrs(
  plan: BumpPlan,
  github: BumpGithub,
): Promise<BumpOutcome[]> {
  const out: BumpOutcome[] = [];
  for (const r of plan.repos) {
    if (r.status !== "bump") continue;
    const slug = r.slug.replace(/ \(disabled\)$/, "");
    const branch = bumpBranch(plan.tag);
    const title = `chore(deps): move orchestrator to ${plan.tag}`;
    try {
      const open = await github.findPull(slug, branch);
      if (open) {
        out.push({ slug: r.slug, result: "exists", url: open });
        continue;
      }
      const state = bumpPrStateOf({
        openPull: false,
        branch: await github.branchExists(slug, branch),
      });
      let url: string | undefined;
      const perform: Record<BumpPrEffect, () => Promise<void>> = {
        "create-branch": () => github.createBranch(slug, branch, r.baseSha),
        // What an earlier run left on the branch is dropped: the files are written again on the base.
        "reset-branch": () => github.resetBranch(slug, branch, r.baseSha),
        "write-files": async () => {
          for (const f of r.files)
            await github.writeFile(slug, branch, f.file, f.text, title);
        },
        "open-pull": async () => {
          url = await github.openPull(slug, {
            head: branch,
            base: r.base,
            title,
            body: prBody(plan, r.files),
          });
        },
      };
      for (const effect of bumpPrEffects(state)) await perform[effect]();
      if (url === undefined)
        throw new Error(`no pull request was opened from ${branch}`);
      out.push({ slug: r.slug, result: "opened", url });
    } catch (e) {
      out.push({
        slug: r.slug,
        result: "failed",
        reason: (e as Error).message,
      });
    }
  }
  return out;
}

function prBody(plan: BumpPlan, files: FileBump[]): string {
  const lines = [
    `Moves this repository's engine pins to ${plan.tag} (\`${plan.sha}\`).`,
    "",
    ...files.flatMap((f) => [
      ...f.changes.map(
        (c) =>
          `- \`${f.file}\` line ${c.line}: \`${c.from.slice(0, 12)}\` -> \`${c.to.slice(0, 12)}\``,
      ),
      ...(f.range
        ? [
            `- \`${f.file}\`: engine range \`${f.range.from}\` -> \`${f.range.to}\``,
          ]
        : []),
      ...(f.dependencies ?? []).map(
        (d) =>
          `- \`${f.file}\`: \`${d.name}\` \`${d.from.slice(0, 12)}\` -> \`${d.to.slice(0, 12)}\``,
      ),
      ...(f.render
        ? [
            `- \`${f.file}\` moved \`standard.values.engineRef\`: run \`hq standard sync --write\` with this release on this branch and commit what it renders, so the rendered pipelines follow the new templates`,
          ]
        : []),
      ...(f.lockfile
        ? [
            `- \`${f.lockfile}\` is NOT updated here: run \`pnpm install\` on this branch and commit it before merging, or the frozen install fails`,
          ]
        : []),
    ]),
    "",
    "Opened by `hq fleet bump`. Review the diff, let the repository's own checks run, then merge.",
  ];
  return lines.join("\n");
}

// ── the report ──────────────────────────────────────────────────────────────

export function renderBump(
  plan: BumpPlan,
  outcomes: BumpOutcome[] | undefined,
): string {
  const lines = [
    `release ${plan.tag} = ${plan.sha}: ${plan.repos.length} repo(s)${outcomes ? "" : " — dry run, nothing is written (--open-prs opens the pull requests)"}`,
  ];
  for (const r of plan.repos) {
    const name = r.source === "discovered" ? `${r.slug} [discovered]` : r.slug;
    switch (r.status) {
      case "bump":
        lines.push(`  ${name}: ${r.files.length} file(s) on ${r.base}`);
        for (const f of r.files) {
          for (const c of f.changes)
            lines.push(
              `    ${f.file}:${c.line}  ${c.from.slice(0, 12)} -> ${c.to.slice(0, 12)}`,
            );
          if (f.range)
            lines.push(
              `    ${f.file}  engine ${f.range.from} -> ${f.range.to}`,
            );
          for (const d of f.dependencies ?? [])
            lines.push(
              `    ${f.file}  ${d.name}  ${d.from.slice(0, 12)} -> ${d.to.slice(0, 12)}`,
            );
          if (f.render)
            lines.push(
              "    then: hq standard sync --write (renders the pipelines again), and commit it with the pin",
            );
          if (f.lockfile)
            lines.push(
              `    then: pnpm install (refreshes ${f.lockfile}), and commit it with the pins`,
            );
        }
        break;
      case "up-to-date":
        lines.push(`  ${name}: already on ${plan.tag}`);
        break;
      case "no-callers":
        lines.push(`  ${name}: no caller workflow pins the engine`);
        break;
      case "not-selected":
        lines.push(`  ${name}: not selected (--repos)`);
        break;
      case "pending":
        lines.push(
          `  ${name}: found by a discover rule, not joined (autoJoin: plan-only), not bumped`,
        );
        break;
      case "blocked":
        lines.push(`  ${name}: BLOCKED — ${r.reason}`);
        break;
      case "unreachable":
        lines.push(`  ${name}: UNREACHABLE — ${r.reason}`);
        break;
    }
  }
  for (const d of plan.discovery ?? [])
    lines.push(`  ${renderDiscoveryLine(d)}`);
  for (const o of outcomes ?? [])
    lines.push(
      o.result === "failed"
        ? `  ${o.slug}: FAILED — ${o.reason}`
        : `  ${o.slug}: pull request ${o.result === "opened" ? "opened" : "already open"} ${o.url}`,
    );
  return lines.join("\n");
}

/** Whether the bump left anything undone: an unreadable or blocked repository, an unreachable `discover` rule, or a pull request that failed. */
export function bumpIncomplete(
  plan: BumpPlan,
  outcomes: BumpOutcome[] | undefined,
): boolean {
  return (
    plan.repos.some(
      (r) => r.status === "blocked" || r.status === "unreachable",
    ) ||
    // a rule whose listing failed may hide repositories this bump never saw
    (plan.discovery ?? []).some((d) => d.status === "unreachable") ||
    (outcomes ?? []).some((o) => o.result === "failed")
  );
}

// ── GitHub's REST API behind the seam ──────────────────────────────────────

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** `BumpGithub` over `fetch`, with the caller's own token. */
export function restGithub(
  fetch: FetchLike,
  token: string | undefined,
): BumpGithub {
  const base = "https://api.github.com";
  const call = async (
    method: string,
    p: string,
    body?: unknown,
    accept = "application/vnd.github+json",
  ) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return {
      status: res.status,
      ok: res.ok,
      text: await res.text(),
      method,
      p,
    };
  };
  type Answer = Awaited<ReturnType<typeof call>>;
  const must = (a: Answer): Answer => {
    if (!a.ok) throw new Error(`${a.method} ${a.p} -> HTTP ${a.status}`);
    return a;
  };
  const json = <T>(a: Answer) => JSON.parse(must(a).text) as T;
  return {
    async tagCommit(repo, tag) {
      const ref = json<{ object: { type: string; sha: string } }>(
        await call("GET", `/repos/${repo}/git/ref/tags/${enc(tag)}`),
      );
      if (ref.object.type !== "tag") return ref.object.sha;
      return json<{ object: { sha: string } }>(
        await call("GET", `/repos/${repo}/git/tags/${ref.object.sha}`),
      ).object.sha;
    },
    async defaultBranch(repo) {
      return json<{ default_branch: string }>(
        await call("GET", `/repos/${repo}`),
      ).default_branch;
    },
    async branchHead(repo, branch) {
      return json<{ object: { sha: string } }>(
        await call("GET", `/repos/${repo}/git/ref/heads/${enc(branch)}`),
      ).object.sha;
    },
    async listDir(repo, ref, dir) {
      // `.` is the repository's root: the API lists it at an empty path
      const a = await call(
        "GET",
        `/repos/${repo}/contents/${dir === "." ? "" : enc(dir)}?ref=${encodeURIComponent(ref)}`,
      );
      if (a.status === 404) return [];
      return json<{ type: string; path: string }[]>(a)
        .filter((e) => e.type === "file")
        .map((e) => e.path);
    },
    async readFile(repo, ref, file) {
      const a = await call(
        "GET",
        `/repos/${repo}/contents/${enc(file)}?ref=${encodeURIComponent(ref)}`,
        undefined,
        "application/vnd.github.raw+json",
      );
      if (a.status === 404) return undefined;
      return must(a).text;
    },
    async findPull(repo, branch) {
      const a = await call(
        "GET",
        `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`,
      );
      return json<{ html_url: string }[]>(a)[0]?.html_url;
    },
    async branchExists(repo, branch) {
      const a = await call(
        "GET",
        `/repos/${repo}/git/ref/heads/${enc(branch)}`,
      );
      if (a.status === 404) return false;
      must(a);
      return true;
    },
    async createBranch(repo, branch, fromSha) {
      must(
        await call("POST", `/repos/${repo}/git/refs`, {
          ref: `refs/heads/${branch}`,
          sha: fromSha,
        }),
      );
    },
    async resetBranch(repo, branch, toSha) {
      must(
        await call("PATCH", `/repos/${repo}/git/refs/heads/${enc(branch)}`, {
          sha: toSha,
          force: true,
        }),
      );
    },
    async writeFile(repo, branch, file, content, message) {
      const cur = json<{ sha: string }>(
        await call(
          "GET",
          `/repos/${repo}/contents/${enc(file)}?ref=${encodeURIComponent(branch)}`,
        ),
      );
      must(
        await call("PUT", `/repos/${repo}/contents/${enc(file)}`, {
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          branch,
          sha: cur.sha,
        }),
      );
    },
    async openPull(repo, pr) {
      return json<{ html_url: string }>(
        await call("POST", `/repos/${repo}/pulls`, pr),
      ).html_url;
    },
  };
}
