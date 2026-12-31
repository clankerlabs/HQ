/**
 * A repo volume is never wiped on an unreadable origin, run through the
 * REAL `clone_repo` of `images/entrypoint.sh` over real git repositories:
 *
 *  - only a successful READ whose origin differs from the requested repository
 *    replaces the checkout (and only after one confirming second read, so a
 *    glitch is not a rename);
 *  - an empty or failed read ends the boot with a message naming the directory
 *    and touches nothing (git run as root over a checkout the repo user owns
 *    refuses with "dubious ownership" and prints nothing; that is not a
 *    mismatch);
 *  - the read runs as the repo user (`sudo -u`) with `safe.directory` set for
 *    that one directory;
 *  - the machine (`repo_origin_classify`) is a table: every pair of reads is
 *    decided here.
 */

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { SUDO_SHIM } from "./helpers/sudo-shim.ts";

const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const ENTRYPOINT = path.join(ROOT, "images", "entrypoint.sh");

const haveGit = spawnSync("git", ["--version"]).status === 0;
const maybe = haveGit ? describe : describe.skip;
const asRoot = process.getuid?.() === 0;

const WANT = "https://github.com/acme/hello";

let dir: string;
let repo: string;
let log: string;

beforeEach(() => {
  dir = tempDir("repo-origin-");
  repo = path.join(dir, "repo");
  log = path.join(dir, "log");
  fs.mkdirSync(repo);
  fs.writeFileSync(log, "");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const git = (...a: string[]) =>
  spawnSync("git", ["-C", repo, ...a], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir },
  });

/** A checkout with a file in it and `origin` = url (none when url is null). */
function checkout(url: string | null): void {
  git("init", "-q", "-b", "main");
  if (url) git("remote", "add", "origin", url);
  fs.writeFileSync(path.join(repo, "work.txt"), "unpushed work\n");
  git("add", ".");
  git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "commit",
    "-q",
    "-m",
    "work",
  );
}

/** Run clone_repo with the effects replaced by recorders; returns what happened. */
function boot(
  extra = "",
  want = WANT,
): { code: number; out: string; err: string; effects: string[] } {
  const script = `
. '${ENTRYPOINT}'
${SUDO_SHIM}
chown() { :; }
git_set_credential() { echo SET_CREDENTIAL >> '${log}'; }
refresh_repo_branch() { echo REFRESH >> '${log}'; }
git_clone_as_user() { echo "CLONE $1" >> '${log}'; mkdir -p "$2/.git"; }
${extra}
CFG_REPO_DIR='${repo}' CFG_REPO_URL='${want}' CFG_REPO_BRANCH=main CFG_REPO_USER=developer
clone_repo
`;
  const r = spawnSync("bash", ["-c", script], {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: dir,
      FACTORY_ENTRYPOINT_SOURCED: "1",
    },
    encoding: "utf8",
  });
  return {
    code: r.status ?? -1,
    out: r.stdout,
    err: r.stderr,
    effects: fs.readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

const tracked = () => fs.existsSync(path.join(repo, "work.txt"));

maybe("a repo volume is never wiped on an unreadable origin", () => {
  it("a checkout whose origin matches is refreshed, never replaced", () => {
    checkout(WANT);
    const r = boot();
    assert.equal(r.code, 0);
    assert.deepEqual(r.effects, ["REFRESH", "SET_CREDENTIAL"]);
    assert.equal(tracked(), true);
  });

  it("the boot after a checkpoint keeps the checkout once (.git/hq-keep-checkout), then refreshes again", () => {
    checkout(WANT);
    const keep = path.join(repo, ".git", "hq-keep-checkout");
    fs.writeFileSync(keep, "");
    const r = boot();
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("kept as its checkpoint left it"), r.out);
    assert.deepEqual(r.effects, ["SET_CREDENTIAL"]);
    assert.equal(fs.existsSync(keep), false);
    fs.writeFileSync(log, "");
    assert.deepEqual(boot().effects, ["REFRESH", "SET_CREDENTIAL"]);
  });

  it("the match ignores scheme, case, .git and a trailing slash", () => {
    checkout("git@github.com:Acme/Hello.git");
    const r = boot();
    assert.deepEqual(r.effects, ["REFRESH", "SET_CREDENTIAL"]);
  });

  it("a checkout of ANOTHER repository, read twice the same, is replaced", () => {
    checkout("https://github.com/acme/other");
    const r = boot();
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("differs from the requested repo"), r.out);
    assert.deepEqual(r.effects, [`CLONE ${WANT}`, "SET_CREDENTIAL"]);
    assert.equal(tracked(), false);
  });

  it("a checkout with NO origin is unreadable: the boot fails, naming the directory, and nothing is touched", () => {
    checkout(null);
    const r = boot();
    assert.notEqual(r.code, 0);
    assert.ok(r.err.includes(repo), r.err);
    assert.match(r.err, /could not be read|unreadable/i);
    assert.deepEqual(r.effects, []);
    assert.equal(tracked(), true);
  });

  it("a corrupt .git is unreadable too: nothing is touched", () => {
    checkout(WANT);
    fs.writeFileSync(path.join(repo, ".git", "config"), '[remote "origin"\n');
    const r = boot();
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.effects, []);
    assert.equal(tracked(), true);
  });

  (asRoot ? it : it.skip)(
    "REAL: a checkout the repo user owns, read as root, is not 'dubious ownership' and not a mismatch (the read is safe.directory-scoped)",
    () => {
      checkout(WANT);
      // Another uid owns the checkout, as the repo user does in a container.
      spawnSync("chown", ["-R", "12345:12345", repo]);
      // The shim runs git as the current user (root): without safe.directory
      // git refuses and prints nothing, which must not read as a mismatch.
      const r = boot();
      assert.equal(r.code, 0);
      assert.deepEqual(r.effects, ["REFRESH", "SET_CREDENTIAL"]);
      assert.equal(tracked(), true);
    },
  );

  (asRoot ? it : it.skip)(
    "REAL: the same foreign-owned checkout with ANOTHER origin is still replaced (a successful read that differs)",
    () => {
      checkout("https://github.com/acme/other");
      spawnSync("chown", ["-R", "12345:12345", repo]);
      const r = boot();
      assert.deepEqual(r.effects, [`CLONE ${WANT}`, "SET_CREDENTIAL"]);
    },
  );

  it("the read runs as the repo user, scoped by safe.directory for that directory only", () => {
    checkout(WANT);
    const argv = path.join(dir, "git-argv");
    const stub = path.join(dir, "bin");
    fs.mkdirSync(stub);
    const real = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(stub, "git"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argv}'\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    const r = boot(`PATH='${stub}':"$PATH"`);
    assert.equal(r.code, 0);
    const reads = fs
      .readFileSync(argv, "utf8")
      .split("\n")
      .filter((l) => l.includes("remote.origin.url"));
    assert.ok(reads.length > 0);
    for (const l of reads) assert.ok(l.includes(`safe.directory=${repo}`), l);
    // The sudo shim records that the user was named: a read must go through it.
    assert.notEqual(
      fs
        .readFileSync(ENTRYPOINT, "utf8")
        .match(/repo_origin_read\(\) \{[^}]*sudo -u "\$CFG_REPO_USER"/),
      null,
    );
  });

  it("a rename is a mismatch only after a CONFIRMING second read: two different answers are unreadable and touch nothing", () => {
    checkout("https://github.com/acme/old-name");
    // The first read says old-name, the second says something else: no
    // confirmation, so no wipe.
    const counter = path.join(dir, "n");
    const stub = path.join(dir, "bin");
    fs.mkdirSync(stub);
    const real = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(stub, "git"),
      `#!/bin/sh
case "$*" in
  *remote.origin.url*)
    n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${counter}'
    [ "$n" -eq 1 ] && { echo https://github.com/acme/old-name; exit 0; }
    echo https://github.com/acme/flapping; exit 0 ;;
esac
exec '${real}' "$@"
`,
      { mode: 0o755 },
    );
    const r = boot(`PATH='${stub}':"$PATH"`);
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.effects, []);
    assert.equal(tracked(), true);
    assert.equal(fs.readFileSync(counter, "utf8").trim(), "2");
  });

  it("a second read that comes back EMPTY after a differing first read is unreadable, not a mismatch", () => {
    checkout("https://github.com/acme/old-name");
    const counter = path.join(dir, "n");
    const stub = path.join(dir, "bin");
    fs.mkdirSync(stub);
    const real = spawnSync("sh", ["-c", "command -v git"], {
      encoding: "utf8",
    }).stdout.trim();
    fs.writeFileSync(
      path.join(stub, "git"),
      `#!/bin/sh
case "$*" in
  *remote.origin.url*)
    n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${counter}'
    [ "$n" -eq 1 ] && { echo https://github.com/acme/old-name; exit 0; }
    exit 128 ;;
esac
exec '${real}' "$@"
`,
      { mode: 0o755 },
    );
    const r = boot(`PATH='${stub}':"$PATH"`);
    assert.notEqual(r.code, 0);
    assert.deepEqual(r.effects, []);
    assert.equal(tracked(), true);
  });

  it("clone_replacement_repo refuses to run without a confirmed mismatch, or on an empty or root directory", () => {
    checkout(WANT);
    const call = (arg: string, d: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `. '${ENTRYPOINT}'\n${SUDO_SHIM}\nchown() { :; }\ngit_clone_as_user() { echo CLONE; }\nCFG_REPO_DIR='${d}' CFG_REPO_URL='${WANT}' CFG_REPO_BRANCH=main CFG_REPO_USER=developer\nclone_replacement_repo ${arg}`,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            FACTORY_ENTRYPOINT_SOURCED: "1",
          },
          encoding: "utf8",
        },
      );
    assert.notEqual(call("", repo).status, 0);
    assert.notEqual(call("UNREADABLE", repo).status, 0);
    assert.notEqual(call("MATCH", repo).status, 0);
    assert.notEqual(call("MISMATCH", "").status, 0);
    assert.notEqual(call("MISMATCH", "/").status, 0);
    assert.equal(tracked(), true);
    assert.equal(call("MISMATCH", repo).status, 0);
    assert.equal(tracked(), false);
  });

  it("no checkout at all clones fresh, and an existing checkout with no URL asked for is refreshed", () => {
    const fresh = boot();
    assert.deepEqual(fresh.effects, [`CLONE ${WANT}`, "SET_CREDENTIAL"]);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.mkdirSync(repo);
    fs.writeFileSync(log, "");
    checkout(WANT);
    const none = boot("", "");
    assert.deepEqual(none.effects, ["REFRESH", "SET_CREDENTIAL"]);
    assert.equal(tracked(), true);
  });
});

// ── the machine, as a table ─────────────────────────────────────────────────
// repo_origin_classify FIRST SECOND -- the two reads' origin URLs ("" = the
// read failed or said nothing) against CFG_REPO_URL.
const A = "https://github.com/acme/other";
const B = "https://github.com/acme/else";
const TABLE: [string, string, string][] = [
  ["", "", "UNREADABLE"],
  ["", WANT, "UNREADABLE"],
  ["", A, "UNREADABLE"],
  [WANT, "", "MATCH"],
  [WANT, WANT, "MATCH"],
  [WANT, A, "MATCH"],
  [A, "", "UNREADABLE"],
  [A, WANT, "MATCH"],
  [A, A, "MISMATCH"],
  [A, B, "UNREADABLE"],
  ["git@github.com:Acme/Other.git", A, "MISMATCH"],
];

maybe("repo_origin machine: every pair of reads is decided", () => {
  for (const [first, second, want] of TABLE) {
    it(`first='${first}' second='${second}' -> ${want}`, () => {
      const r = spawnSync(
        "bash",
        [
          "-c",
          `. '${ENTRYPOINT}'\nCFG_REPO_URL='${WANT}'\nrepo_origin_classify '${first}' '${second}'`,
        ],
        {
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            FACTORY_ENTRYPOINT_SOURCED: "1",
          },
          encoding: "utf8",
        },
      );
      assert.deepEqual(
        { status: r.status, out: r.stdout.trim() },
        {
          status: 0,
          out: want,
        },
      );
    });
  }

  it("every state names its action, and only MISMATCH replaces", () => {
    const act = (s: string) =>
      spawnSync("bash", ["-c", `. '${ENTRYPOINT}'\nrepo_origin_action ${s}`], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          FACTORY_ENTRYPOINT_SOURCED: "1",
        },
        encoding: "utf8",
      }).stdout.trim();
    assert.equal(act("MATCH"), "refresh");
    assert.equal(act("MISMATCH"), "replace");
    assert.equal(act("UNREADABLE"), "refuse");
    assert.equal(act("anything-else"), "refuse");
  });

  it("the entrypoint documents the machine's states", () => {
    const src = fs.readFileSync(ENTRYPOINT, "utf8");
    const head = src.slice(src.indexOf("repo_origin machine"));
    for (const w of ["MATCH", "MISMATCH", "UNREADABLE"])
      assert.ok(head.slice(0, 3000).includes(w));
  });
});
