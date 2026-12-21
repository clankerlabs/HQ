// The publisher, executed against local bare repositories: a first release, an idempotent re-run,
// a second release as a second commit, branch mode that leaves main alone, a dry run that pushes
// nothing, and the token that is never in the remote's URL. Run by `node --test`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { notes, publisher } from "./engine";

const { noteList, selectSubjects } = notes;
const { publish, releaseMessage } = publisher;

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
};
const sh = (cwd: string, args: string[], input?: string) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", input });

function bare() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cn-target-"));
  sh(dir, ["init", "-q", "--bare", "-b", "main", "."]);
  return dir;
}

/** An export directory for a tag: a tree, the marker. */
function exportFor(tag: string, body: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cn-export-"));
  mkdirSync(path.join(dir, ".replica"), { recursive: true });
  writeFileSync(
    path.join(dir, ".replica", "source.json"),
    JSON.stringify({
      source: {
        tag,
        committedAt: "2026-12-05T10:00:00Z",
      },
    }),
  );
  writeFileSync(path.join(dir, "README.md"), `release ${body}\n`);
  return dir;
}

test("the commit says release <tag>, lists the notes, names the source tag and nothing else", () => {
  const m = releaseMessage({
    tag: "v1.2.3",
    notes: "- fix(orchestrator): the plan verb prints a plan\n",
  });
  assert.equal(
    m,
    "release v1.2.3\n\n- fix(orchestrator): the plan verb prints a plan\n\nSource tag: v1.2.3\n",
  );
  assert.doesNotMatch(m, /Source-Commit|Co-Authored-By|Claude-Session/);
  // Notes that are anything but note lines are refused, so a commit message cannot be passed through.
  assert.throws(
    () =>
      releaseMessage({
        tag: "v1.2.3",
        notes: "Fixes X.\n\nCo-Authored-By: a <a@example.test>",
      }),
    /not a notes line/,
  );
});

test("the first release is the first commit of an empty target, tagged; a re-run publishes nothing", () => {
  const target = bare();
  const dir = exportFor("v1.0.0", "one");
  try {
    const first = publish({
      dir,
      tag: "v1.0.0",
      remote: target,
      mode: "push",
      notes: "- feat(orchestrator): the first release\n",
    });
    assert.equal(first.status, "published");
    assert.equal(sh(target, ["rev-list", "--count", "main"]).trim(), "1");
    assert.equal(sh(target, ["tag", "--list"]).trim(), "v1.0.0");
    assert.match(
      sh(target, ["log", "-1", "--format=%s", "main"]),
      /^release v1\.0\.0\n$/,
    );
    const body = sh(target, ["log", "-1", "--format=%B", "main"]);
    assert.match(body, /Source tag: v1\.0\.0/);
    assert.doesNotMatch(
      body,
      /b{40}|Source-Commit/,
      "the source's commit id is not in the public commit",
    );
    const again = publish({ dir, tag: "v1.0.0", remote: target, mode: "push" });
    assert.equal(again.status, "skipped");
    assert.equal(
      sh(target, ["rev-list", "--count", "main"]).trim(),
      "1",
      "no second commit for the same tag",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("a release whose tag push was lost is tagged by the next run, on its own commit, and nothing else is pushed", () => {
  const target = bare();
  const dir = exportFor("v1.0.0", "one");
  try {
    publish({ dir, tag: "v1.0.0", remote: target, mode: "push" });
    const commit = sh(target, ["rev-parse", "main"]).trim();
    // The state a refused tag push leaves: main holds the release, the tag is not there.
    sh(target, ["tag", "-d", "v1.0.0"]);
    assert.equal(sh(target, ["tag", "--list"]).trim(), "");
    const repaired = publish({
      dir,
      tag: "v1.0.0",
      remote: target,
      mode: "push",
    });
    assert.equal(repaired.status, "published");
    assert.equal(repaired.commit, commit);
    assert.equal(sh(target, ["rev-parse", "v1.0.0^{commit}"]).trim(), commit);
    assert.equal(
      sh(target, ["rev-list", "--count", "main"]).trim(),
      "1",
      "the repair makes no second commit",
    );
    assert.equal(
      publish({ dir, tag: "v1.0.0", remote: target, mode: "push" }).status,
      "skipped",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("a second release is a second commit on main, with its own tag", () => {
  const target = bare();
  const one = exportFor("v1.0.0", "one");
  const two = exportFor("v1.1.0", "two");
  try {
    publish({ dir: one, tag: "v1.0.0", remote: target, mode: "push" });
    const r = publish({
      dir: two,
      tag: "v1.1.0",
      remote: target,
      mode: "push",
    });
    assert.equal(r.status, "published");
    assert.equal(sh(target, ["rev-list", "--count", "main"]).trim(), "2");
    assert.equal(
      sh(target, ["show", "main:README.md"]),
      "release two\n",
      "main carries the second release tree",
    );
    assert.deepEqual(sh(target, ["tag", "--list"]).trim().split("\n").sort(), [
      "v1.0.0",
      "v1.1.0",
    ]);
  } finally {
    rmSync(one, { recursive: true, force: true });
    rmSync(two, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("branch mode pushes upgrade/<tag> and leaves main as it was", () => {
  const target = bare();
  const one = exportFor("v1.0.0", "one");
  const two = exportFor("v1.1.0", "two");
  try {
    publish({ dir: one, tag: "v1.0.0", remote: target, mode: "push" });
    const mainBefore = sh(target, ["rev-parse", "main"]).trim();
    const r = publish({
      dir: two,
      tag: "v1.1.0",
      remote: target,
      mode: "branch",
    });
    assert.equal(r.branch, "upgrade/v1.1.0");
    assert.equal(
      sh(target, ["rev-parse", "main"]).trim(),
      mainBefore,
      "main did not move",
    );
    assert.match(
      sh(target, ["branch", "--list", "upgrade/v1.1.0"]),
      /upgrade\/v1\.1\.0/,
    );
  } finally {
    rmSync(one, { recursive: true, force: true });
    rmSync(two, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("a dry run builds the commit and pushes nothing", () => {
  const target = bare();
  const dir = exportFor("v2.0.0", "two");
  try {
    const r = publish({
      dir,
      tag: "v2.0.0",
      remote: target,
      mode: "push",
      dryRun: true,
    });
    assert.equal(r.status, "dry-run");
    assert.match(r.message, /^release v2\.0\.0/);
    assert.equal(r.subject, "release v2.0.0");
    assert.equal(
      existsSync(target) && sh(target, ["branch", "--list"]).trim(),
      "",
      "nothing was pushed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("the changelog gains one section per release, newest first; a re-run adds none", () => {
  const target = bare();
  const one = exportFor("v1.0.0", "one");
  const two = exportFor("v1.1.0", "two");
  for (const dir of [one, two])
    writeFileSync(
      path.join(dir, "CHANGELOG.md"),
      "# Changelog\n\nNewest first.\n",
    );
  try {
    publish({
      dir: one,
      tag: "v1.0.0",
      remote: target,
      notes: "- feat(orchestrator): one\n",
    });
    publish({
      dir: two,
      tag: "v1.1.0",
      remote: target,
      notes: "- fix(orchestrator): two\n",
    });
    publish({
      dir: two,
      tag: "v1.1.0",
      remote: target,
      notes: "- fix(orchestrator): two\n",
    });
    const file = sh(target, ["show", "main:CHANGELOG.md"]);
    assert.match(
      file,
      /^# Changelog\n\nNewest first\.\n\n## v1\.1\.0 \(\d{4}-\d\d-\d\d\)\n\n- fix\(orchestrator\): two\n\n## v1\.0\.0 /,
    );
    assert.equal(file.match(/^## /gm)?.length, 2);
    assert.equal(sh(target, ["rev-list", "--count", "main"]).trim(), "2");
  } finally {
    rmSync(one, { recursive: true, force: true });
    rmSync(two, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("a target whose earlier commit names the release the old way is not published to again", () => {
  const target = bare();
  const work = mkdtempSync(path.join(os.tmpdir(), "cn-old-"));
  sh(work, ["clone", "-q", target, "."]);
  sh(work, ["checkout", "-q", "-b", "main"]);
  writeFileSync(path.join(work, "README.md"), "old\n");
  sh(work, ["add", "-A"]);
  sh(work, [
    "commit",
    "-q",
    "-m",
    "v1.0.0\n\nSource-Tag: v1.0.0\nSource-Commit: " + "a".repeat(40),
  ]);
  sh(work, ["push", "-q", "origin", "main"]);
  const dir = exportFor("v1.0.0", "again");
  try {
    assert.equal(
      publish({ dir, tag: "v1.0.0", remote: target }).status,
      "skipped",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("the export must be of the tag being published; a float or a bare version is refused", () => {
  const target = bare();
  const dir = exportFor("v1.0.0", "x");
  try {
    assert.throws(
      () =>
        publish({
          dir,
          tag: "v1.0.1",
          remote: target,
          mode: "push",
          dryRun: true,
        }),
      /export is of v1\.0\.0/,
    );
    assert.throws(
      () =>
        publish({ dir, tag: "v1", remote: target, mode: "push", dryRun: true }),
      /not a release tag/,
    );
    assert.throws(
      () =>
        publish({
          dir,
          tag: "v1.0.0",
          remote: target,
          mode: "merge",
          dryRun: true,
        }),
      /mode must be/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test("a runner with no git identity of its own still publishes: the commit and the tag are by the release", () => {
  // What a CI runner is: no global config, no identity in the environment.
  const home = mkdtempSync(path.join(os.tmpdir(), "cn-nohome-"));
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const target = bare();
  const saved = { ...process.env };
  for (const k of Object.keys(process.env))
    if (k.startsWith("GIT_") || k === "HOME") delete process.env[k];
  Object.assign(process.env, env);
  try {
    const r = publish({
      dir: exportFor("v9.9.9", "nine"),
      tag: "v9.9.9",
      remote: target,
      env: process.env,
    });
    assert.equal(r.status, "published");
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  assert.equal(
    sh(target, ["log", "-1", "--format=%an <%ae>", "main"]).trim(),
    "release <release@hq.invalid>",
  );
  assert.match(
    sh(target, [
      "for-each-ref",
      "--format=%(taggername) %(taggeremail)",
      "refs/tags/v9.9.9",
    ]),
    /^release <release@hq\.invalid>/,
  );
});

test("the token is read from the environment by a credential helper, never written into a URL or a config file", () => {
  // The functions and the command that runs them: both are the publisher.
  const dir = path.join(__dirname, "..", "..", "replicator");
  const src = [
    readFileSync(path.join(dir, "lib", "publish.mjs"), "utf8"),
    readFileSync(path.join(dir, "publish.mjs"), "utf8"),
  ].join("\n");
  assert.match(src, /CN_PUBLISH_TOKEN/);
  assert.doesNotMatch(
    src,
    /x-access-token:\$\{|https:\/\/[^"`']*:[^"`']*@/,
    "no credentials in a URL",
  );
  assert.doesNotMatch(
    src,
    /remote set-url/,
    "the remote is never rewritten with a credential",
  );
});

test("the public commit and the changelog carry what the notes allow, and the export's marker holds no commit id", () => {
  const target = bare();
  const dir = exportFor("v1.3.0", "three");
  try {
    const subjects = [
      "feat(orchestrator): add the plan verb",
      "feat(host): ed25519 keys",
      "refactor(standard): rename clanker-monorepo to clanker-hqrepo",
      "chore(tmp): schedule one reboot (the drill)",
      "revert: schedule one reboot (the drill)",
      "fix(orchestrator): revert 1a2b3c4d5e6f",
    ];
    const { kept } = selectSubjects(
      subjects.map((s) =>
        s.replace(/^([a-z]+(?:\([^)]*\))?!?: )/, "$1public: "),
      ),
    );
    assert.deepEqual(kept, [
      "feat(orchestrator): add the plan verb",
      "feat(host): ed25519 keys",
    ]);
    const r = publish({
      dir,
      tag: "v1.3.0",
      remote: target,
      mode: "push",
      notes: noteList(kept),
      deny: [["the source organisation", /clankerlabs/]],
    });
    assert.equal(r.status, "published");
    const message = sh(target, ["log", "-1", "--format=%B", "main"]);
    const changelog = sh(target, ["show", "main:CHANGELOG.md"]);
    for (const text of [message, changelog]) {
      assert.match(text, /ed25519/);
      assert.doesNotMatch(
        text,
        /house|sister|drill|monorepo|hqrepo|revert|Claude|Co-Authored|session|@|https?:|\b[0-9a-f]{12,40}\b/i,
      );
    }
    assert.match(changelog, /^## v1\.3\.0 \(2026-12-05\)$/m);
    // A notes file that names the source identity is refused before anything is pushed.
    assert.throws(
      () =>
        publish({
          dir: exportFor("v1.4.0", "four"),
          tag: "v1.4.0",
          remote: target,
          mode: "push",
          notes: "- fix(orchestrator): the clankerlabs registry\n",
          deny: [["the source organisation", /clankerlabs/]],
        }),
      /not a notes line/,
    );
    assert.equal(sh(target, ["tag", "--list"]).trim(), "v1.3.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});
