// `hq change` over real git repositories: a fake engine lists them and a fake `gh` answers for GitHub.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onGithub, openEnds, testedTogether } from "../src/change.mjs";

const HQ = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "bin",
  "hq.mjs",
);
const base = realpathSync(mkdtempSync(path.join(tmpdir(), "hq-change-")));
after(() => rmSync(base, { recursive: true, force: true }));

const git = (dir, ...args) => {
  const r = spawnSync(
    "git",
    ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};
const commit = (dir, file, text) => {
  writeFileSync(path.join(dir, file), text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", `add ${file}`);
};

const NAMES = ["hq", "api", "web"];
const dirs = Object.fromEntries(NAMES.map((n) => [n, path.join(base, n)]));
for (const n of NAMES) {
  const origin = path.join(base, `${n}.git`);
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, dirs[n]);
  writeFileSync(path.join(dirs[n], ".gitignore"), ".orchestrator/\n");
  commit(dirs[n], "README.md", n);
  git(dirs[n], "push", "-q", "origin", "HEAD:main");
  git(dirs[n], "remote", "set-head", "origin", "main");
}
mkdirSync(path.join(dirs.hq, ".hq"));
commit(dirs.hq, ".hq/factory.yml", "version: 1\n");
git(dirs.hq, "push", "-q", "origin", "HEAD:main");

const repos = NAMES.map((n) => ({
  name: n,
  slug: `acme/${n}`,
  kind: "container",
  dir: dirs[n],
  hq: n === "hq",
  present: true,
}));
const engine = path.join(base, "engine.cjs");
writeFileSync(
  engine,
  `console.log(${JSON.stringify(JSON.stringify({ version: 1, hq: { repository: "acme/hq", root: path.join(dirs.hq, ".hq") }, repos }))});`,
);
const bin = path.join(base, "bin");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "gh"),
  `#!/bin/sh
case "$2" in
  */pulls) echo '[{"number":7,"html_url":"https://github.com/acme/api/pull/7","state":"open","head":{"ref":"feature"}}]' ;;
  */check-runs*) echo '{"total_count":2,"check_runs":[{"name":"lint","status":"completed","conclusion":"success"},{"name":"test","status":"completed","conclusion":"failure"}]}' ;;
  */status) echo '{"statuses":[]}' ;;
esac
`,
);
chmodSync(path.join(bin, "gh"), 0o755);

const hq = (...args) =>
  spawnSync(process.execPath, [HQ, "change", ...args], {
    cwd: dirs.hq,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: base,
      HQ_ORCHESTRATOR: engine,
    },
  });
const json = (...args) => {
  const r = hq("--json", ...args);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

test("says there is no change while every checkout is at its trunk", () => {
  const r = hq();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^no change: every checkout is at its trunk/);
});

test("shows a change over two repositories as one, and what is pushed of it", () => {
  for (const n of ["api", "web"]) {
    git(dirs[n], "switch", "-qc", "feature");
    commit(dirs[n], "feature.txt", "x");
  }
  git(dirs.api, "push", "-q", "origin", "feature");
  const { repos: seen, tested } = json();
  const at = Object.fromEntries(seen.map((r) => [r.name, r]));
  assert.equal(at.hq.inChange, false);
  assert.deepEqual(
    [at.api.branch, at.api.ahead, at.api.pushed, at.api.pr.number],
    ["feature", 1, true, 7],
  );
  assert.deepEqual(at.api.checks, {
    state: "failed",
    total: 2,
    failed: ["test"],
  });
  // Not pushed: GitHub knows nothing of it, so nothing is asked or claimed.
  assert.deepEqual([at.web.pushed, at.web.checks], [false, null]);
  assert.equal(tested.state, "never");
  const text = hq().stdout;
  assert.match(text, /pull request https:\/\/github.com\/acme\/api\/pull\/7/);
  assert.match(text, /web.*\n.*not pushed/);
  assert.match(text, /not in the change: hq/);
  assert.match(hq("--offline").stdout, /checks: not asked/);
});

test("a run counts for exactly the commits it ran on", () => {
  const passed = hq("test", "--", process.execPath, "-e", "0");
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(json("--offline").tested.state, "passed");
  commit(dirs.web, "more.txt", "y");
  const moved = json("--offline").tested;
  assert.deepEqual([moved.state, moved.moved], ["moved", ["web"]]);
  const failed = hq("test", "--", process.execPath, "-e", "process.exit(3)");
  assert.equal(failed.status, 3);
  assert.equal(json("--offline").tested.state, "failed");
  // Back at the commits that passed: that run still says so.
  git(dirs.web, "reset", "-q", "--hard", "HEAD~1");
  assert.equal(json("--offline").tested.state, "passed");
});

test("a run over an edit no commit holds proves nothing about the commits", () => {
  writeFileSync(path.join(dirs.web, "feature.txt"), "edited");
  commit(dirs.api, "z.txt", "z");
  const r = hq("test", "--", process.execPath, "-e", "0");
  assert.equal(r.status, 0);
  assert.match(r.stderr, /not recorded as tested together: web/);
  git(dirs.web, "checkout", "-q", "--", "feature.txt");
  assert.notEqual(json("--offline").tested.state, "passed");
});

test("what GitHub did not answer is unknown, never passed", () => {
  const r = { slug: "acme/api", commit: "c", branch: "b" };
  assert.deepEqual(
    onGithub(r, () => ({ why: "gh: HTTP 403" })),
    { pr: null, checks: { state: "unknown", why: "gh: HTTP 403" } },
  );
  const ok = { name: "a", status: "completed", conclusion: "success" };
  const page = (total) => (route) => ({
    value: route.includes("check-runs")
      ? { total_count: total, check_runs: [ok] }
      : [],
  });
  assert.equal(onGithub(r, page(1)).checks.state, "passed");
  assert.equal(onGithub(r, page(150)).checks.state, "unknown");
  assert.deepEqual(testedTogether([{ name: "a", commit: "c" }], []), {
    state: "never",
  });
});

test("refuses what it does not take", () => {
  assert.equal(hq("--bogus").status, 2);
  assert.equal(hq("test").status, 2);
});

test("check: done only when every repository of the change is committed, pushed and passed, and several were tested together", () => {
  const good = {
    name: "api",
    inChange: true,
    uncommitted: 0,
    pushed: true,
    commit: "0123456789",
    checks: { state: "passed", total: 2 },
  };
  const never = { state: "never" };
  const open = (repos, tested = never) => openEnds({ repos, tested });
  assert.deepEqual(open([good, { name: "web", inChange: false }]), []);
  assert.deepEqual(open([{ ...good, checks: { state: "none" } }]), []);
  for (const [r, why] of [
    [{ uncommitted: 1 }, /1 file not committed/],
    [{ uncommitted: null }, /could not say/],
    [{ pushed: false }, /0123456 is not pushed/],
    [{ checks: { state: "failed", failed: ["lint"] } }, /failed \(lint\)/],
    [{ checks: { state: "running", total: 1 } }, /running/],
    [{ checks: { state: "unknown", why: "no answer" } }, /unknown/],
    [{ checks: null }, /not asked/],
  ])
    assert.match(open([{ ...good, ...r }]).join(), why);
  const both = [good, { ...good, name: "web" }];
  assert.match(open(both).join(), /tested together: never/);
  assert.deepEqual(open(both, { state: "passed" }), []);
  const r = hq("check");
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /not done:/);
  assert.equal(hq("check", "--offline").status, 2);
});
