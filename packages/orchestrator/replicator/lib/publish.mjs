// Publishes one exported release to a target repository, as one commit: the functions the `publish` verb
// runs (`../publish.mjs`) and the tests call. Plain Node 22, no dependency, no `import.meta`.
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
import { SOURCE_MARKER } from "./config.mjs";
import {
  assertNotes,
  assertPublicText,
  changelogSection,
  commitMessage,
  prependChangelog,
  scrubChangelog,
} from "./notes.mjs";

const SAFE_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

// Who the release's commit and its tag are by. Given to EVERY git call here: a runner has no
// identity of its own, and an annotated tag needs one as much as a commit does.
const IDENTITY = [
  "-c",
  "user.name=release",
  "-c",
  "user.email=release@hq.invalid",
];

function git(cwd, args, opts = {}) {
  return execFileSync("git", [...IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    ...opts,
  });
}

/** Whether a ref exists in the repository (git exits non-zero for a missing one; that is an answer, not an error). */
function refExists(cwd, ref) {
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
function credentialArgs(remote) {
  if (!/^https:\/\//.test(remote)) return [];
  const helper =
    '!f() { echo username=x-access-token; echo "password=$CN_PUBLISH_TOKEN"; }; f';
  return ["-c", `credential.helper=${helper}`];
}

/** The message of the release commit, from the notes file (`- subject` lines, or nothing). */
export function releaseMessage({ tag, notes, deny = [] }) {
  return assertPublicText(
    commitMessage({ tag, notes: assertNotes(notes ?? "", deny) }),
    "the commit message",
    deny,
  );
}

/** Whether a commit message of the target is the release of `tag` (the earlier format named it by a trailer too). */
/**
 * The commit of main that makes a release in today's form (its subject is `release <tag>` and its message
 * names the tag), or null: the one a publish that pushed main and lost the tag left behind. A commit that
 * names the release the old way is not one: those targets hold no tag by design.
 */
function releaseCommitOnMain(repo, tag) {
  if (!refExists(repo, "origin/main")) return null;
  const escaped = tag.replace(/[.+]/g, "\\$&");
  const found = git(
    repo,
    [
      "log",
      "origin/main",
      "--extended-regexp",
      `--grep=^Source[ -][Tt]ag: ${escaped}$`,
      "--format=%H%x09%s",
    ],
    { encoding: "utf8" },
  )
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([, subject]) => subject === `release ${tag}`);
  return found ? found[0] : null;
}

function isRelease(message, tag) {
  const escaped = tag.replace(/[.+]/g, "\\$&");
  return new RegExp(`^Source[ -][Tt]ag: ${escaped}$`, "m").test(message);
}

const CHANGELOG = "CHANGELOG.md";

/** Reads the export's marker; the tag must match the one being published. */
export function readSource(dir, tag) {
  const marker = path.join(dir, SOURCE_MARKER);
  if (!existsSync(marker))
    throw new Error(`the export has no ${SOURCE_MARKER}; export it first`);
  const { source } = JSON.parse(readFileSync(marker, "utf8"));
  if (!source?.tag) throw new Error("the source marker names no tag");
  if (source.tag !== tag)
    throw new Error(`the export is of ${source.tag}, not ${tag}`);
  return source;
}

/** A clone of the target with the export's tree in place of its files, and the commit made. */
export function stage({
  dir,
  remote,
  tag,
  source,
  notes,
  mode,
  env,
  deny = [],
}) {
  const work = mkdtempSync(path.join(os.tmpdir(), "cn-publish-"));
  const cargs = credentialArgs(remote);
  git(work, [...cargs, "clone", "--quiet", remote, "repo"], { env });
  const repo = path.join(work, "repo");
  // An empty target has no main yet: the first release becomes its first commit.
  if (refExists(repo, "origin/main"))
    git(repo, ["checkout", "--quiet", "-B", "main", "origin/main"]);
  else git(repo, ["checkout", "--quiet", "--orphan", "main"]);
  const log = git(repo, ["log", "--format=%B%x00", "--all"], {
    encoding: "utf8",
  });
  if (log.split("\0").some((m) => isRelease(m, tag)))
    return {
      work,
      repo,
      skipped: true,
      commit: releaseCommitOnMain(repo, tag),
    };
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
  const clean = assertNotes(notes ?? "", deny);
  // The section and the message are written after the gate ran over the export, so they are checked
  // here, as the whole text they put in the copy.
  const section = assertPublicText(
    changelogSection({
      tag,
      date: String(source.committedAt ?? "").slice(0, 10) || "undated",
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
  const commit = git(repo, ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { work, repo, skipped: false, commit, message };
}

export function publish({
  dir,
  tag,
  remote,
  mode = "push",
  notes,
  dryRun = false,
  deny = [],
  env = process.env,
}) {
  if (!SAFE_TAG.test(tag)) throw new Error(`not a release tag: ${tag}`);
  if (mode !== "push" && mode !== "branch")
    throw new Error(`mode must be push or branch: ${mode}`);
  const source = readSource(dir, tag);
  const s = stage({ dir, remote, tag, source, notes, mode, env, deny });
  try {
    if (s.skipped) {
      // A publish that pushed main and then lost the tag push (the remote refused it) leaves the release
      // commit without its tag, and a plain re-run would skip it for ever: tag that commit, nothing more.
      if (
        mode === "push" &&
        !dryRun &&
        s.commit &&
        !refExists(s.repo, `refs/tags/${tag}`)
      ) {
        git(s.repo, ["tag", "-a", tag, "-m", `release ${tag}`, s.commit]);
        git(
          s.repo,
          [...credentialArgs(remote), "push", "--quiet", "origin", tag],
          {
            env,
          },
        );
        return {
          status: "published",
          commit: s.commit,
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
        commit: s.commit,
        subject: `release ${tag}`,
        message: s.message,
        files: git(s.repo, ["ls-files"], { encoding: "utf8" })
          .split("\n")
          .filter(Boolean).length,
      };
    const cargs = credentialArgs(remote);
    if (mode === "push") {
      git(
        s.repo,
        [...cargs, "push", "--quiet", "origin", "HEAD:refs/heads/main"],
        { env },
      );
      git(s.repo, ["tag", "-a", tag, "-m", `release ${tag}`, s.commit]);
      git(s.repo, [...cargs, "push", "--quiet", "origin", tag], { env });
      return { status: "published", commit: s.commit, tag, branch: "main" };
    }
    git(
      s.repo,
      [...cargs, "push", "--quiet", "origin", `HEAD:refs/heads/upgrade/${tag}`],
      { env },
    );
    return {
      status: "published",
      commit: s.commit,
      tag,
      branch: `upgrade/${tag}`,
    };
  } finally {
    rmSync(s.work, { recursive: true, force: true });
  }
}
