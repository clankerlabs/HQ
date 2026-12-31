import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { run, type Io } from "../src/cli.ts";
import { parseJsonc } from "../src/devcontainer/jsonc.ts";
import { findNeeds, sessionHook } from "../src/setup/repo.ts";
import { tempDir, assertParts } from "@clankerlabs/common/testing";

/** `setup repo`: one repository, no HQ. It plans files, writes them on --write, and a second run changes nothing. */

let tmp: string;
let dir: string;
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const git = (...args: string[]) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout;
};
const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const get = (rel: string) => fs.readFileSync(path.join(dir, rel), "utf8");
const has = (rel: string) => fs.existsSync(path.join(dir, rel));

const CONTAINER = ".devcontainer/devcontainer.json";
const SCRIPT = ".devcontainer/sandbox-setup.sh";
const SETTINGS = ".claude/settings.json";
/** For a test that reads the whole script: a checkout that holds its release's tag writes the short one by default. */
const WHOLE = ["--script", "whole"];

beforeEach(() => {
  tmp = tempDir("setup-repo-");
  dir = path.join(tmp, "shop");
  fs.mkdirSync(dir);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/acme/shop.git");
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function setupAt(folder: string, ...args: string[]) {
  const out: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: (s) => out.push(s), env };
  const code = await run(["setup", "repo", folder, ...args], io);
  return { code, text: out.join("\n") };
}
const setup = (...args: string[]) => setupAt(dir, ...args);

const NODE_APP = JSON.stringify({
  dependencies: { next: "15", pg: "8", ioredis: "5" },
});

describe("what it finds", () => {
  it("reads databases and the port from the repository's own files, each with its reason", () => {
    put("package.json", NODE_APP);
    assert.deepEqual(findNeeds(dir), {
      postgres: true,
      redis: true,
      port: 3000,
      why: [
        "PostgreSQL, as DATABASE_URL: package.json depends on pg",
        "Redis, as REDIS_URL: package.json depends on ioredis",
        "a web server on port 3000: package.json depends on next",
      ],
    });
  });

  for (const [file, text] of [
    ["pyproject.toml", 'dependencies = [\n  "asyncpg>=0.29",\n]\n'],
    ["requirements.txt", "flask\npsycopg2-binary==2.9\n"],
    ["compose.yml", "services:\n  db:\n    image: postgres:16\n"],
    ["prisma/schema.prisma", 'datasource db {\n  provider = "postgresql"\n}\n'],
  ] as [string, string][])
    it(`${file} says it needs PostgreSQL`, () => {
      put(file, text);
      assertParts(findNeeds(dir), {
        postgres: true,
        redis: false,
      });
    });

  it("finds nothing in a repository that says nothing", () => {
    put("package.json", "{ not json");
    assertParts(findNeeds(dir), {
      postgres: false,
      redis: false,
    });
  });
});

describe("the files", () => {
  it("bare, it says what it would write and writes nothing", async () => {
    put("package.json", NODE_APP);
    const r = await setup();
    assert.equal(r.code, 0);
    for (const f of [CONTAINER, SCRIPT, SETTINGS, ".gitignore"])
      assert.deepEqual([f, r.text.includes(f), has(f)], [f, true, false]);
    assert.match(
      r.text,
      /next: nothing was written yet; run it again with --write$/,
    );
  });

  it("--write writes them, and the next run finds nothing to do", async () => {
    put("package.json", NODE_APP);
    put("package-lock.json", "{}");
    put(".gitignore", "node_modules");
    assert.equal((await setup("--write")).code, 0);
    const container = parseJsonc(get(CONTAINER)) as {
      forwardPorts: number[];
      customizations: { orchestrator: { services: unknown } };
    };
    assert.deepEqual(container.forwardPorts, [3000]);
    assert.deepEqual(container.customizations.orchestrator.services, {
      postgres: { exports: { DATABASE_URL: "app" } },
      redis: { exports: { url: "REDIS_URL" } },
    });
    // One line more: the file the script writes the environment to.
    assert.match(get(".gitignore"), /^node_modules\n\S+\n$/);
    assert.notEqual(fs.statSync(path.join(dir, SCRIPT)).mode & 0o111, 0);
    git("add", ".");
    const again = await setup("--write");
    assert.match(again.text, /next: nothing to write/);
    assert.equal(git("diff", "--name-only"), "");
  });

  it("the script is for the folder above it, with no HQ in it, and it is a script bash parses", async () => {
    put("package.json", NODE_APP);
    await setup("--write", ...WHOLE);
    const script = get(SCRIPT);
    assert.ok(script.includes('HQ_ROOT="$(dirname "$0")/.."'), script);
    for (const not of [
      "clone_repo",
      "hq_cmd",
      "factory.yml",
      "hq status",
      "skills sync",
      "ssh-keygen",
    ])
      assert.deepEqual([not, script.includes(not)], [not, false]);
    const bash = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    assert.deepEqual([bash.status, bash.stderr], [0, ""]);
    // An env file a person wrote is used, not written over.
    assert.ok(script.includes("is not this script's: used as it is"), script);
  });

  it("a dev-container file that is there is used as it is, and a Feature of another registry is named", async () => {
    const own = `{
  // ours
  "image": "mcr.microsoft.com/devcontainers/base",
  "features": { "ghcr.io/other/features/thing:1": {} },
  "customizations": { "orchestrator": { "env": { "secrets": ["STRIPE_KEY"] } } }
}
`;
    put(CONTAINER, own);
    const r = await setup("--write", ...WHOLE);
    assert.equal(r.code, 0);
    assert.equal(typeof r.text, "string");
    assert.equal(get(CONTAINER), own);
    assert.match(r.text, /ghcr\.io\/other\/features\/thing:1 is not installed/);
    assert.match(r.text, /never in a conversation: STRIPE_KEY/);
    assert.ok(
      get(SCRIPT).includes("ghcr.io/other/features/thing:1 is not installed"),
    );
  });

  it("takes a file written for an editor: a build, mounts, a compose port, the machine's own variables", async () => {
    put(
      CONTAINER,
      JSON.stringify({
        build: { dockerfile: "Dockerfile" },
        runArgs: ["--init"],
        remoteUser: "node",
        mounts: ["source=x,target=/y,type=volume"],
        forwardPorts: [8080, "db:5432"],
        containerEnv: { TZ: "UTC", HOST_HOME: "${localEnv:HOME}" },
        postCreateCommand: "echo ready",
      }),
    );
    const r = await setup("--write", ...WHOLE);
    assert.equal(r.code, 0);
    assert.ok(r.text.includes("`build` is not run in a sandbox"), r.text);
    assert.match(r.text, /containerEnv\.HOST_HOME` is not set/);
    const script = get(SCRIPT);
    assert.ok(script.includes("echo ready"), script);
    assert.ok(script.includes("TZ"), script);
    assert.ok(!script.includes("localEnv:HOME"), script);
  });

  it("the hook is added to a settings file and nothing else in it moves; one it cannot write back is left", async () => {
    const mine = {
      permissions: { allow: ["Bash(ls:*)"] },
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "true" }] }],
      },
    };
    put(SETTINGS, `${JSON.stringify(mine, null, 2)}\n`);
    await setup("--write");
    const after = JSON.parse(get(SETTINGS));
    assert.deepEqual(after.permissions, mine.permissions);
    assert.equal(after.hooks.SessionStart.length, 2);
    assert.deepEqual(after.hooks.SessionStart[0], mine.hooks.SessionStart[0]);

    const odd = '{ "permissions": {} }';
    put(SETTINGS, odd);
    const r = await setup("--write");
    assert.equal(get(SETTINGS), odd);
    assert.match(r.text, /add a SessionStart hook that runs/);
  });

  it("the hook does nothing on a person's own computer, and says so in a cloud session when the script fails", () => {
    put(SCRIPT, "echo broken; exit 1\n");
    const hook = (remote: string) =>
      spawnSync("bash", ["-c", sessionHook("shop")], {
        encoding: "utf8",
        env: { ...env, CLAUDE_CODE_REMOTE: remote, CLAUDE_PROJECT_DIR: dir },
      });
    assert.equal(hook("").stdout, "");
    const cloud = hook("true");
    assert.equal(cloud.status, 0);
    assert.match(cloud.stdout, /The sandbox setup failed[\s\S]*broken/);
    put(SCRIPT, "exit 0\n");
    assert.match(hook("true").stdout, /This sandbox is set up/);
  });

  it("refuses what is no repository, a folder inside one, and a dev-container file that does not read", async () => {
    put("sub/x", "");
    const inside = await setupAt(path.join(dir, "sub"));
    assert.equal(inside.code, 1);
    assert.ok(
      inside.text.includes("is a folder inside the repository"),
      inside.text,
    );
    const none = await setupAt(tmp);
    assert.equal(none.code, 1);
    assert.ok(none.text.includes("is not a git repository"), none.text);
    put(CONTAINER, '{ "customizations": { "orchestrator": { "nope": 1 } } }');
    assert.equal((await setup("--write")).code, 1);
    assert.equal(has(SCRIPT), false);
  });
});

describe("a dev-container file that is there", () => {
  const IMAGE = '{ "image": "mcr.microsoft.com/devcontainers/base" }\n';
  const LOOSE = ".devcontainer.json";

  it("is used where it is: no second one, and the script and the check read that file", async () => {
    put(LOOSE, IMAGE);
    const r = await setup("--write", ...WHOLE);
    assert.equal(r.code, 0);
    assert.ok(
      r.text.includes(`found:\n  ${LOOSE}, which says what it needs`),
      r.text,
    );
    assert.equal(has(CONTAINER), false);
    assert.equal(get(LOOSE), IMAGE);
    assert.ok(get(SCRIPT).includes(`for this repository, from ${LOOSE}:`));
    assert.ok(
      get(".github/workflows/sandbox-setup.yml").includes(`- "${LOOSE}"`),
    );
    assert.match((await setup("--write", ...WHOLE)).text, /nothing to write/);
  });

  it("one of several is named by the person, among the ones that are there", async () => {
    const [go, node] = ["go", "node"].map(
      (n) => `.devcontainer/${n}/devcontainer.json`,
    ) as [string, string];
    put(go, IMAGE);
    put(node, IMAGE);
    const refused = await setup();
    assert.equal(refused.code, 1);
    assert.match(refused.text, /several dev-container files: .*go.*node/);
    assert.match(refused.text, /--devcontainer <path>/);
    assert.equal((await setup("--devcontainer", "package.json")).code, 1);
    assert.equal((await setup("--devcontainer", node, "--write")).code, 0);
    assert.ok(get(SCRIPT).includes(node));
    assert.ok(
      (await setup("--devcontainer", node, "--print")).text.includes(
        `from ${node}`,
      ),
    );
  });
});
