import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * A linked git worktree beside the checkout (docs/ade.md, "Several agents in one pod"): what a pod
 * sets up for a clone is held for the worktree too. Real git, a real credential helper
 * (images/bin/factory-git-credential) against a stub `curl`, real hooks. The coordinator's own
 * status, changes and sync are held for a worktree in packages/coordinator/test/worktree.test.ts.
 */
const ROOT = path.resolve(import.meta.dirname, "..", "..", "..");
const HELPER = path.join(ROOT, "images", "bin", "factory-git-credential");

const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) =>
      !/^GIT_(DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/.test(
        k,
      ),
  ),
) as Record<string, string>;

function git(
  cwd: string,
  args: string[],
  env: Record<string, string> = {},
  input?: string,
) {
  const r = spawnSync("git", args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...CLEAN_ENV,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid",
      ...env,
    },
  });
  return {
    code: r.status,
    out: (r.stdout ?? "").trim(),
    err: (r.stderr ?? "").trim(),
  };
}
const must = (r: ReturnType<typeof git>) => {
  if (r.code !== 0) throw new Error(`git failed (${r.code}): ${r.err}`);
  return r.out;
};

/** A checkout on `parked` and a linked worktree of it on `work`, both under one scratch directory. */
function rig() {
  const dir = fs.realpathSync(tempDir("worktree-parity-"));
  const main = path.join(dir, "main");
  fs.mkdirSync(main);
  must(git(main, ["init", "-q", "-b", "parked"]));
  fs.writeFileSync(path.join(main, "README.md"), "one\n");
  must(git(main, ["add", "."]));
  must(git(main, ["commit", "-q", "-m", "first"]));
  const wt = path.join(dir, "wt");
  must(git(main, ["worktree", "add", "-q", "-b", "work", wt]));
  return { dir, main, wt };
}

describe("a linked worktree is set up as the checkout is", () => {
  describe("git's credential helper", () => {
    // The pod's own two lines (images/entrypoint.sh git_set_credential, images/bin/factory-sync):
    // the helper and useHttpPath in the clone's config.
    function credRig() {
      const r = rig();
      const bin = path.join(r.dir, "bin");
      fs.mkdirSync(bin);
      const log = path.join(r.dir, "curl.argv");
      // The pod's broker answers on a socket: the helper asks it and sends no header of its own.
      const sock = path.join(r.dir, "broker.sock");
      const bound = spawnSync("python3", [
        "-c",
        "import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])",
        sock,
      ]);
      if (bound.status !== 0) throw new Error("could not bind a socket file");
      fs.writeFileSync(
        path.join(bin, "curl"),
        `#!/bin/sh\nprintf '%s\\n' "$@" >> '${log}'\nprintf 'username=x-access-token\\npassword=fake-credential\\n'\n`,
        { mode: 0o755 },
      );
      must(git(r.main, ["config", "credential.helper", HELPER]));
      must(git(r.main, ["config", "credential.useHttpPath", "true"]));
      const env = {
        PATH: `${bin}:${CLEAN_ENV.PATH ?? "/usr/bin:/bin"}`,
        FACTORY_BROKER_SOCKET: sock,
      };
      const fill = (cwd: string, repoPath: string) =>
        git(
          cwd,
          ["credential", "fill"],
          env,
          `protocol=https\nhost=github.com\npath=${repoPath}\n\n`,
        );
      return { ...r, log, fill };
    }

    it("is the clone's config: the worktree reads the same helper and the same useHttpPath", () => {
      const r = credRig();
      for (const cwd of [r.main, r.wt]) {
        assert.equal(
          must(git(cwd, ["config", "--get", "credential.helper"])),
          HELPER,
        );
        assert.equal(
          must(git(cwd, ["config", "--get", "credential.useHttpPath"])),
          "true",
        );
      }
      // Nothing was written into the worktree's own admin folder.
      const own = must(git(r.wt, ["rev-parse", "--git-dir"]));
      assert.equal(fs.existsSync(path.join(own, "config")), false);
      assert.equal(fs.existsSync(path.join(own, "config.worktree")), false);
    });

    it("answers git credential fill in the worktree exactly as in the checkout, for the repository git names", () => {
      const r = credRig();
      const a = r.fill(r.main, "o/a.git");
      const b = r.fill(r.wt, "o/a.git");
      assert.equal(a.code, 0);
      assert.ok(a.out.includes("password=fake-credential"), a.out);
      assert.deepEqual(b, a);
      // The broker was asked for the same repository both times, by the path git passed on.
      const calls = fs
        .readFileSync(r.log, "utf8")
        .split("\n")
        .filter((l) => l.includes("broker/git-credential"));
      assert.deepEqual(calls, [
        "http://broker/git-credential?repo=o/a",
        "http://broker/git-credential?repo=o/a",
      ]);
    });

    it("gives a repository outside the pod's list nothing, in the worktree as in the checkout", () => {
      const r = credRig();
      // The helper is asked and answers nothing for a path that is not owner/name; git then has no password.
      const a = r.fill(r.main, "a/b/c.git");
      const b = r.fill(r.wt, "a/b/c.git");
      assert.equal(b.code, a.code);
      assert.equal(b.out, a.out);
      assert.ok(!b.out.includes("password=fake-credential"), b.out);
    });

    it("an ignore line the pod writes into the clone's info/exclude holds for the worktree", () => {
      const r = rig();
      // images/entrypoint.sh git_exclude_tool_dirs: the package manager's store stays out of status.
      fs.mkdirSync(path.join(r.main, ".git", "info"), { recursive: true });
      fs.appendFileSync(
        path.join(r.main, ".git", "info", "exclude"),
        ".pnpm-store/\n",
      );
      fs.mkdirSync(path.join(r.wt, ".pnpm-store"));
      fs.writeFileSync(path.join(r.wt, ".pnpm-store", "x"), "x\n");
      assert.equal(must(git(r.wt, ["status", "--porcelain"])), "");
    });
  });

  describe("repository hooks", () => {
    const hook = (file: string, body: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    const commitIn = (cwd: string, name: string) => {
      fs.writeFileSync(path.join(cwd, name), `${name}\n`);
      must(git(cwd, ["add", "."]));
      return git(cwd, ["commit", "-q", "-m", `add ${name}`]);
    };

    it("a hook in the clone's .git/hooks runs for a commit made in the worktree, in the worktree, and can refuse it", () => {
      const r = rig();
      const mark = path.join(r.dir, "mark");
      hook(
        path.join(r.main, ".git", "hooks", "pre-commit"),
        `pwd >> '${mark}'\ngit rev-parse --abbrev-ref HEAD >> '${mark}'\n[ ! -e '${r.dir}/refuse' ]`,
      );
      assert.equal(commitIn(r.wt, "a.txt").code, 0);
      // It ran in the worktree's directory, on the worktree's branch.
      assert.equal(fs.readFileSync(mark, "utf8"), `${r.wt}\nwork\n`);
      // And its refusal stops the commit there as it does in the checkout.
      fs.writeFileSync(path.join(r.dir, "refuse"), "");
      const refused = commitIn(r.wt, "b.txt");
      assert.notEqual(refused.code, 0);
      assert.notEqual(commitIn(r.main, "c.txt").code, 0);
      assert.equal(must(git(r.wt, ["log", "--format=%s", "-n1"])), "add a.txt");
    });

    it("a hook of a tracked folder named by a relative core.hooksPath is checked out with the worktree and runs there", () => {
      const r = rig();
      const mark = path.join(r.dir, "mark");
      hook(path.join(r.main, ".githooks", "pre-commit"), `pwd >> '${mark}'`);
      must(git(r.main, ["config", "core.hooksPath", ".githooks"]));
      must(git(r.main, ["add", ".githooks"]));
      must(git(r.main, ["commit", "-q", "-m", "hooks"]));
      fs.rmSync(mark, { force: true }); // the checkout's own commit ran the hook once
      // A worktree added after the commit has the folder; one that exists gets it by merging.
      const later = path.join(r.dir, "later");
      must(git(r.main, ["worktree", "add", "-q", "-b", "later", later]));
      assert.equal(
        fs.existsSync(path.join(later, ".githooks", "pre-commit")),
        true,
      );
      assert.equal(commitIn(later, "a.txt").code, 0);
      assert.equal(fs.readFileSync(mark, "utf8"), `${later}\n`);
    });

    it("a GENERATED hook folder (husky's .husky/_) is not in a new worktree: its hooks run only after the install step is run there", () => {
      const r = rig();
      const mark = path.join(r.dir, "mark");
      // What husky's `install` leaves: a folder that is untracked (ignored), named by core.hooksPath.
      fs.writeFileSync(path.join(r.main, ".gitignore"), ".husky/_/\n");
      must(git(r.main, ["add", ".gitignore"]));
      must(git(r.main, ["commit", "-q", "-m", "ignore"]));
      const generate = (dir: string) =>
        hook(path.join(dir, ".husky", "_", "pre-commit"), `pwd >> '${mark}'`);
      generate(r.main);
      must(git(r.main, ["config", "core.hooksPath", ".husky/_"]));
      assert.equal(commitIn(r.main, "m.txt").code, 0);
      assert.equal(fs.readFileSync(mark, "utf8"), `${r.main}\n`);

      const fresh = path.join(r.dir, "fresh");
      must(git(r.main, ["worktree", "add", "-q", "-b", "fresh", fresh]));
      // The setting is the clone's, so the worktree names the folder; the folder is not there.
      assert.equal(
        must(git(fresh, ["config", "--get", "core.hooksPath"])),
        ".husky/_",
      );
      assert.equal(fs.existsSync(path.join(fresh, ".husky", "_")), false);
      // git runs no hook and says nothing: a commit goes through without it.
      assert.equal(commitIn(fresh, "f.txt").code, 0);
      assert.equal(fs.readFileSync(mark, "utf8"), `${r.main}\n`);
      // The install step run in the worktree brings the folder, and the hook then runs there.
      generate(fresh);
      assert.equal(commitIn(fresh, "g.txt").code, 0);
      assert.equal(fs.readFileSync(mark, "utf8"), `${r.main}\n${fresh}\n`);
    });
  });
});
