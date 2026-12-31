// `hq worktree`: the one way a worktree is made, listed and removed (src/repositories/worktree.ts, bin/coordinator.mjs).
// Real git against a bare folder as origin, the verbs run as the program runs them. Nothing leaves the machine.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, tempDir } from "@clankerlabs/common/testing";

const BIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "coordinator.mjs",
);
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};
const commit = (cwd: string, file: string, text: string, message: string) => {
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "-q", "-m", message);
};

/** A folder holding `app` and `lib`, each a clone of its own bare origin whose trunk is main. */
function fleet() {
  const base = realpathSync(tempDir("hq-worktree-"));
  const root = path.join(base, "root");
  mkdirSync(root);
  for (const name of ["app", "lib"]) {
    const origin = path.join(base, `${name}.git`);
    git(base, "init", "-q", "--bare", "-b", "main", origin);
    const seed = path.join(base, `${name}-seed`);
    git(base, "clone", "-q", origin, seed);
    git(seed, "checkout", "-q", "-b", "main");
    commit(seed, "README.md", name, "chore: seed");
    git(seed, "push", "-q", "origin", "main");
    git(root, "clone", "-q", origin, name);
    git(path.join(root, name), "remote", "set-head", "origin", "main");
  }
  return {
    base,
    root,
    app: path.join(root, "app"),
    lib: path.join(root, "lib"),
  };
}

const hq = (cwd: string, args: string[], input = "") => {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: ENV,
    input,
  });
  const lines = r.stdout.split("\n").filter(Boolean);
  return {
    code: r.status,
    out: r.stdout,
    err: r.stderr,
    rows: args.includes("--claude") ? [] : lines.map((l) => JSON.parse(l)),
    lines,
  };
};

test("add makes <root>/.worktrees/<label>/<repo> on agent/<label>, and finds it again", () => {
  const f = fleet();
  try {
    const first = hq(f.app, ["worktree", "add", "fix-login"]);
    assert.equal(first.code, 0, first.err);
    const dest = path.join(f.root, ".worktrees", "fix-login", "app");
    assert.deepEqual(
      first.rows.map((r) => [r.repo, r.path, r.branch, r.created]),
      [["app", dest, "agent/fix-login", true]],
    );
    assert.equal(
      git(dest, "symbolic-ref", "--short", "HEAD"),
      "agent/fix-login",
    );
    assert.equal(
      git(dest, "rev-parse", "HEAD"),
      git(f.app, "rev-parse", "origin/main"),
    );
    const again = hq(dest, ["worktree", "add", "fix-login"]);
    assert.equal(again.code, 0, again.err);
    assert.equal(again.rows[0].created, false);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("from the folder of the repositories, --repo and --all choose which", () => {
  const f = fleet();
  try {
    const some = hq(f.root, [
      "worktree",
      "add",
      "job",
      "--repo",
      "app",
      "--repo",
      "lib",
    ]);
    assert.equal(some.code, 0, some.err);
    assert.deepEqual(some.rows.map((r) => r.repo).sort(), ["app", "lib"]);
    const none = hq(f.root, ["worktree", "add", "other"]);
    assert.equal(none.code, 1);
    assert.match(none.err, /--repo/);
    const every = hq(f.root, ["worktree", "add", "all", "--all"]);
    assert.deepEqual(every.rows.map((r) => r.repo).sort(), ["app", "lib"]);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("a label that is not a safe folder and branch name is refused", () => {
  const f = fleet();
  try {
    for (const label of ["../x", "a/b", ".x", "X", "a b", "x".repeat(41)]) {
      const r = hq(f.app, ["worktree", "add", label]);
      assert.equal(r.code, 1, `${label}: ${r.out}`);
      assert.match(r.err, /not a worktree label/);
    }
    assert.equal(existsSync(path.join(f.root, ".worktrees")), false);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("list shows what each worktree holds that the trunk lacks", () => {
  const f = fleet();
  try {
    hq(f.app, ["worktree", "add", "w"]);
    const dest = path.join(f.root, ".worktrees", "w", "app");
    let row = hq(f.app, ["worktree", "list"]).rows.find((r) => r.path === dest);
    assert.deepEqual(
      [row.managed, row.label, row.dirty, row.unlanded],
      [true, "w", false, 0],
    );
    commit(dest, "a.txt", "a", "feat: a");
    writeFileSync(path.join(dest, "b.txt"), "b");
    row = hq(f.app, ["worktree", "list"]).rows.find((r) => r.path === dest);
    assert.deepEqual([row.dirty, row.unlanded], [true, 1]);
    assert.equal(
      Object.keys(row).some((k) => k.startsWith("_")),
      false,
    );
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("remove refuses a dirty worktree and one with commits the trunk lacks, and never forces", () => {
  const f = fleet();
  try {
    hq(f.app, ["worktree", "add", "w"]);
    const dest = path.join(f.root, ".worktrees", "w", "app");
    writeFileSync(path.join(dest, "x.txt"), "x");
    let r = hq(f.app, ["worktree", "remove", "w"]);
    assert.equal(r.code, 1);
    assert.match(r.rows[0].reason, /uncommitted/);
    assert.ok(existsSync(dest));
    git(dest, "add", "x.txt");
    git(dest, "commit", "-q", "-m", "feat: x");
    r = hq(f.app, ["worktree", "remove", "w"]);
    assert.equal(r.code, 1);
    assert.match(r.rows[0].reason, /not on the trunk/);
    assert.ok(existsSync(dest));
    assert.equal(hq(f.app, ["worktree", "remove", "nothing"]).code, 1);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("remove takes a worktree whose work landed, and deletes its branch only when it is merged", () => {
  const f = fleet();
  try {
    hq(f.app, ["worktree", "add", "pushed"]);
    const dest = path.join(f.root, ".worktrees", "pushed", "app");
    commit(dest, "p.txt", "p", "feat: p");
    git(dest, "push", "-q", "origin", "HEAD:main");
    let r = hq(f.app, ["worktree", "remove", "pushed"]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.rows[0].removed, r.rows[0].branch], [true, "deleted"]);
    assert.equal(existsSync(dest), false);
    assert.throws(() =>
      git(f.app, "show-ref", "--verify", "--quiet", "refs/heads/agent/pushed"),
    );

    // Landed by another hash (a rebase or a cherry-pick): the patch is on the trunk, the branch is not an ancestor.
    hq(f.app, ["worktree", "add", "picked"]);
    const dest2 = path.join(f.root, ".worktrees", "picked", "app");
    commit(dest2, "q.txt", "q", "feat: q");
    git(f.app, "pull", "-q", "--ff-only");
    git(f.app, "cherry-pick", "agent/picked");
    git(f.app, "commit", "-q", "--amend", "-m", "feat: q again");
    git(f.app, "push", "-q", "origin", "main");
    r = hq(f.app, ["worktree", "remove", path.relative(f.app, dest2)]);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([r.rows[0].removed, r.rows[0].branch], [true, "kept"]);
    git(f.app, "show-ref", "--verify", "--quiet", "refs/heads/agent/picked");
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("prune is a dry run unless --write, and leaves a recently touched worktree alone", () => {
  const f = fleet();
  try {
    hq(f.app, ["worktree", "add", "idle"]);
    hq(f.app, ["worktree", "add", "busy"]);
    writeFileSync(
      path.join(f.root, ".worktrees", "busy", "app", "wip.txt"),
      "wip",
    );
    const idle = path.join(f.root, ".worktrees", "idle", "app");
    const busy = path.join(f.root, ".worktrees", "busy", "app");

    const fresh = hq(f.app, ["worktree", "prune", "--write"]);
    assert.equal(fresh.code, 0, fresh.err);
    assert.match(
      fresh.rows.find((r) => r.path === idle).reason,
      /touched in the last 24 hour/,
    );
    assert.ok(existsSync(idle));

    const dry = hq(f.app, ["worktree", "prune", "--hours", "0"]);
    assert.equal(dry.rows.find((r) => r.path === idle).would, true);
    assert.ok(existsSync(idle));

    const done = hq(f.app, ["worktree", "prune", "--hours", "0", "--write"]);
    assert.equal(done.rows.find((r) => r.path === idle).removed, true);
    assert.equal(done.rows.find((r) => r.path === busy).removed, false);
    assert.equal(existsSync(idle), false);
    assert.ok(existsSync(busy));
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("--claude reads a Claude Code hook's JSON and prints the folder as the last line", () => {
  const f = fleet();
  try {
    const made = hq(
      f.app,
      ["worktree", "add", "--claude"],
      JSON.stringify({ name: "Bold Oak", cwd: f.app }),
    );
    assert.equal(made.code, 0, made.err);
    const dest = path.join(f.root, ".worktrees", "bold-oak", "app");
    assert.equal(made.lines.at(-1), dest);
    assert.ok(existsSync(dest));
    const gone = hq(
      f.app,
      ["worktree", "remove", "--claude"],
      JSON.stringify({ worktree_path: dest }),
    );
    assert.equal(gone.code, 0, gone.err);
    assert.equal(existsSync(dest), false);
    assert.equal(
      hq(f.app, ["worktree", "add", "--claude"], "not json").code,
      1,
    );
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("outside any repository, and in a folder that holds none, it says so", () => {
  const dir = realpathSync(tempDir("hq-worktree-none-"));
  try {
    const r = hq(dir, ["worktree", "list"]);
    assert.equal(r.code, 1);
    assert.match(r.err, /not in a git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
