import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadAction } from "./helpers/run-workflow-step";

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
const name = path.basename(process.argv[1], ".mjs");
appendFileSync(process.env.STUB_LOG, JSON.stringify({ name, argv: process.argv.slice(2), token: process.env.CN_PUBLISH_TOKEN ?? null }) + "\\n");
if (name === "publish")
  console.log(JSON.stringify(process.argv.includes("--dry-run") ? { status: "dry-run", commit: "c0ffee" } : { status: "published", commit: "c0ffee", tag: "v1.2.3" }));
`;

/** A caller checked out at the tag, with the engine's scripts at `.factory/` and the replica's manifest. */
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replicator-action-"));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  for (const s of ["export", "check", "notes", "publish"])
    put(`.factory/packages/orchestrator/replicator/${s}.mjs`, STUB);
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
    expect(doc.runs.using).toBe("composite");
    expect(code).not.toMatch(/\bsecrets\./);
    expect(code).not.toMatch(/id-token|permissions:/);
  });

  it("takes the state token as its one credential, an input no dispatch can carry", () => {
    const credentials = Object.keys(doc.inputs).filter((k) =>
      /token|secret|key|password|credential/i.test(k),
    );
    expect(credentials).toEqual(["state-token"]);
    // it reaches exactly one step, as the environment of the step that reads the stored App
    const holders = steps.filter((s) =>
      JSON.stringify(s).includes("inputs.state-token"),
    );
    expect(holders.map((s) => s.name)).toEqual([
      "Read the App from the orchestrator store",
    ]);
    expect(holders[0]!.env).toMatchObject({
      REPLICATOR_STATE_TOKEN: "${{ inputs.state-token }}",
    });
    // never echoed, never written for a later step, never an argument of the verb
    expect(holders[0]!.run).not.toMatch(
      /REPLICATOR_STATE_TOKEN.*(GITHUB_ENV|GITHUB_OUTPUT)|echo[^\n]*REPLICATOR_STATE_TOKEN|--token/,
    );
  });

  it("uses only SHA-pinned actions, and installs nothing itself", () => {
    const uses = steps.map((s) => s.uses).filter((u): u is string => !!u);
    expect(uses.map((u) => u.split("@")[0])).toEqual([
      "actions/create-github-app-token",
      "actions/create-github-app-token",
    ]);
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/);
    // and each carries the version it is, in a comment, so a reviewer knows what the commit is
    for (const line of raw.split("\n").filter((l) => /^\s*uses:/.test(l)))
      expect(line).toMatch(/@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    expect(raw).not.toMatch(
      /pulumi|curl[^\n]*\|\s*(sudo\s+)?(ba)?sh|npm |npx |pnpm install/i,
    );
  });

  it("every run step names bash, and no run body holds an expression", () => {
    for (const s of steps.filter((x) => x.run !== undefined)) {
      expect({ step: s.name, shell: s.shell }).toEqual({
        step: s.name,
        shell: "bash",
      });
      const body = (s.run ?? "")
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
      expect({ step: s.name, expr: /\$\{\{/.test(body) }).toEqual({
        step: s.name,
        expr: false,
      });
    }
  });

  it("mints each token for ONE repository, the replica's: the guard token only reads, the publish token has the replicator App's permissions and a dry run only reads", () => {
    const mints = steps.filter((s) =>
      s.uses?.startsWith("actions/create-github-app-token"),
    );
    expect(mints.map((s) => s.id)).toEqual(["guard_token", "publish_token"]);
    for (const m of mints) {
      expect(m.with).toMatchObject({
        owner: "${{ steps.resolve.outputs.owner }}",
        repositories: "${{ steps.resolve.outputs.target }}",
      });
    }
    // The guard token only reads: contents (and the metadata GitHub always adds), no other permission.
    expect(mints[0]!.with!["permission-contents"]).toBe("read");
    expect(
      Object.keys(mints[0]!.with!).filter((k) => k.startsWith("permission-")),
    ).toEqual(["permission-contents"]);
    // The publish token carries the replicator App's permissions (docs/github-apps.md): contents, plus
    // workflows (the copy holds workflow files) and actions (dispatch and re-run), and a dry run asks
    // for neither of those two.
    expect(mints[1]!.with!["permission-contents"]).toBe(
      "${{ inputs.dry-run == 'true' && 'read' || 'write' }}",
    );
    expect(mints[1]!.with!["permission-workflows"]).toBe(
      "${{ inputs.dry-run != 'true' && 'write' || '' }}",
    );
    expect(mints[1]!.with!["permission-actions"]).toBe(
      "${{ inputs.dry-run != 'true' && 'write' || '' }}",
    );
    expect(
      Object.keys(mints[1]!.with!)
        .filter((k) => k.startsWith("permission-"))
        .sort(),
    ).toEqual([
      "permission-actions",
      "permission-contents",
      "permission-workflows",
    ]);
  });

  it("hands a minted token to git through the environment of two steps, and to no argument", () => {
    const holders = steps.filter((s) =>
      /steps\.(guard|publish)_token\.outputs\.token/.test(JSON.stringify(s)),
    );
    expect(holders.map((s) => s.id)).toEqual(["guard", "publish"]);
    for (const h of holders)
      expect(h.env).toMatchObject({
        CN_PUBLISH_TOKEN: expect.stringMatching(/outputs\.token \}\}$/),
      });
    // the helper reads it from the environment; it is never put in a URL or on a command line
    expect(code).toContain('echo "password=$CN_PUBLISH_TOKEN"');
    expect(code).not.toMatch(/https:\/\/[^\s"']*(@|\$CN_PUBLISH_TOKEN)/);
    for (const h of holders)
      expect(h.run).not.toMatch(/--(token|password)\b|-p \$CN/);
  });

  it("runs the four verbs in order, after the guard, and publishes last", () => {
    const names = steps.map((s) => s.id ?? s.name);
    const at = (needle: string) =>
      steps.findIndex((s) => (s.name ?? "").startsWith(needle));
    expect(at("Check the inputs")).toBe(0);
    expect(at("Read the App")).toBeLessThan(
      at("Does the replica already hold"),
    );
    expect(at("Does the replica already hold")).toBeLessThan(at("Export"));
    expect(at("Export")).toBeLessThan(at("Check the copy"));
    expect(at("Check the copy")).toBeLessThan(at("Write the release notes"));
    // the write token is minted after the long gate, so it cannot run out during it
    expect(at("Write the release notes")).toBeLessThan(
      at("Mint the publish token"),
    );
    expect(at("Mint the publish token")).toBeLessThan(at("Publish the copy"));
    expect(names.at(-1)).toBe("report");
    // everything after the guard is skipped when the target already holds the release
    for (const s of steps.slice(at("Export"), at("Report")))
      expect(s.if).toContain("steps.guard.outputs.skip != 'true'");
  });
});

describe("the replicator action, executed: the inputs and the loop guard", () => {
  const resolve = named("Check the inputs").step;

  it("names the owner and the target, and reads the tag's commit", () => {
    const { dir } = sandbox();
    const r = exec(resolve, dir, CALLER);
    expect(r.status).toBe(0);
    expect(r.outputs).toMatchObject({
      owner: "Acme",
      target: "hq",
      repository: "Acme/hq",
      tag: TAG,
      remote: "https://github.com/Acme/hq.git",
      work: path.join(dir, "tmp", "replica-hq"),
    });
    expect(r.outputs.sha).toBe(git(dir, ["rev-parse", "HEAD"]).trim());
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
    expect(ok.status).toBe(0);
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
      expect({ values, status: r.status }).toEqual({ values, status: 1 });
      expect(r.out).toMatch(/values must be a JSON object of declared keys/);
    }
  });

  it.each([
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
  ])("refuses %s", (_, change, message) => {
    const { dir } = sandbox();
    const r = exec(resolve, dir, { ...CALLER, ...change });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(message);
    expect(r.outputs.owner).toBeUndefined();
  });

  it("refuses a tag whose commit is not on the default branch, before anything else of the checkout is read", () => {
    const { dir } = sandbox();
    // a commit that only the tag holds: the trunk stays where it was
    fs.writeFileSync(path.join(dir, "crafted.txt"), "x\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feat: a commit nobody reviewed"]);
    git(dir, ["tag", "-a", "v1.2.4", "-m", "v1.2.4"]);
    const off = exec(resolve, dir, { ...CALLER, TAG: "v1.2.4" });
    expect(off.status).not.toBe(0);
    expect(off.out).toMatch(/is not an ancestor of main/);
    expect(off.outputs.owner).toBeUndefined();
    // a trunk that is not in the checkout, or a name that is not a branch name, is refused too
    const { dir: fresh } = sandbox();
    const gone = exec(resolve, fresh, { ...CALLER, DEFAULT_BRANCH: "trunk" });
    expect(gone.status).not.toBe(0);
    expect(gone.out).toMatch(/default branch \(trunk\) is not in the checkout/);
    for (const branch of ["", "-x", "a b", "a;b"]) {
      const r = exec(resolve, fresh, { ...CALLER, DEFAULT_BRANCH: branch });
      expect({ branch, status: r.status }).toEqual({ branch, status: 1 });
      expect(r.out).toMatch(/default branch of this repository is not known/);
    }
  });

  it("checks the ancestry with git alone: the step runs no file of the checkout before it holds", () => {
    const body = resolve.run ?? "";
    const before = body.slice(0, body.indexOf("merge-base --is-ancestor"));
    expect(before).not.toMatch(/\bnode\b|\bpnpm\b|\.factory\/|source\b.*\.sh/);
  });

  it("refuses an engine checkout that has no replicator", () => {
    const { dir } = sandbox();
    fs.rmSync(path.join(dir, ".factory/packages/orchestrator/replicator"), {
      recursive: true,
    });
    const r = exec(resolve, dir, CALLER);
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("check the engine out first");
  });

  it("refuses a tag the checkout does not hold, and a checkout that is not at the tag", () => {
    const { dir } = sandbox();
    const missing = exec(resolve, dir, { ...CALLER, TAG: "v9.9.9" });
    expect(missing.status).not.toBe(0);
    expect(missing.out).toMatch(/not in the checkout/);
    fs.writeFileSync(path.join(dir, "later.txt"), "x\n");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feat: after the release"]);
    const later = exec(resolve, dir, CALLER);
    expect(later.status).not.toBe(0);
    expect(later.out).toMatch(/not at v1\.2\.3/);
  });

  describe("the loop guard that needs no credential", () => {
    it("refuses a replica that names this repository itself, in any case", () => {
      const { dir } = sandbox();
      for (const repository of ["source-org/source", "Source-Org/SOURCE"]) {
        const r = exec(resolve, dir, { ...CALLER, REPOSITORY: repository });
        expect(r.status).not.toBe(0);
        expect(r.out).toMatch(/is this repository/);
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
      expect(r.status).not.toBe(0);
      expect(r.out).toMatch(/never published to an ancestor/);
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
      expect(r.status).toBe(0);
      expect(r.out).toMatch(/itself a copy/);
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
    expect(r.status).toBe(0);
    expect(r.outputs.skip).toBe("false");
  });

  it("goes on for an empty target, the first release becoming its first commit", () => {
    const { dir } = sandbox();
    const bare = path.join(dir, "empty.git");
    fs.mkdirSync(bare);
    git(bare, ["init", "-q", "--bare"]);
    const r = exec(guard, dir, env(`file://${bare}`));
    expect(r.status).toBe(0);
    expect(r.outputs.skip).toBe("false");
  });

  it("skips a tag the target already holds as a release of this source: a re-run does nothing twice", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir, { release: TAG })));
    expect(r.status).toBe(0);
    expect(r.outputs.skip).toBe("true");
    expect(r.out).toMatch(/already holds v1\.2\.3 as a release/);
  });

  it("reports the release commit a skip found, only when it is the release on the target's main", () => {
    const { dir } = sandbox();
    const remote = target(dir, { release: TAG });
    const bare = remote.replace("file://", "");
    const held = exec(guard, dir, env(remote));
    expect(held.outputs.skip).toBe("true");
    expect(held.outputs.commit).toBe(
      git(bare, ["rev-parse", `refs/tags/${TAG}^{commit}`]).trim(),
    );
    // a branch-mode release has no commit on main, and a skip there reports none
    const { dir: branch } = sandbox();
    const branchHeld = exec(
      guard,
      branch,
      env(target(branch, { branches: [`upgrade/${TAG}`] }), { MODE: "branch" }),
    );
    expect(branchHeld.outputs).toMatchObject({ skip: "true", commit: "" });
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
    expect(later.outputs).toMatchObject({ skip: "true", commit: "" });
    expect(later.out).toMatch(/not as a release commit on its main/);
  });

  it("REFUSES a tag the target holds as anything else: the source of this copy holds every tag of its own", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir, { plain: TAG })));
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/never published to an ancestor/);
    expect(r.outputs.skip).toBeUndefined();
  });

  it("does not take another tag's release for this one", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(target(dir, { release: "v1.2.30" })));
    expect(r.status).toBe(0);
    expect(r.outputs.skip).toBe("false");
    // and a tag that only looks like it (the dot is a dot) is not this release either
    const { dir: other } = sandbox();
    const odd = exec(
      guard,
      other,
      env(target(other, { release: "v1x2.3" }), { TAG: "v1.2.3" }),
    );
    expect(odd.outputs.skip).toBe("false");
  });

  it("in branch mode skips a target that holds upgrade/<tag>, and goes on otherwise", () => {
    const { dir } = sandbox();
    const held = exec(
      guard,
      dir,
      env(target(dir, { branches: [`upgrade/${TAG}`] }), { MODE: "branch" }),
    );
    expect(held.outputs.skip).toBe("true");
    const { dir: fresh } = sandbox();
    const none = exec(guard, fresh, env(target(fresh), { MODE: "branch" }));
    expect(none.outputs.skip).toBe("false");
  });

  it("fails, and says why, for a target it cannot read", () => {
    const { dir } = sandbox();
    const r = exec(guard, dir, env(`file://${dir}/missing.git`));
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/could not be read/);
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
    expect(r.status).toBe(0);
    expect(r.outputs.id).toBe("12345");
    expect(r.outputs.private_key).toBe(KEY);
    // the stage and the config are the caller's; the verb is the engine's
    const calls = fs
      .readFileSync(path.join(dir, "engine.log"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    expect(calls.map((c) => c[3])).toEqual([
      "replicatorAppId",
      "replicatorAppPrivateKey",
    ]);
    for (const c of calls) {
      expect(c.slice(0, 2)).toEqual(["infra", "secrets"]);
      expect(c).toEqual(
        expect.arrayContaining([
          "--stage",
          "production",
          "--config",
          CONFIG_PATH,
        ]),
      );
    }
    // the key is in a step output, never in the job log, and the state token is nowhere in the output
    // the verb's own mask lines reach the runner (stdout is not discarded); every other line stays free of the key
    expect(r.out).toContain("::add-mask::-----BEGIN KEY-----");
    expect(
      r.out
        .split("\n")
        .filter((l) => !l.startsWith("::add-mask::"))
        .join("\n"),
    ).not.toContain("BEGIN KEY");
    expect(r.raw).not.toContain("state-token-value");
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
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/is a file of the tag's tree/);
    expect(r.outputs.id).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "engine.log"))).toBe(false);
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
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/is not there/);
  });

  it("reads the current names only: an App stored under any other name is not configured", () => {
    const { dir } = sandbox();
    const r = exec(
      app,
      dir,
      base(dir, { distributionAppId: "777", distributionAppPrivateKey: KEY }),
    );
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("replicatorAppId is not stored");
    expect(r.outputs.id).toBeUndefined();
  });

  it("fails, naming the command that stores it, when no App is stored", () => {
    const { dir } = sandbox();
    const r = exec(app, dir, base(dir, {}));
    expect(r.status).not.toBe(0);
    expect(r.out).toContain(
      "hq setup app link --purpose replicator --repository Acme/hq",
    );
    expect(r.outputs.id).toBeUndefined();
  });

  it("fails without the state credential, and for an id that is not a number", () => {
    const { dir } = sandbox();
    const none = exec(app, dir, {
      ...base(dir, { replicatorAppId: "1", replicatorAppPrivateKey: KEY }),
      REPLICATOR_STATE_TOKEN: "",
    });
    expect(none.status).not.toBe(0);
    expect(none.out).toMatch(/needs the state credential/);
    const bad = exec(
      app,
      dir,
      base(dir, { replicatorAppId: "abc", replicatorAppPrivateKey: KEY }),
    );
    expect(bad.status).not.toBe(0);
    expect(bad.out).toMatch(/not a number/);
  });

  it("leaves no value on the runner's disk", () => {
    const { dir } = sandbox();
    exec(
      app,
      dir,
      base(dir, { replicatorAppId: "1", replicatorAppPrivateKey: KEY }),
    );
    expect(
      fs.readdirSync(path.join(dir, "tmp")).filter((f) => /app/.test(f)),
    ).toEqual([]);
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
    expect(resolved.status).toBe(0);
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
    expect(results.map((r) => r.status)).toEqual([0, 0, 0, 0]);
    const [exp] = read(log);
    expect(exp!.name).toBe("export");
    expect(exp!.argv).toEqual(
      expect.arrayContaining(["--tag", TAG, "--owner", "Acme", "--name", "hq"]),
    );
    expect(exp!.argv).toEqual(
      expect.arrayContaining(["--owner-name", "Acme Labs"]),
    );
    expect(exp!.argv[exp!.argv.indexOf("--manifest") + 1]).toBe(MANIFEST);
    // the revision is a commit, never a branch name
    expect(exp!.argv[exp!.argv.indexOf("--rev") + 1]).toMatch(/^[0-9a-f]{40}$/);
  });

  it("lifts exactly the declared values for the target, in the gate, the notes and the publish", () => {
    const { log } = run();
    const calls = read(log);
    expect(calls.map((c) => c.name)).toEqual([
      "export",
      "check",
      "notes",
      "publish",
    ]);
    for (const c of calls.slice(1)) {
      const lifted = c.argv
        .map((a, i) => (a === "--allow-value" ? c.argv[i + 1] : undefined))
        .filter(Boolean)
        .sort();
      expect({ verb: c.name, lifted }).toEqual({
        verb: c.name,
        lifted: [
          "1234567890abcdef1234567890abcdef",
          "acme-app",
          "acme-docs",
          "app.acme.org",
          "docs.acme.org",
        ],
      });
      // every verb reads the replica's own manifest, never the default one
      expect({
        verb: c.name,
        manifest: c.argv[c.argv.indexOf("--manifest") + 1],
      }).toEqual({
        verb: c.name,
        manifest: MANIFEST,
      });
    }
    // the gate runs the copy's own checks, against this repository's names, for this owner only
    const gate = calls[1]!.argv;
    expect(gate).toEqual(
      expect.arrayContaining([
        "--run",
        "--source",
        ".",
        "--target-owner",
        "Acme",
      ]),
    );
    expect(gate).not.toContain("--keep-going");
  });

  it("renders the copy with the declared values: the export takes each as --value, and none when none are declared", () => {
    const withValues = read(run().log).find((c) => c.name === "export")!;
    const declared = withValues.argv
      .map((a, i) => (a === "--value" ? withValues.argv[i + 1] : undefined))
      .filter(Boolean)
      .sort();
    expect(declared).toEqual([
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
    expect(none.argv).not.toContain("--value");
  });

  it("passes no allow-value when the replica declares none", () => {
    const { log } = run({ VALUES: "{}" });
    for (const c of read(log)) expect(c.argv).not.toContain("--allow-value");
  });

  it("publishes with the token in the environment and never in an argument, and honours the mode", () => {
    const { log } = run({ MODE: "branch" });
    const pub = read(log).find((c) => c.name === "publish")!;
    expect(pub.token).toBe("minted-token");
    expect(pub.argv.join(" ")).not.toContain("minted-token");
    expect(pub.argv).toEqual(
      expect.arrayContaining([
        "--tag",
        TAG,
        "--remote",
        "https://github.com/Acme/hq.git",
        "--mode",
        "branch",
        "--owner",
        "Acme",
      ]),
    );
    expect(pub.argv).not.toContain("--dry-run");
  });

  it("a dry run passes --dry-run and records what the publish said", () => {
    const { dir, results, log } = run({ DRY_RUN: "true" });
    const pub = read(log).find((c) => c.name === "publish")!;
    expect(pub.argv).toContain("--dry-run");
    expect(results[3]!.outputs).toMatchObject({
      status: "dry-run",
      commit: "c0ffee",
    });
    // the Check steps ran in the dry run too: only the push is skipped
    expect(read(log).map((c) => c.name)).toEqual([
      "export",
      "check",
      "notes",
      "publish",
    ]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("refuses a publish that answers no known status", () => {
    const { dir, log } = sandbox();
    const publish = path.join(
      dir,
      ".factory/packages/orchestrator/replicator/publish.mjs",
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
    expect(r.status).not.toBe(0);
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
    expect(exec(report, dir, env({ SKIPPED: "true" })).outputs.status).toBe(
      "skipped",
    );
    expect(
      exec(report, dir, env({ STATUS: "published", COMMIT: "abc" })).outputs,
    ).toMatchObject({ status: "published", commit: "abc" });
    // a skip made no commit of its own: it reports the release commit the guard found on the target
    expect(
      exec(report, dir, env({ SKIPPED: "true", FOUND_COMMIT: "f".repeat(40) }))
        .outputs,
    ).toMatchObject({ status: "skipped", commit: "f".repeat(40) });
    expect(
      exec(report, dir, env({ SKIPPED: "true", COMMIT: "stale" })).outputs,
    ).toMatchObject({ status: "skipped", commit: "" });
  });
});
