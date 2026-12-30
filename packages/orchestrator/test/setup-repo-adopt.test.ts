import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { parse } from "yaml";
import { run, type Io } from "../src/cli.js";
import { renderCheck } from "../src/setup/repo-check.js";
import { renderShortScript } from "../src/setup/repo-script.js";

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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-repo-adopt-"));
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
  // The verb's own git reads `origin` with this process's environment.
  const before = { ...process.env };
  Object.assign(process.env, env);
  try {
    const code = await run(["setup", "repo", dir, ...args], io);
    return { code, text: out.join("\n") };
  } finally {
    for (const k of Object.keys(env))
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
  }
}

describe("--remove", () => {
  it("after a setup, leaves the repository as it was", async () => {
    const before = tree();
    expect((await setup("--write", "--script", "whole")).code).toBe(0);
    expect([CONTAINER, SCRIPT, SETTINGS, CHECK].map(has)).toEqual(
      Array(4).fill(true),
    );
    const shown = await setup("--remove");
    expect(shown.text).toMatch(/nothing was removed yet/);
    expect(has(SCRIPT)).toBe(true);
    expect((await setup("--remove", "--write")).code).toBe(0);
    expect(tree()).toEqual(before);
    for (const d of [".devcontainer", ".claude", ".github"])
      expect([d, has(d)]).toEqual([d, false]);
    expect((await setup("--remove", "--write")).text).toMatch(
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
    expect(r.text).toMatch(/keep +\S+devcontainer\.json +it was edited/);
    expect(get(CONTAINER)).toContain("// ours now");
    expect(get(SETTINGS)).toBe(mine);
    expect(get(".gitignore")).toBe("dist\n");
    expect([SCRIPT, CHECK].map(has)).toEqual([false, false]);
  });

  it("never touches a dev-container file or a script it did not write", async () => {
    put(CONTAINER, "{}\n");
    await setup("--write", "--script", "whole");
    await setup("--remove", "--write");
    expect(get(CONTAINER)).toBe("{}\n");
    put(SCRIPT, "#!/bin/sh\necho mine\n");
    const r = await setup("--remove", "--write");
    expect(r.text).toMatch(/it is not the script HQ wrote/);
    expect(has(SCRIPT)).toBe(true);
  });

  it("keeps git ignoring an env file that is still there", async () => {
    await setup("--write", "--script", "whole");
    const line = get(".gitignore").trim();
    put(line, "DATABASE_URL='x'\n");
    const r = await setup("--remove", "--write");
    expect(get(".gitignore")).toBe(`${line}\n`);
    expect(r.text).toMatch(/delete the file, then its line/);
  });
});

describe("the check", () => {
  it("is a workflow that can only read, runs the script, and is left out with --no-check", async () => {
    await setup("--write", "--script", "whole", "--no-check");
    expect(has(CHECK)).toBe(false);
    await setup("--write");
    const flow = parse(get(CHECK));
    expect(flow.permissions).toEqual({ contents: "read" });
    expect(flow.on.pull_request.paths).toEqual([
      ".devcontainer/**",
      CHECK,
      "package-lock.json",
    ]);
    const steps = flow.jobs.setup.steps as { uses?: string; run?: string }[];
    for (const s of steps.filter((x) => x.uses))
      expect(s.uses).toMatch(/@[0-9a-f]{40}$/);
    expect(steps.some((s) => s.run === `bash ${SCRIPT}`)).toBe(true);
  });

  it("with secrets: reads them by name, and does not run for a fork, which gets none", () => {
    const flow = parse(
      renderCheck({
        name: "shop",
        devcontainer: CONTAINER,
        secrets: ["STRIPE_KEY"],
      }),
    );
    expect(flow.jobs.setup.if).toMatch(/fork != true/);
    const set = flow.jobs.setup.steps.filter((s: { env?: unknown }) => s.env);
    expect(set).toHaveLength(2);
    expect(set[0].env).toEqual({ STRIPE_KEY: "${{ secrets.STRIPE_KEY }}" });
  });

  it("another workflow of that name is left alone", async () => {
    put(CHECK, "name: mine\n");
    const r = await setup("--write", "--script", "whole");
    expect(get(CHECK)).toBe("name: mine\n");
    expect(r.text).toMatch(/is not HQ's/);
    await setup("--remove", "--write");
    expect(get(CHECK)).toBe("name: mine\n");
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
    expect(script).toContain('sha256sum < "$repo/.devcontainer.json"');
    expect(script).toContain("--devcontainer .devcontainer.json --print");
    expect(short("0".repeat(40))).not.toContain("--devcontainer");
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
    expect(lines.length).toBeLessThan(75);
    expect(Math.max(...lines.map((l) => l.length))).toBeLessThan(180);
  });

  it("gets the commit it names, once, and hands the words on; a changed dev-container file is read again", () => {
    const commit = engine();
    put(SCRIPT, short(commit));
    const first = runScript("--in", "shop", "make test");
    expect([first.status, first.stderr]).toEqual([0, ""]);
    expect(first.stdout).toContain("args: --in shop make test\n");
    expect(first.stdout).toContain(`root: ${fs.realpathSync(dir)}\n`);
    expect(first.stdout).toContain(
      `setup repo ${fs.realpathSync(dir)} --name shop --print`,
    );
    expect(sh("git", ["rev-parse", "HEAD"], `${tmp}/state/hq-${commit}`)).toBe(
      commit,
    );
    expect(runScript().status).toBe(0);
    const count = (f: string) => fs.readFileSync(`${tmp}/${f}`, "utf8");
    expect(count("installs")).toMatch(/^pnpm install .*--ignore-scripts.*\n$/);
    expect(count("prints")).toBe("x");
    put(CONTAINER, '{ "name": "x" }\n');
    runScript();
    expect(count("prints")).toBe("xx");
  });

  it("stops, and leaves nothing half done, when the commit is not there", () => {
    engine();
    put(SCRIPT, short("b".repeat(40)));
    const r = runScript();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/could not be fetched/);
    expect(fs.readdirSync(`${tmp}/state`)).toEqual([]);
  });
});

describe("--print", () => {
  it("is the script alone, needs no git, and refuses other flags", async () => {
    put(CONTAINER, "{}\n");
    fs.rmSync(path.join(dir, ".git"), { recursive: true });
    const r = await setup("--print", "--name", "shop");
    expect(r.code).toBe(0);
    const bash = spawnSync("bash", ["-n"], { input: r.text, encoding: "utf8" });
    expect([bash.status, bash.stderr]).toEqual([0, ""]);
    expect((await setup("--print", "--write")).code).toBe(2);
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
    expect([r.code, r.text]).toEqual([
      0,
      expect.stringMatching(/in acme\/shop, from a branch hq-setup/),
    ]);
    expect(remote("branch", "--list")).toBe("* main");
    expect(fs.existsSync(`${tmp}/asked`)).toBe(false);
  });

  it("opens one in origin, from the default branch, and leaves the checkout as it is", async () => {
    stub("gh", `printf '%s\\n' "$@" > ${tmp}/asked; echo ${PR}`);
    git("checkout", "-q", "-b", "mine");
    put("package.json", '{ "dependencies": {} }\n');
    const before = git("status", "--porcelain", "--branch");
    const r = await open("--write");
    expect([r.code, r.text]).toEqual([0, expect.stringContaining(PR)]);
    expect(git("status", "--porcelain", "--branch")).toBe(before);
    expect(git("worktree", "list").split("\n")).toHaveLength(1);
    expect(
      remote("diff", "--name-only", "main", "hq-setup").split("\n"),
    ).toEqual([SETTINGS, CONTAINER, SCRIPT, CHECK, ".gitignore"].sort());
    // Made from the default branch, which depends on pg, not from the edit in the checkout.
    expect(remote("show", `hq-setup:${CONTAINER}`)).toContain("postgres");
    const asked = fs.readFileSync(`${tmp}/asked`, "utf8");
    expect(asked).toMatch(/^api\nrepos\/acme\/shop\/pulls\n/);
    expect(asked).toMatch(/base=main/);
    expect(asked).toMatch(/The way out/);

    const again = await open("--write");
    expect(again.code).toBe(1);
    expect(again.text).toMatch(/already has a branch hq-setup/);
  });

  it("without gh, pushes the branch and gives the page that opens it", async () => {
    stub("gh", "echo 'not signed in' >&2; exit 4");
    const r = await open("--write");
    expect(r.code).toBe(0);
    expect(r.text).toContain(
      "https://github.com/acme/shop/compare/main...hq-setup?expand=1",
    );
    expect(r.text).toContain("not signed in");
  });

  it("--remove goes the same way", async () => {
    stub("gh", `echo ${PR}`);
    await setup("--write", "--script", "whole");
    git("add", ".");
    git("commit", "-q", "-m", "hq");
    git("push", "-q", "origin", "main");
    const r = await setup("--remove", "--pull-request", "--write");
    expect([r.code, r.text]).toEqual([0, expect.stringContaining(PR)]);
    expect(has(SCRIPT)).toBe(true);
    expect(
      remote("ls-tree", "-r", "--name-only", "hq-remove").split("\n"),
    ).toEqual(["package-lock.json", "package.json"]);
  });

  it("refuses a repository that is not on GitHub", async () => {
    git("remote", "set-url", "origin", "https://git.example.com/acme/shop.git");
    const r = await open("--write");
    expect([r.code, r.text]).toEqual([
      1,
      expect.stringContaining("not a repository on GitHub"),
    ]);
  });
});
