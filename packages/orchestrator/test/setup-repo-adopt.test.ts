import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { parse } from "yaml";
import { run, type Io } from "../src/cli.ts";
import { renderCheck } from "../src/setup/repo-check.ts";
import { renderShortScript } from "../src/setup/repo-script.ts";
import { tempDir } from "@clankerlabs/common/testing";

/**
 * What a maintainer sees when a repository takes HQ in and lets it go: the short script and its one pinned
 * commit, the check, `--remove`, and the pull request in the repository's own origin.
 */

let tmp: string;
let dir: string;
let env: NodeJS.ProcessEnv;

const CONTAINER = ".devcontainer/devcontainer.json";
const SCRIPT = ".devcontainer/sandbox-setup.sh";
const SETTINGS = ".claude/settings.json";
const CHECK = ".github/workflows/sandbox-setup.yml";

const sh = (cmd: string, args: string[], cwd = dir) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", env, cwd });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const git = (...args: string[]) => sh("git", args);
const put = (rel: string, text: string, root = dir) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const get = (rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
const has = (rel: string) => fs.existsSync(path.join(dir, rel));
/** A program of that name, first on the PATH. */
const stub = (name: string, body: string) => {
  put(`bin/${name}`, `#!/bin/bash\n${body}\n`, tmp);
  fs.chmodSync(path.join(tmp, "bin", name), 0o755);
};
const tree = () =>
  sh("git", ["ls-files", "--cached", "--others"]).split("\n").sort();

beforeEach(() => {
  tmp = tempDir("setup-repo-adopt-");
  dir = path.join(tmp, "shop");
  env = {
    ...process.env,
    PATH: `${path.join(tmp, "bin")}:${process.env.PATH}`,
    HOME: tmp,
    GIT_CONFIG_GLOBAL: path.join(tmp, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  put(
    "gitconfig",
    `[user]\n\tname = A\n\temail = a@example.com\n[url "${tmp}/remote/"]\n\tinsteadOf = https://github.com/\n`,
    tmp,
  );
  fs.mkdirSync(dir);
  git("init", "-q", "-b", "main");
  put("package.json", '{ "dependencies": { "pg": "8" } }\n');
  put("package-lock.json", "{}\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  sh("git", ["clone", "-q", "--bare", dir, `${tmp}/remote/acme/shop.git`]);
  git("remote", "add", "origin", "https://github.com/acme/shop.git");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function setup(...args: string[]) {
  const out: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: (s) => out.push(s), env };
  const code = await run(["setup", "repo", dir, ...args], io);
  return { code, text: out.join("\n") };
}

describe("--remove", () => {
  it("after a setup, leaves the repository as it was", async () => {
    const before = tree();
    assert.equal((await setup("--write", "--script", "whole")).code, 0);
    assert.deepEqual(
      [CONTAINER, SCRIPT, SETTINGS, CHECK].map(has),
      Array(4).fill(true),
    );
    const shown = await setup("--remove");
    assert.match(shown.text, /nothing was removed yet/);
    assert.equal(has(SCRIPT), true);
    assert.equal((await setup("--remove", "--write")).code, 0);
    assert.deepEqual(tree(), before);
    for (const d of [".devcontainer", ".claude", ".github"])
      assert.deepEqual([d, has(d)], [d, false]);
    assert.match(
      (await setup("--remove", "--write")).text,
      /nothing of HQ's to remove/,
    );
  });

  it("keeps what is a person's: their hook, their ignore lines, an edited dev-container file", async () => {
    const mine = `${JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "true" }] }] } }, null, 2)}\n`;
    put(SETTINGS, mine);
    put(".gitignore", "dist\n");
    await setup("--write", "--script", "whole");
    put(CONTAINER, `${get(CONTAINER)}\n// ours now\n`);
    // A later run keeps the record of what was made.
    await setup("--write");
    const r = await setup("--remove", "--write");
    assert.match(r.text, /keep +\S+devcontainer\.json +it was edited/);
    assert.ok(get(CONTAINER).includes("// ours now"));
    assert.equal(get(SETTINGS), mine);
    assert.equal(get(".gitignore"), "dist\n");
    assert.deepEqual([SCRIPT, CHECK].map(has), [false, false]);
  });

  it("never touches a dev-container file or a script it did not write", async () => {
    put(CONTAINER, "{}\n");
    await setup("--write", "--script", "whole");
    await setup("--remove", "--write");
    assert.equal(get(CONTAINER), "{}\n");
    put(SCRIPT, "#!/bin/sh\necho mine\n");
    const r = await setup("--remove", "--write");
    assert.match(r.text, /it is not the script HQ wrote/);
    assert.equal(has(SCRIPT), true);
  });

  it("keeps git ignoring an env file that is still there", async () => {
    await setup("--write", "--script", "whole");
    const line = get(".gitignore").trim();
    put(line, "DATABASE_URL='x'\n");
    const r = await setup("--remove", "--write");
    assert.equal(get(".gitignore"), `${line}\n`);
    assert.match(r.text, /delete the file, then its line/);
  });
});

describe("the check", () => {
  it("is a workflow that can only read, runs the script, and is left out with --no-check", async () => {
    await setup("--write", "--script", "whole", "--no-check");
    assert.equal(has(CHECK), false);
    await setup("--write");
    const flow = parse(get(CHECK));
    assert.deepEqual(flow.permissions, { contents: "read" });
    assert.deepEqual(flow.on.pull_request.paths, [
      ".devcontainer/**",
      CHECK,
      "package-lock.json",
    ]);
    const steps = flow.jobs.setup.steps as { uses?: string; run?: string }[];
    for (const s of steps.filter((x) => x.uses))
      assert.match(s.uses!, /@[0-9a-f]{40}$/);
    assert.equal(
      steps.some((s) => s.run === `bash ${SCRIPT}`),
      true,
    );
  });

  it("with secrets: reads them by name, and does not run for a fork, which gets none", () => {
    const flow = parse(
      renderCheck({
        name: "shop",
        devcontainer: CONTAINER,
        secrets: ["STRIPE_KEY"],
      }),
    );
    assert.match(flow.jobs.setup.if, /fork != true/);
    const set = flow.jobs.setup.steps.filter((s: { env?: unknown }) => s.env);
    assert.equal(set.length, 2);
    assert.deepEqual(set[0].env, { STRIPE_KEY: "${{ secrets.STRIPE_KEY }}" });
  });

  it("another workflow of that name is left alone", async () => {
    put(CHECK, "name: mine\n");
    const r = await setup("--write", "--script", "whole");
    assert.equal(get(CHECK), "name: mine\n");
    assert.match(r.text, /is not HQ's/);
    await setup("--remove", "--write");
    assert.equal(get(CHECK), "name: mine\n");
  });
});

describe("the short script", () => {
  /** An engine whose `setup repo --print` prints a script that says how it was called. */
  function engine(): string {
    const at = `${tmp}/engine`;
    put("package.json", '{ "packageManager": "pnpm@10.28.0+sha512.x" }', at);
    put(
      "packages/orchestrator/bin/orchestrator.js",
      `require("fs").appendFileSync(${JSON.stringify(`${tmp}/prints`)}, "x");
console.log('echo "args: $*"; echo "root: $(cd "$(dirname "$0")/.." && pwd -P)"; echo ' + JSON.stringify(process.argv.slice(2).join(" ")));`,
      at,
    );
    sh("git", ["init", "-q", "-b", "main"], at);
    sh("git", ["add", "."], at);
    sh("git", ["commit", "-q", "-m", "release"], at);
    const commit = sh("git", ["rev-parse", "HEAD"], at);
    // A commit after it: the script takes the one it names, not the newest.
    sh("git", ["commit", "-q", "--allow-empty", "-m", "later"], at);
    sh("git", ["clone", "-q", "--bare", at, `${tmp}/remote/acme/hq.git`]);
    return commit;
  }
  const short = (ref: string) =>
    renderShortScript({
      name: "shop",
      release: { release: "v9.9.9", ref },
      repository: "acme/hq",
      devcontainer: CONTAINER,
      made: {},
    });
  it("names a dev-container file that is not in the default place, for the hash and for the release it runs", () => {
    const script = renderShortScript({
      name: "shop",
      release: { release: "v9.9.9", ref: "0".repeat(40) },
      repository: "acme/hq",
      devcontainer: ".devcontainer.json",
      made: {},
    });
    assert.ok(
      script.includes('sha256sum < "$repo/.devcontainer.json"'),
      script,
    );
    assert.ok(
      script.includes("--devcontainer .devcontainer.json --print"),
      script,
    );
    assert.ok(!short("0".repeat(40)).includes("--devcontainer"));
  });
  const runScript = (...args: string[]) =>
    spawnSync("bash", [SCRIPT, ...args], {
      encoding: "utf8",
      cwd: dir,
      env: { ...env, HQ_SANDBOX_STATE: `${tmp}/state` },
    });
  beforeEach(() => {
    stub("id", "echo 0");
    stub("corepack", `echo "$*" >> ${tmp}/installs`);
    put(CONTAINER, "{}\n");
  });

  it("is short enough to read", () => {
    const lines = short("a".repeat(40)).split("\n");
    assert.ok(lines.length < 75);
    assert.ok(Math.max(...lines.map((l) => l.length)) < 180);
  });

  it("gets the commit it names, once, and hands the words on; a changed dev-container file is read again", () => {
    const commit = engine();
    put(SCRIPT, short(commit));
    const first = runScript("--in", "shop", "make test");
    assert.deepEqual([first.status, first.stderr], [0, ""]);
    assert.ok(
      first.stdout.includes("args: --in shop make test\n"),
      first.stdout,
    );
    assert.ok(
      first.stdout.includes(`root: ${fs.realpathSync(dir)}\n`),
      first.stdout,
    );
    assert.ok(
      first.stdout.includes(
        `setup repo ${fs.realpathSync(dir)} --name shop --print`,
      ),
      first.stdout,
    );
    assert.equal(
      sh("git", ["rev-parse", "HEAD"], `${tmp}/state/hq-${commit}`),
      commit,
    );
    assert.equal(runScript().status, 0);
    const count = (f: string) => fs.readFileSync(`${tmp}/${f}`, "utf8");
    assert.match(count("installs"), /^pnpm install .*--ignore-scripts.*\n$/);
    assert.equal(count("prints"), "x");
    put(CONTAINER, '{ "name": "x" }\n');
    runScript();
    assert.equal(count("prints"), "xx");
  });

  it("stops, and leaves nothing half done, when the commit is not there", () => {
    engine();
    put(SCRIPT, short("b".repeat(40)));
    const r = runScript();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not be fetched/);
    assert.deepEqual(fs.readdirSync(`${tmp}/state`), []);
  });
});

describe("--print", () => {
  it("is the script alone, needs no git, and refuses other flags", async () => {
    put(CONTAINER, "{}\n");
    fs.rmSync(path.join(dir, ".git"), { recursive: true });
    const r = await setup("--print", "--name", "shop");
    assert.equal(r.code, 0);
    const bash = spawnSync("bash", ["-n"], { input: r.text, encoding: "utf8" });
    assert.deepEqual([bash.status, bash.stderr], [0, ""]);
    assert.equal((await setup("--print", "--write")).code, 2);
  });
});

describe("--pull-request", () => {
  const PR = "https://github.com/acme/shop/pull/1";
  const remote = (...args: string[]) =>
    sh("git", ["-C", `${tmp}/remote/acme/shop.git`, ...args]);
  const open = (...more: string[]) =>
    setup("--pull-request", "--script", "whole", ...more);

  it("bare, says what it would open and where, and pushes nothing", async () => {
    stub("gh", `touch ${tmp}/asked`);
    const r = await open();
    assert.equal(r.code, 0);
    assert.match(r.text, /in acme\/shop, from a branch hq-setup/);
    assert.equal(remote("branch", "--list"), "* main");
    assert.equal(fs.existsSync(`${tmp}/asked`), false);
  });

  it("opens one in origin, from the default branch, and leaves the checkout as it is", async () => {
    stub("gh", `printf '%s\\n' "$@" > ${tmp}/asked; echo ${PR}`);
    git("checkout", "-q", "-b", "mine");
    put("package.json", '{ "dependencies": {} }\n');
    const before = git("status", "--porcelain", "--branch");
    const r = await open("--write");
    assert.equal(r.code, 0);
    assert.ok(r.text.includes(PR), r.text);
    assert.equal(git("status", "--porcelain", "--branch"), before);
    assert.equal(git("worktree", "list").split("\n").length, 1);
    assert.deepEqual(
      remote("diff", "--name-only", "main", "hq-setup").split("\n"),
      [SETTINGS, CONTAINER, SCRIPT, CHECK, ".gitignore"].sort(),
    );
    // Made from the default branch, which depends on pg, not from the edit in the checkout.
    assert.ok(remote("show", `hq-setup:${CONTAINER}`).includes("postgres"));
    const asked = fs.readFileSync(`${tmp}/asked`, "utf8");
    assert.match(asked, /^api\nrepos\/acme\/shop\/pulls\n/);
    assert.match(asked, /base=main/);
    assert.match(asked, /The way out/);

    const again = await open("--write");
    assert.equal(again.code, 1);
    assert.match(again.text, /already has a branch hq-setup/);
  });

  it("without gh, pushes the branch and gives the page that opens it", async () => {
    stub("gh", "echo 'not signed in' >&2; exit 4");
    const r = await open("--write");
    assert.equal(r.code, 0);
    assert.ok(
      r.text.includes(
        "https://github.com/acme/shop/compare/main...hq-setup?expand=1",
      ),
      r.text,
    );
    assert.ok(r.text.includes("not signed in"), r.text);
  });

  it("--remove goes the same way", async () => {
    stub("gh", `echo ${PR}`);
    await setup("--write", "--script", "whole");
    git("add", ".");
    git("commit", "-q", "-m", "hq");
    git("push", "-q", "origin", "main");
    const r = await setup("--remove", "--pull-request", "--write");
    assert.equal(r.code, 0);
    assert.ok(r.text.includes(PR), r.text);
    assert.equal(has(SCRIPT), true);
    assert.deepEqual(
      remote("ls-tree", "-r", "--name-only", "hq-remove").split("\n"),
      ["package-lock.json", "package.json"],
    );
  });

  it("refuses a repository that is not on GitHub", async () => {
    git("remote", "set-url", "origin", "https://git.example.com/acme/shop.git");
    const r = await open("--write");
    assert.equal(r.code, 1);
    assert.ok(r.text.includes("not a repository on GitHub"), r.text);
  });
});
