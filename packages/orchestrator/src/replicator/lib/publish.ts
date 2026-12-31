// Publishes one exported release to a target repository, as one commit: the functions the `publish` verb
// runs (`../publish.ts`) and the tests call. Plain Node 22, no dependency, no `import.meta`.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { SOURCE_MARKER } from "./config.ts";
import {
  assertNotes,
  assertPublicText,
  changelogSection,
  commitMessage,
  prependChangelog,
  scrubChangelog,
  type Refusal,
} from "./notes.ts";

const SAFE_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

// Who the release's commit and its tag are by. Given to EVERY git call here: a runner has no
// identity of its own, and an annotated tag needs one as much as a commit does.
const IDENTITY = [
  "-c",
  "user.name=release",
  "-c",
  "user.email=release@hq.invalid",
];

function git(
  cwd: string,
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; input?: string } = {},
): string {
  return execFileSync("git", [...IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    ...opts,
  });
}

/** Whether a ref exists in the repository (git exits non-zero for a missing one; that is an answer, not an error). */
function refExists(cwd: string, ref: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "-q", ref], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/** The credential helper for an https remote: reads the token from the environment, prints it to git only. */
function credentialArgs(remote: string): string[] {
  if (!/^https:\/\//.test(remote)) return [];
  const helper =
    '!f() { echo username=x-access-token; echo "password=$CN_PUBLISH_TOKEN"; }; f';
  return ["-c", `credential.helper=${helper}`];
}

/** The message of the release commit, from the notes file (`- subject` lines, or nothing). */
export function releaseMessage({
  tag,
  notes = "",
  deny = [],
}: {
  tag: string;
  notes?: string | undefined;
  deny?: readonly Refusal[];
}): string {
  return assertPublicText(
    commitMessage({ tag, notes: assertNotes(notes, deny) }),
    "the commit message",
    deny,
  );
}

/** The commit that made a release: its message names the tag. Read from `ref`, or from every ref. */
function releaseCommit(repo: string, tag: string, ref = "--all") {
  const escaped = tag.replace(/[.+]/g, "\\$&");
  const found = git(repo, [
    "log",
    ref,
    "--extended-regexp",
    `--grep=^Source tag: ${escaped}$`,
    "--format=%H",
  ]);
  return found.split("\n", 1)[0] || null;
}

const CHANGELOG = "CHANGELOG.md";

/** What the export's marker says it was made from. */
interface ExportSource {
  tag: string;
  committedAt?: string;
}

/** Reads the export's marker; the tag must match the one being published. */
function readSource(dir: string, tag: string): ExportSource {
  const marker = path.join(dir, SOURCE_MARKER);
  if (!existsSync(marker))
    throw new Error(`the export has no ${SOURCE_MARKER}; export it first`);
  const { source }: { source?: ExportSource } = JSON.parse(
    readFileSync(marker, "utf8"),
  );
  if (!source?.tag) throw new Error("the source marker names no tag");
  if (source.tag !== tag)
    throw new Error(`the export is of ${source.tag}, not ${tag}`);
  return source;
}

export interface PublishOptions {
  /** The exported copy. */
  dir: string;
  tag: string;
  remote: string;
  /**
   * `push`: the target's main gets the release commit and the tag. `branch`: the release goes to
   * `upgrade/<tag>` only.
   */
  mode?: "push" | "branch" | undefined;
  notes?: string | undefined;
  /** Makes the commit and pushes nothing. */
  dryRun?: boolean | undefined;
  /** What the published texts must not carry. */
  deny?: readonly Refusal[];
  env?: NodeJS.ProcessEnv;
}

export type PublishResult =
  | { status: "skipped"; reason: string }
  | {
      status: "dry-run";
      commit: string;
      subject: string;
      message: string;
      files: number;
    }
  | {
      status: "published";
      commit: string;
      tag: string;
      branch: string;
      repaired?: true;
    };

/** The clone a release is made in. */
interface StagedRelease {
  work: string;
  repo: string;
  release:
    | { made: true; commit: string; message: string }
    /** The target already holds the release; `commit` is the one on its main, if it is there. */
    | { made: false; commit: string | null };
}

/** A clone of the target with the export's tree in place of its files, and the commit made. */
function stage(
  source: ExportSource,
  {
    dir,
    remote,
    tag,
    notes = "",
    mode,
    env = process.env,
    deny = [],
  }: PublishOptions,
): StagedRelease {
  const work = mkdtempSync(path.join(os.tmpdir(), "cn-publish-"));
  const cargs = credentialArgs(remote);
  git(work, [...cargs, "clone", "--quiet", "--", remote, "repo"], { env });
  const repo = path.join(work, "repo");
  // An empty target has no main yet: the first release becomes its first commit.
  if (refExists(repo, "origin/main"))
    git(repo, ["checkout", "--quiet", "-B", "main", "origin/main"]);
  else git(repo, ["checkout", "--quiet", "--orphan", "main"]);
  if (releaseCommit(repo, tag)) {
    const commit = refExists(repo, "origin/main")
      ? releaseCommit(repo, tag, "origin/main")
      : null;
    return { work, repo, release: { made: false, commit } };
  }
  if (mode === "branch")
    git(repo, ["checkout", "--quiet", "-B", `upgrade/${tag}`]);
  // The changelog the target already holds, read before its files are replaced.
  const earlier = existsSync(path.join(repo, CHANGELOG))
    ? readFileSync(path.join(repo, CHANGELOG), "utf8")
    : null;
  for (const entry of readdirSync(repo)) {
    if (entry === ".git") continue;
    rmSync(path.join(repo, entry), { recursive: true, force: true });
  }
  for (const entry of readdirSync(dir))
    cpSync(path.join(dir, entry), path.join(repo, entry), {
      recursive: true,
      verbatimSymlinks: true,
    });
  const header = existsSync(path.join(repo, CHANGELOG))
    ? readFileSync(path.join(repo, CHANGELOG), "utf8")
    : "# Changelog\n";
  const clean = assertNotes(notes, deny);
  // The section and the message are written after the gate ran over the export, so they are checked
  // here, as the whole text they put in the copy.
  const section = assertPublicText(
    changelogSection({
      tag,
      date: source.committedAt?.slice(0, 10) ?? "undated",
      notes: clean,
    }),
    "the changelog section",
    deny,
  );
  const message = releaseMessage({ tag, notes: clean, deny });
  writeFileSync(
    path.join(repo, CHANGELOG),
    prependChangelog({
      header,
      previous: earlier === null ? null : scrubChangelog(earlier, deny),
      section,
      tag,
    }),
  );
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "--quiet", "--allow-empty", "-F", "-"], {
    input: message,
  });
  const commit = git(repo, ["rev-parse", "HEAD"]).trim();
  return { work, repo, release: { made: true, commit, message } };
}

/** Publishes the release. A target that already holds it is left as it is. */
export function publish(options: PublishOptions): PublishResult {
  const {
    dir,
    tag,
    remote,
    mode = "push",
    dryRun = false,
    env = process.env,
  } = options;
  if (!SAFE_TAG.test(tag)) throw new Error(`not a release tag: ${tag}`);
  const { work, repo, release } = stage(readSource(dir, tag), {
    ...options,
    mode,
  });
  const push = (ref: string) =>
    git(repo, [...credentialArgs(remote), "push", "--quiet", "origin", ref], {
      env,
    });
  const pushTag = (commit: string) => {
    git(repo, ["tag", "-a", tag, "-m", `release ${tag}`, commit]);
    push(tag);
  };
  try {
    const { commit } = release;
    if (!release.made) {
      // A publish that pushed main and then lost the tag push (the remote refused it) leaves the release
      // commit without its tag, and a plain re-run would skip it for ever: tag that commit, nothing more.
      if (
        mode === "push" &&
        !dryRun &&
        commit &&
        !refExists(repo, `refs/tags/${tag}`)
      ) {
        pushTag(commit);
        return {
          status: "published",
          commit,
          tag,
          branch: "main",
          repaired: true,
        };
      }
      return { status: "skipped", reason: `${tag} is already published` };
    }
    if (dryRun)
      return {
        status: "dry-run",
        commit: release.commit,
        subject: `release ${tag}`,
        message: release.message,
        files: git(repo, ["ls-files"]).split("\n").filter(Boolean).length,
      };
    const branch = mode === "push" ? "main" : `upgrade/${tag}`;
    push(`HEAD:refs/heads/${branch}`);
    if (mode === "push") pushTag(release.commit);
    return { status: "published", commit: release.commit, tag, branch };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
