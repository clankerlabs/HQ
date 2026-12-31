import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir, assertParts } from "@clankerlabs/common/testing";
import { loadAction } from "./helpers/run-workflow-step.ts";

/**
 * The `replicator` action a repository's rendered `replicas.yml` calls, one job per replica: it exports a
 * release tag, holds the copy to the leak gate, writes the notes, mints the target's App token from the
 * stored values and publishes. Its shape is pinned against the YAML (a composite action, ONE secret, nothing
 * but SHA-pinned actions, no expression in a run body, no credential in an argument), and the steps that
 * decide something (the input checks and the loop guard, the read of the stored App, the four verbs and their
 * flags) are EXECUTED, with stand-ins for the engine's scripts and local repositories for the target.
 */
const { raw, doc, steps, named } = loadAction("replicator");
const code = raw
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

const TAG = "v1.2.3";
const MANIFEST = "replicas/hq/manifest.json";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "tag.gpgsign=false",
      "-C",
      cwd,
      ...args,
    ],
    {
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      ...(input === undefined ? {} : { input }),
    },
  );
}

/** The engine's four scripts as stand-ins that record their arguments and answer what the real ones print. */
const STUB = `import { appendFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const name = path.basename(process.argv[1], ".ts");
appendFileSync(process.env.STUB_LOG, JSON.stringify({ name, argv: process.argv.slice(2), token: process.env.CN_PUBLISH_TOKEN ?? null }) + "\\n");
if (name === "publish")
  console.log(JSON.stringify(process.argv.includes("--dry-run") ? { status: "dry-run", commit: "c0ffee" } : { status: "published", commit: "c0ffee", tag: "v1.2.3" }));
`;

/** A caller checked out at the tag, with the engine's scripts at `.factory/` and the replica's manifest. */
function sandbox() {
  const dir = tempDir("replicator-action-");
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  for (const s of ["export", "check", "notes", "publish"])
    put(`.factory/packages/orchestrator/src/replicator/${s}.ts`, STUB);
  put(MANIFEST, "{}\n");
  put("README.md", "x\n");
  git(dir, ["init", "-q", "-b", "main"]);
  // `.factory` is the engine's checkout, not the caller's tree.
  put(".gitignore", ".factory\ntmp\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "feat: the release"]);
  git(dir, ["tag", "-a", TAG, "-m", TAG]);
  // The caller checks out with fetch-depth 0, so the default branch is a remote-tracking ref of it.
  git(dir, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  fs.mkdirSync(path.join(dir, "tmp"));
  return { dir, log: path.join(dir, "stub.log") };
}

function exec(
  step: { run?: string },
  dir: string,
  env: Record<string, string>,
) {
  const output = path.join(dir, "output");
  fs.writeFileSync(output, "");
  const r = spawnSync("bash", ["-e", "-c", step.run!], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: path.join(dir, "tmp"),
      ...env,
    },
  });
  const text = fs.readFileSync(output, "utf8");
  const outputs: Record<string, string> = {};
  // `name=value` lines, and the multi-line `name<<delimiter` blocks the key is written in.
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const block = /^([A-Za-z_]+)<<(.+)$/.exec(line);
    if (block) {
      const body: string[] = [];
      for (i++; i < lines.length && lines[i] !== block[2]; i++)
        body.push(lines[i]!);
      outputs[block[1]!] = body.join("\n");
    } else if (line.includes("=")) {
      outputs[line.slice(0, line.indexOf("="))] = line.slice(
        line.indexOf("=") + 1,
      );
    }
  }
  return { status: r.status, out: r.stdout + r.stderr, outputs, raw: text };
}

const CALLER = {
  GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY: "source-org/source",
  GITHUB_SERVER_URL: "https://github.com",
  NAME: "hq",
  REPOSITORY: "Acme/hq",
  MANIFEST,
  MODE: "push",
  VALUES: "{}",
  TAG,
  DRY_RUN: "false",
  ENGINE: ".factory",
  API_ORIGIN: "https://api.example.com",
  STAGE: "production",
  DEFAULT_BRANCH: "main",
};

describe("the replicator action is a composite with one secret", () => {
  it("is composite and reads no secrets context", () => {
    assert.equal(doc.runs.using, "composite");
    assert.doesNotMatch(code, /\bsecrets\./);
    assert.doesNotMatch(code, /id-token|permissions:/);
  });

  it("takes the state token as its one credential, an input no dispatch can carry", () => {
    const credentials = Object.keys(doc.inputs).filter((k) =>
      /token|secret|key|password|credential/i.test(k),
    );
    assert.deepEqual(credentials, ["state-token"]);
    // it reaches exactly one step, as the environment of the step that reads the stored App
    const holders = steps.filter((s) =>
      JSON.stringify(s).includes("inputs.state-token"),
    );
    assert.deepEqual(
      holders.map((s) => s.name),
      ["Read the App from the orchestrator store"],
    );
    assertParts(holders[0]!.env, {
      REPLICATOR_STATE_TOKEN: "${{ inputs.state-token }}",
    });
    // never echoed, never written for a later step, never an argument of the verb
    assert.doesNotMatch(
      holders[0]!.run!,
      /REPLICATOR_STATE_TOKEN.*(GITHUB_ENV|GITHUB_OUTPUT)|echo[^\n]*REPLICATOR_STATE_TOKEN|--token/,
    );
  });

  it("uses only SHA-pinned actions, and installs nothing itself", () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
    assert.deepEqual(
      uses.map((u) => u.split("@")[0]),
      ["actions/create-github-app-token", "actions/create-github-app-token"],
    );
    for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/);
    // and each carries the version it is, in a comment, so a reviewer knows what the commit is
    for (const line of raw.split("\n").filter((l) => /^\s*uses:/.test(l)))
      assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    assert.doesNotMatch(
      raw,
      /pulumi|curl[^\n]*\|\s*(sudo\s+)?(ba)?sh|npm |npx |pnpm install/i,
    );
  });

  it("every run step names bash, and no run body holds an expression", () => {
    for (const s of steps.filter((x) => x.run !== undefined)) {
      assert.deepEqual(
        { step: s.name, shell: s.shell },
        {
          step: s.name,
          shell: "bash",
        },
      );
      const body = (s.run ?? "")
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
      assert.deepEqual(
        { step: s.name, expr: /\$\{\{/.test(body) },
        {
          step: s.name,
          expr: false,
        },
      );
    }
  });

  it("mints each token for ONE repository, the replica's: the guard token only reads, the publish token has the replicator App's permissions and a dry run only reads", () => {
    const mints = steps.filter((s) =>
      s.uses?.startsWith("actions/create-github-app-token"),
    );
    assert.deepEqual(
      mints.map((s) => s.id),
      ["guard_token", "publish_token"],
    );
    for (const m of mints) {
      assertParts(m.with, {
        owner: "${{ steps.resolve.outputs.owner }}",
        repositories: "${{ steps.resolve.outputs.target }}",
      });
    }
    // The guard token only reads: contents (and the metadata GitHub always adds), no other permission.
    assert.equal(mints[0]!.with!["permission-contents"], "read");
    assert.deepEqual(
      Object.keys(mints[0]!.with!).filter((k) => k.startsWith("permission-")),
      ["permission-contents"],
    );
    // The publish token carries the replicator App's permissions (docs/github-apps.md): contents, plus
    // workflows (the copy holds workflow files) and actions (dispatch and re-run), and a dry run asks
    // for neither of those two.
    assert.equal(
      mints[1]!.with!["permission-contents"],
      "${{ inputs.dry-run == 'true' && 'read' || 'write' }}",
    );
    assert.equal(
      mints[1]!.with!["permission-workflows"],
      "${{ inputs.dry-run != 'true' && 'write' || '' }}",
    );
    assert.equal(
      mints[1]!.with!["permission-actions"],
      "${{ inputs.dry-run != 'true' && 'write' || '' }}",
    );
    assert.deepEqual(
      Object.keys(mints[1]!.with!)
        .filter((k) => k.startsWith("permission-"))
        .sort(),
      ["permission-actions", "permission-contents", "permission-workflows"],
    );
  });

  it("hands a minted token to git through the environment of two steps, and to no argument", () => {
    const holders = steps.filter((s) =>
      /steps\.(guard|publish)_token\.outputs\.token/.test(JSON.stringify(s)),
    );
    assert.deepEqual(
      holders.map((s) => s.id),
      ["guard", "publish"],
    );
    for (const h of holders)
      assert.match(h.env!.CN_PUBLISH_TOKEN!, /outputs\.token \}\}$/);
    // the helper reads it from the environment; it is never put in a URL or on a command line
    assert.ok(code.includes('echo "password=$CN_PUBLISH_TOKEN"'), code);
    assert.doesNotMatch(code, /https:\/\/[^\s"']*(@|\$CN_PUBLISH_TOKEN)/);
    for (const h of holders)
      assert.doesNotMatch(h.run!, /--(token|password)\b|-p \$CN/);
  });

  it("runs the four verbs in order, after the guard, and publishes last", () => {
    const names = steps.map((s) => s.id ?? s.name);
    const at = (needle: string) =>
      steps.findIndex((s) => (s.name ?? "").startsWith(needle));
    assert.equal(at("Check the inputs"), 0);
    assert.ok(at("Read the App") < at("Does the replica already hold"));
    assert.ok(at("Does the replica already hold") < at("Export"));
    assert.ok(at("Export") < at("Check the copy"));
    assert.ok(at("Check the copy") < at("Write the release notes"));
    // the write token is minted after the long gate, so it cannot run out during it
    assert.ok(at("Write the release notes") < at("Mint the publish token"));
    assert.ok(at("Mint the publish token") < at("Publish the copy"));
    assert.equal(names.at(-1), "report");
    // everything after the guard is skipped when the target already holds the release
    for (const s of steps.slice(at("Export"), at("Report")))
      assert.ok(s.if?.includes("steps.guard.outputs.skip != 'true'"), s.if);
  });
});

describe("the replicator action, executed: the inputs and the loop guard", () => {
  const resolve = named("Check the inputs").step;

  it("names the owner and the target, and reads the tag's commit", () => {
    const { dir } = sandbox();
    const r = exec(resolve, dir, CALLER);
    assert.equal(r.status, 0);
    assertParts(r.outputs, {
      owner: "Acme",
      target: "hq",
      repository: "Acme/hq",
      tag: TAG,
      remote: "https://github.com/Acme/hq.git",
      work: path.join(dir, "tmp", "replica-hq"),
    });
    assert.equal(r.outputs.sha, git(dir, ["rev-parse", "HEAD"]).trim());
  });

  it("takes the declared values: a closed list of keys, each a plain host or id", () => {
    const { dir } = sandbox();
    const ok = exec(resolve, dir, {
      ...CALLER,
      VALUES: JSON.stringify({
        siteDomain: "docs.acme.org",
        pagesProject: "acme-docs",
        appDomain: "app.acme.org",
        appPagesProject: "acme-app",
        stateAccountId: "a".repeat(32),
      }),
    });
    assert.equal(ok.status, 0);
    for (const values of [
      '{"anythingElse":"x"}',
      '{"siteDomain":"a b"}',
      '{"siteDomain":"$(id)"}',
      '{"siteDomain":1}',
      '{"appDomain":"$(id)"}',
      '["docs.acme.org"]',
      "not json",
    ]) {
      const r = exec(resolve, dir, { ...CALLER, VALUES: values });
      assert.deepEqual({ values, status: r.status }, { values, status: 1 });
      assert.match(r.out, /values must be a JSON object of declared keys/);
    }
  });

  for (const [_, change, message] of [
    [
      "a pull request",
      { GITHUB_EVENT_NAME: "pull_request" },
      /not run for a pull request/,
    ],
    [
      "a pull_request_target run",
      { GITHUB_EVENT_NAME: "pull_request_target" },
      /not run for a pull request/,
    ],
    ["a name in upper case", { NAME: "Hq" }, /lowercase letters/],
    ["a repository that is only a name", { REPOSITORY: "hq" }, /owner\/name/],
    ["a repository that is a dot", { REPOSITORY: "acme/.." }, /owner\/name/],
    ["a mode that is neither", { MODE: "force" }, /push or branch/],
    ["a dry run that is not a boolean", { DRY_RUN: "yes" }, /true or false/],
    ["a tag that is a branch", { TAG: "main" }, /not a release tag/],
    ["a tag that is a float", { TAG: "v1" }, /not a release tag/],
    [
      "an api origin with a path",
      { API_ORIGIN: "https://api.example.com/v1" },
      /no path/,
    ],
    [
      "an engine outside the workspace",
      { ENGINE: "../engine" },
      /inside the workspace/,
    ],
    ["an absolute manifest", { MANIFEST: "/etc/passwd.json" }, /relative path/],
    [
      "a manifest that leaves the repository",
      { MANIFEST: "../x.json" },
      /relative path/,
    ],
    ["a manifest that is not json", { MANIFEST: "README.md" }, /\.json file/],
    [
      "a manifest the tag does not hold",
      { MANIFEST: "replicas/other/manifest.json" },
      /is not in the checkout/,
    ],
  ] as const)
    it(`refuses ${_}`, () => {
      const { dir } = sandbox();
      const r = exec(resolve, dir, { ...CALLER, ...change });
      assert.notEqual(r.status, 0);
      assert.match(r.out, message);
      assert.equal(r.outputs.owner, undefined);
    });

  it("refuses a tag whose commit is not on the default branch, before anything else of the checkout is read", () => {
    const { dir } = sandbox();
    // a commit that only the tag holds: the trunk stays where it was
    fs.writeFileSync(path.join(dir, "crafted.txt"), "x\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feat: a commit nobody reviewed"]);
    git(dir, ["tag", "-a", "v1.2.4", "-m", "v1.2.4"]);
    const off = exec(resolve, dir, { ...CALLER, TAG: "v1.2.4" });
    assert.notEqual(off.status, 0);
    assert.match(off.out, /is not an ancestor of main/);
    assert.equal(off.outputs.owner, undefined);
    // a trunk that is not in the checkout, or a name that is not a branch name, is refused too
    const { dir: fresh } = sandbox();
    const gone = exec(resolve, fresh, { ...CALLER, DEFAULT_BRANCH: "trunk" });
    assert.notEqual(gone.status, 0);
    assert.match(gone.out, /default branch \(trunk\) is not in the checkout/);
    for (const branch of ["", "-x", "a b", "a;b"]) {
      const r = exec(resolve, fresh, { ...CALLER, DEFAULT_BRANCH: branch });
      assert.deepEqual({ branch, status: r.status }, { branch, status: 1 });
      assert.match(r.out, /default branch of this repository is not known/);
    }
  });

  it("checks the ancestry with git alone: the step runs no file of the checkout before it holds", () => {
    const body = resolve.run ?? "";
    const before = body.slice(0, body.indexOf("merge-base --is-ancestor"));
    assert.doesNotMatch(before, /\bnode\b|\bpnpm\b|\.factory\/|source\b.*\.sh/);
  });

  it("refuses an engine checkout that has no replicator", () => {
    const { dir } = sandbox();
    fs.rmSync(path.join(dir, ".factory/packages/orchestrator/src/replicator"), {
      recursive: true,
    });
    const r = exec(resolve, dir, CALLER);
    assert.notEqual(r.status, 0);
    assert.ok(r.out.includes("check the engine out first"), r.out);
  });

  it("refuses a tag the checkout does not hold, and a checkout that is not at the tag", () => {
    const { dir } = sandbox();
    const missing = exec(resolve, dir, { ...CALLER, TAG: "v9.9.9" });
    assert.notEqual(missing.status, 0);
    assert.match(missing.out, /not in the checkout/);
    fs.writeFileSync(path.join(dir, "later.txt"), "x\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feat: after the release"]);
    const later = exec(resolve, dir, CALLER);
    assert.notEqual(later.status, 0);
    assert.match(later.out, /not at v1\.2\.3/);
  });

  describe("the loop guard that needs no credential", () => {
    it("refuses a replica that names this repository itself, in any case", () => {
      const { dir } = sandbox();
      for (const repository of ["source-org/source", "Source-Org/SOURCE"]) {
        const r = exec(resolve, dir, { ...CALLER, REPOSITORY: repository });
        assert.notEqual(r.status, 0);
        assert.match(r.out, /is this repository/);
      }
    });

    it("refuses the repository a copy's source marker names as its source", () => {
      const { dir } = sandbox();
      const marker = ".replica/source.json";
      fs.mkdirSync(path.join(dir, path.dirname(marker)), { recursive: true });
      fs.writeFileSync(
        path.join(dir, marker),
        JSON.stringify({ source: { tag: TAG, repository: "Acme/Hq" } }),
      );
      const r = exec(resolve, dir, CALLER);
      assert.notEqual(r.status, 0);
      assert.match(r.out, /never published to an ancestor/);
    });

    it("lets a copy publish to a repository its marker does not name, and says it is a link of a chain", () => {
      const { dir } = sandbox();
      fs.mkdirSync(path.join(dir, ".replica"));
      fs.writeFileSync(
        path.join(dir, ".replica/source.json"),
        JSON.stringify({
          source: { tag: TAG, committedAt: "2026-01-01T00:00:00Z" },
        }),
      );
      const r = exec(resolve, dir, CALLER);
      assert.equal(r.status, 0);
      assert.match(r.out, /itself a copy/);
    });
  });
});

/** A bare target repository with the given history: `releases` are tags on a commit that says `Source tag:`. */
function target(
  base: string,
  o: {
    release?: string;
    plain?: string;
    branches?: string[];
  } = {},
) {
  const bare = path.join(base, "target.git");
  fs.mkdirSync(bare, { recursive: true });
  git(bare, ["init", "-q", "--bare", "-b", "main"]);
  const work = path.join(base, "target-work");
  fs.mkdirSync(work);
  git(work, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(work, "f.txt"), "1\n");
  git(work, ["add", "-A"]);
  if (o.release) {
    git(
      work,
      ["commit", "-q", "-F", "-"],
      `release ${o.release}\n\n- feat: x\n\nSource tag: ${o.release}\n`,
    );
    git(work, ["tag", "-a", o.release, "-m", `release ${o.release}`]);
  } else {
    git(work, ["commit", "-q", "-m", "feat: the source's own commit"]);
    if (o.plain) git(work, ["tag", "-a", o.plain, "-m", o.plain]);
  }
  for (const b of o.branches ?? []) git(work, ["branch", b]);
  git(work, ["push", "-q", "--all", `file://${bare}`]);
  git(work, ["push", "-q", "--tags", `file://${bare}`]);
  return `file://${bare}`;
}

describe("the replicator action, executed: what the target already holds", () => {
  const guard = named("Does the replica already hold").step;
  const env = (remote: string, change: Record<string, string> = {}) => ({
    TARGET: "Acme/hq",
    REMOTE: remote,
    TAG,
    MODE: "push",
    CN_PUBLISH_TOKEN: "not-a-real-token",
    ...change,
  });

  it("goes on when the target does not hold the tag", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir)));
    assert.equal(r.status, 0);
    assert.equal(r.outputs.skip, "false");
  });

  it("goes on for an empty target, the first release becoming its first commit", () => {
    const { dir } = sandbox();
    const bare = path.join(dir, "empty.git");
    fs.mkdirSync(bare);
    git(bare, ["init", "-q", "--bare"]);
    const r = exec(guard, dir, env(`file://${bare}`));
    assert.equal(r.status, 0);
    assert.equal(r.outputs.skip, "false");
  });

  it("skips a tag the target already holds as a release of this source: a re-run does nothing twice", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir, { release: TAG })));
    assert.equal(r.status, 0);
    assert.equal(r.outputs.skip, "true");
    assert.match(r.out, /already holds v1\.2\.3 as a release/);
  });

  it("reports the release commit a skip found, only when it is the release on the target's main", () => {
    const { dir } = sandbox();
    const remote = target(dir, { release: TAG });
    const bare = remote.replace("file://", "");
    const held = exec(guard, dir, env(remote));
    assert.equal(held.outputs.skip, "true");
    assert.equal(
      held.outputs.commit,
      git(bare, ["rev-parse", `refs/tags/${TAG}^{commit}`]).trim(),
    );
    // a branch-mode release has no commit on main, and a skip there reports none
    const { dir: branch } = sandbox();
    const branchHeld = exec(
      guard,
      branch,
      env(target(branch, { branches: [`upgrade/${TAG}`] }), { MODE: "branch" }),
    );
    assertParts(branchHeld.outputs, {
      skip: "true",
      commit: "",
    });
    // a release commit that is not on the target's main is a skip with no commit
    const { dir: odd } = sandbox();
    const oddRemote = target(odd, { plain: "v0.0.1" });
    const oddWork = path.join(odd, "target-work");
    git(oddWork, ["switch", "-q", "-c", "side"]);
    git(
      oddWork,
      ["commit", "-q", "--allow-empty", "-F", "-"],
      `release ${TAG}\n\nSource tag: ${TAG}\n`,
    );
    git(oddWork, ["tag", "-a", TAG, "-m", `release ${TAG}`]);
    git(oddWork, ["push", "-q", oddRemote, "side", `refs/tags/${TAG}`]);
    const later = exec(guard, odd, env(oddRemote));
    assertParts(later.outputs, { skip: "true", commit: "" });
    assert.match(later.out, /not as a release commit on its main/);
  });

  it("REFUSES a tag the target holds as anything else: the source of this copy holds every tag of its own", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir, { plain: TAG })));
    assert.notEqual(r.status, 0);
    assert.match(r.out, /never published to an ancestor/);
    assert.equal(r.outputs.skip, undefined);
  });

  it("does not take another tag's release for this one", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir, { release: "v1.2.30" })));
    assert.equal(r.status, 0);
    assert.equal(r.outputs.skip, "false");
    // and a tag that only looks like it (the dot is a dot) is not this release either
    const { dir: other } = sandbox();
    const odd = exec(
      guard,
      other,
      env(target(other, { release: "v1x2.3" }), { TAG: "v1.2.3" }),
    );
    assert.equal(odd.outputs.skip, "false");
  });

  it("in branch mode skips a target that holds upgrade/<tag>, and goes on otherwise", () => {
    const { dir } = sandbox();
    const held = exec(
      guard,
      dir,
      env(target(dir, { branches: [`upgrade/${TAG}`] }), { MODE: "branch" }),
    );
    assert.equal(held.outputs.skip, "true");
    const { dir: fresh } = sandbox();
    const none = exec(guard, fresh, env(target(fresh), { MODE: "branch" }));
    assert.equal(none.outputs.skip, "false");
  });

  it("fails, and says why, for a target it cannot read", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(`file://${dir}/missing.git`));
    assert.notEqual(r.status, 0);
    assert.match(r.out, /could not be read/);
  });
});

describe("the replicator action, executed: the stored App", () => {
  const app = named("Read the App").step;

  /** An engine that answers `infra secrets get NAME --out FILE` from a table, and fails for a name that is not stored. */
  function engine(dir: string, table: Record<string, string>) {
    const file = path.join(dir, "fake-orchestrator.js");
    fs.writeFileSync(
      file,
      `const fs = require("node:fs");
const table = ${JSON.stringify(table)};
const a = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(a) + "\\n");
const name = a[3];
if (!(name in table)) { console.error("error: " + name + " is not stored"); process.exit(1); }
for (const l of table[name].split("\\n")) if (l.length >= 8) console.log("::add-mask::" + l);
fs.writeFileSync(a[a.indexOf("--out") + 1], table[name], { mode: 0o600 });
console.log("secret " + name + " written to " + a[a.indexOf("--out") + 1]);
`,
    );
    return file;
  }
  const KEY = "-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----";
  /** The default branch's environment file, checked out at a path of its own: not a file of the tag's tree. */
  const CONFIG_PATH = ".default-branch/orchestrator.config.ts";
  const configAt = (dir: string) => {
    fs.mkdirSync(path.join(dir, ".default-branch"), { recursive: true });
    fs.writeFileSync(path.join(dir, CONFIG_PATH), "export default {};\n");
    return CONFIG_PATH;
  };
  const base = (dir: string, table: Record<string, string>) => ({
    FACTORY_BIN: engine(dir, table),
    STUB_LOG: path.join(dir, "engine.log"),
    REPLICATOR_STATE_TOKEN: "state-token-value",
    ORCHESTRATOR_STATE_ACCOUNT: "",
    STAGE: "production",
    CONFIG: configAt(dir),
    REPOSITORY: "Acme/hq",
  });

  it("reads the current names with the stage and the config, and hands on the id and the key", () => {
    const { dir } = sandbox();
    const r = exec(
      app,
      dir,
      base(dir, { replicatorAppId: "12345\n", replicatorAppPrivateKey: KEY }),
    );
    assert.equal(r.status, 0);
    assert.equal(r.outputs.id, "12345");
    assert.equal(r.outputs.private_key, KEY);
    // the stage and the config are the caller's; the verb is the engine's
    const calls = fs
      .readFileSync(path.join(dir, "engine.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    assert.deepEqual(
      calls.map((c) => c[3]),
      ["replicatorAppId", "replicatorAppPrivateKey"],
    );
    for (const c of calls) {
      assert.deepEqual(c.slice(0, 2), ["infra", "secrets"]);
      assert.deepEqual(
        ["--stage", "production", "--config", CONFIG_PATH].filter(
          (x) => !c.includes(x),
        ),
        [],
      );
    }
    // the key is in a step output, never in the job log, and the state token is nowhere in the output
    // the verb's own mask lines reach the runner (stdout is not discarded); every other line stays free of the key
    assert.ok(r.out.includes("::add-mask::-----BEGIN KEY-----"), r.out);
    assert.ok(
      !r.out
        .split("\n")
        .filter((l) => !l.startsWith("::add-mask::"))
        .join("\n")
        .includes("BEGIN KEY"),
    );
    assert.ok(!r.raw.includes("state-token-value"), r.raw);
  });

  it("refuses a config that is a file of the tag's own tree: it is loaded with the state token", () => {
    const { dir } = sandbox();
    fs.writeFileSync(
      path.join(dir, "orchestrator.config.ts"),
      "export default {};\n",
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feat: a config in the tag"]);
    const r = exec(app, dir, {
      ...base(dir, { replicatorAppId: "1", replicatorAppPrivateKey: KEY }),
      CONFIG: "orchestrator.config.ts",
    });
    assert.notEqual(r.status, 0);
    assert.match(r.out, /is a file of the tag's tree/);
    assert.equal(r.outputs.id, undefined);
    assert.equal(fs.existsSync(path.join(dir, "engine.log")), false);
  });

  it("refuses a config that is not there", () => {
    const { dir } = sandbox();
    fs.rmSync(path.join(dir, "default-branch"), {
      recursive: true,
      force: true,
    });
    const r = exec(app, dir, {
      ...base(dir, { replicatorAppId: "1", replicatorAppPrivateKey: KEY }),
      CONFIG: "default-branch/orchestrator.config.ts",
    });
    assert.notEqual(r.status, 0);
    assert.match(r.out, /is not there/);
  });

  it("reads the current names only: an App stored under any other name is not configured", () => {
    const { dir } = sandbox();
    const r = exec(
      app,
      dir,
      base(dir, { distributionAppId: "777", distributionAppPrivateKey: KEY }),
    );
    assert.notEqual(r.status, 0);
    assert.ok(r.out.includes("replicatorAppId is not stored"), r.out);
    assert.equal(r.outputs.id, undefined);
  });

  it("fails, naming the command that stores it, when no App is stored", () => {
    const { dir } = sandbox();
    const r = exec(app, dir, base(dir, {}));
    assert.notEqual(r.status, 0);
    assert.ok(
      r.out.includes(
        "hq setup app link --purpose replicator --repository Acme/hq",
      ),
      r.out,
    );
    assert.equal(r.outputs.id, undefined);
  });

  it("fails without the state credential, and for an id that is not a number", () => {
    const { dir } = sandbox();
    const none = exec(app, dir, {
      ...base(dir, { replicatorAppId: "1", replicatorAppPrivateKey: KEY }),
      REPLICATOR_STATE_TOKEN: "",
    });
    assert.notEqual(none.status, 0);
    assert.match(none.out, /needs the state credential/);
    const bad = exec(
      app,
      dir,
      base(dir, { replicatorAppId: "abc", replicatorAppPrivateKey: KEY }),
    );
    assert.notEqual(bad.status, 0);
    assert.match(bad.out, /not a number/);
  });

  it("leaves no value on the runner's disk", () => {
    const { dir } = sandbox();
    exec(
      app,
      dir,
      base(dir, { replicatorAppId: "1", replicatorAppPrivateKey: KEY }),
    );
    assert.deepEqual(
      fs.readdirSync(path.join(dir, "tmp")).filter((f) => /app/.test(f)),
      [],
    );
  });
});

describe("the replicator action, executed: export, gate, notes, publish", () => {
  const read = (log: string) =>
    fs
      .readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) => JSON.parse(l) as { name: string; argv: string[]; token: string },
      );
  const VALUES = JSON.stringify({
    siteDomain: "docs.acme.org",
    pagesProject: "acme-docs",
    appDomain: "app.acme.org",
    appPagesProject: "acme-app",
    stateAccountId: "1234567890abcdef1234567890abcdef",
  });

  function run(extra: Record<string, string> = {}) {
    const { dir, log } = sandbox();
    const resolved = exec(named("Check the inputs").step, dir, {
      ...CALLER,
      VALUES,
    });
    assert.equal(resolved.status, 0);
    const common = {
      STUB_LOG: log,
      ENGINE: ".factory",
      MANIFEST,
      TAG,
      SHA: resolved.outputs.sha!,
      OWNER: "Acme",
      TARGET_NAME: "hq",
      OWNER_NAME: "Acme Labs",
      API_ORIGIN: "https://api.example.com",
      WORK: resolved.outputs.work!,
      VALUES,
      REMOTE: "https://github.com/Acme/hq.git",
      MODE: "push",
      DRY_RUN: "false",
      CN_PUBLISH_TOKEN: "minted-token",
      ...extra,
    };
    const results = [
      "Export",
      "Check the copy",
      "Write the release",
      "Publish the copy",
    ].map((n) => exec(named(n).step, dir, common));
    return { dir, log, results };
  }

  it("exports the tag's commit for the target's owner, and the copy's repository name", () => {
    const { log, results } = run();
    assert.deepEqual(
      results.map((r) => r.status),
      [0, 0, 0, 0],
    );
    const [exp] = read(log);
    assert.equal(exp!.name, "export");
    assert.deepEqual(
      ["--tag", TAG, "--owner", "Acme", "--name", "hq"].filter(
        (x) => !exp!.argv.includes(x),
      ),
      [],
    );
    assert.deepEqual(
      ["--owner-name", "Acme Labs"].filter((x) => !exp!.argv.includes(x)),
      [],
    );
    assert.equal(exp!.argv[exp!.argv.indexOf("--manifest") + 1], MANIFEST);
    // the revision is a commit, never a branch name
    assert.match(exp!.argv[exp!.argv.indexOf("--rev") + 1]!, /^[0-9a-f]{40}$/);
  });

  it("lifts exactly the declared values for the target, in the gate, the notes and the publish", () => {
    const { log } = run();
    const calls = read(log);
    assert.deepEqual(
      calls.map((c) => c.name),
      ["export", "check", "notes", "publish"],
    );
    for (const c of calls.slice(1)) {
      const lifted = c.argv
        .map((a, i) => (a === "--allow-value" ? c.argv[i + 1] : undefined))
        .filter(Boolean)
        .sort();
      assert.deepEqual(
        { verb: c.name, lifted },
        {
          verb: c.name,
          lifted: [
            "1234567890abcdef1234567890abcdef",
            "acme-app",
            "acme-docs",
            "app.acme.org",
            "docs.acme.org",
          ],
        },
      );
      // every verb reads the replica's own manifest, never the default one
      assert.deepEqual(
        {
          verb: c.name,
          manifest: c.argv[c.argv.indexOf("--manifest") + 1],
        },
        {
          verb: c.name,
          manifest: MANIFEST,
        },
      );
    }
    // the gate runs the copy's own checks, against this repository's names, for this owner only
    const gate = calls[1]!.argv;
    assert.deepEqual(
      ["--run", "--source", ".", "--target-owner", "Acme"].filter(
        (x) => !gate.includes(x),
      ),
      [],
    );
    assert.ok(!gate.includes("--keep-going"));
  });

  it("renders the copy with the declared values: the export takes each as --value, and none when none are declared", () => {
    const withValues = read(run().log).find((c) => c.name === "export")!;
    const declared = withValues.argv
      .map((a, i) => (a === "--value" ? withValues.argv[i + 1] : undefined))
      .filter(Boolean)
      .sort();
    assert.deepEqual(declared, [
      "appDomain=app.acme.org",
      "appPagesProject=acme-app",
      "pagesProject=acme-docs",
      "siteDomain=docs.acme.org",
      "stateAccountId=1234567890abcdef1234567890abcdef",
    ]);
    // The same literals the gate lifts, and nothing else rides along.
    const none = read(run({ VALUES: "{}" }).log).find(
      (c) => c.name === "export",
    )!;
    assert.ok(!none.argv.includes("--value"));
  });

  it("passes no allow-value when the replica declares none", () => {
    const { log } = run({ VALUES: "{}" });
    for (const c of read(log)) assert.ok(!c.argv.includes("--allow-value"));
  });

  it("publishes with the token in the environment and never in an argument, and honours the mode", () => {
    const { log } = run({ MODE: "branch" });
    const pub = read(log).find((c) => c.name === "publish")!;
    assert.equal(pub.token, "minted-token");
    assert.ok(!pub.argv.join(" ").includes("minted-token"));
    assert.deepEqual(
      [
        "--tag",
        TAG,
        "--remote",
        "https://github.com/Acme/hq.git",
        "--mode",
        "branch",
        "--owner",
        "Acme",
      ].filter((x) => !pub.argv.includes(x)),
      [],
    );
    assert.ok(!pub.argv.includes("--dry-run"));
  });

  it("a dry run passes --dry-run and records what the publish said", () => {
    const { dir, results, log } = run({ DRY_RUN: "true" });
    const pub = read(log).find((c) => c.name === "publish")!;
    assert.ok(pub.argv.includes("--dry-run"));
    assertParts(results[3]!.outputs, {
      status: "dry-run",
      commit: "c0ffee",
    });
    // the Check steps ran in the dry run too: only the push is skipped
    assert.deepEqual(
      read(log).map((c) => c.name),
      ["export", "check", "notes", "publish"],
    );
    assert.equal(fs.existsSync(dir), true);
  });

  it("refuses a publish that answers no known status", () => {
    const { dir, log } = sandbox();
    const publish = path.join(
      dir,
      ".factory/packages/orchestrator/src/replicator/publish.ts",
    );
    fs.writeFileSync(
      publish,
      'console.log(JSON.stringify({ status: "?" }));\n',
    );
    const r = exec(named("Publish the copy").step, dir, {
      STUB_LOG: log,
      ENGINE: ".factory",
      TAG,
      OWNER: "Acme",
      VALUES: "{}",
      WORK: path.join(dir, "tmp", "w"),
      REMOTE: "https://github.com/Acme/hq.git",
      MODE: "push",
      DRY_RUN: "false",
      CN_PUBLISH_TOKEN: "t",
    });
    assert.notEqual(r.status, 0);
  });
});

describe("the replicator action, executed: the report", () => {
  const report = named("Report").step;
  const env = (change: Record<string, string>) => ({
    SKIPPED: "",
    STATUS: "",
    COMMIT: "",
    FOUND_COMMIT: "",
    TARGET: "Acme/hq",
    TAG,
    MODE: "push",
    DRY_RUN: "false",
    GITHUB_STEP_SUMMARY: "/dev/null",
    ...change,
  });

  it("says skipped when the guard skipped, and what the publish said otherwise", () => {
    const { dir } = sandbox();
    assert.equal(
      exec(report, dir, env({ SKIPPED: "true" })).outputs.status,
      "skipped",
    );
    assertParts(
      exec(report, dir, env({ STATUS: "published", COMMIT: "abc" })).outputs,
      { status: "published", commit: "abc" },
    );
    // a skip made no commit of its own: it reports the release commit the guard found on the target
    assertParts(
      exec(report, dir, env({ SKIPPED: "true", FOUND_COMMIT: "f".repeat(40) }))
        .outputs,
      { status: "skipped", commit: "f".repeat(40) },
    );
    assertParts(
      exec(report, dir, env({ SKIPPED: "true", COMMIT: "stale" })).outputs,
      { status: "skipped", commit: "" },
    );
  });
});
