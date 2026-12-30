import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "@jest/globals";
import { run, type Io } from "../src/cli.js";
import { parseJsonc } from "../src/devcontainer/jsonc.js";
import { findNeeds, sessionHook } from "../src/setup/repo.js";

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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "setup-repo-"));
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
    expect(findNeeds(dir)).toEqual({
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

  it.each([
    ["pyproject.toml", 'dependencies = [\n  "asyncpg>=0.29",\n]\n'],
    ["requirements.txt", "flask\npsycopg2-binary==2.9\n"],
    ["compose.yml", "services:\n  db:\n    image: postgres:16\n"],
    ["prisma/schema.prisma", 'datasource db {\n  provider = "postgresql"\n}\n'],
  ])("%s says it needs PostgreSQL", (file, text) => {
    put(file, text);
    expect(findNeeds(dir)).toMatchObject({ postgres: true, redis: false });
  });

  it("finds nothing in a repository that says nothing", () => {
    put("package.json", "{ not json");
    expect(findNeeds(dir)).toMatchObject({ postgres: false, redis: false });
  });
});

describe("the files", () => {
  it("bare, it says what it would write and writes nothing", async () => {
    put("package.json", NODE_APP);
    const r = await setup();
    expect(r.code).toBe(0);
    for (const f of [CONTAINER, SCRIPT, SETTINGS, ".gitignore"])
      expect([f, r.text.includes(f), has(f)]).toEqual([f, true, false]);
    expect(r.text).toMatch(
      /next: nothing was written yet; run it again with --write$/,
    );
  });

  it("--write writes them, and the next run finds nothing to do", async () => {
    put("package.json", NODE_APP);
    put("package-lock.json", "{}");
    put(".gitignore", "node_modules");
    expect((await setup("--write")).code).toBe(0);
    const container = parseJsonc(get(CONTAINER)) as {
      forwardPorts: number[];
      customizations: { orchestrator: { services: unknown } };
    };
    expect(container.forwardPorts).toEqual([3000]);
    expect(container.customizations.orchestrator.services).toEqual({
      postgres: { exports: { DATABASE_URL: "app" } },
      redis: { exports: { url: "REDIS_URL" } },
    });
    // One line more: the file the script writes the environment to.
    expect(get(".gitignore")).toMatch(/^node_modules\n\S+\n$/);
    expect(fs.statSync(path.join(dir, SCRIPT)).mode & 0o111).not.toBe(0);
    git("add", ".");
    const again = await setup("--write");
    expect(again.text).toMatch(/next: nothing to write/);
    expect(git("diff", "--name-only")).toBe("");
  });

  it("the script is for the folder above it, with no HQ in it, and it is a script bash parses", async () => {
    put("package.json", NODE_APP);
    await setup("--write", ...WHOLE);
    const script = get(SCRIPT);
    expect(script).toContain('HQ_ROOT="$(dirname "$0")/.."');
    for (const not of [
      "clone_repo",
      "hq_cmd",
      "factory.yml",
      "hq status",
      "skills sync",
      "ssh-keygen",
    ])
      expect([not, script.includes(not)]).toEqual([not, false]);
    const bash = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
    expect([bash.status, bash.stderr]).toEqual([0, ""]);
    // An env file a person wrote is used, not written over.
    expect(script).toContain("is not this script's: used as it is");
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
    expect([r.code, r.text]).toEqual([0, expect.any(String)]);
    expect(get(CONTAINER)).toBe(own);
    expect(r.text).toMatch(
      /ghcr\.io\/other\/features\/thing:1 is not installed/,
    );
    expect(r.text).toMatch(/never in a conversation: STRIPE_KEY/);
    expect(get(SCRIPT)).toContain(
      "ghcr.io/other/features/thing:1 is not installed",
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
    expect([r.code, r.text]).toEqual([
      0,
      expect.stringContaining("`build` is not run in a sandbox"),
    ]);
    expect(r.text).toMatch(/containerEnv\.HOST_HOME` is not set/);
    const script = get(SCRIPT);
    expect(script).toContain("echo ready");
    expect(script).toContain("TZ");
    expect(script).not.toContain("localEnv:HOME");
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
    expect(after.permissions).toEqual(mine.permissions);
    expect(after.hooks.SessionStart).toHaveLength(2);
    expect(after.hooks.SessionStart[0]).toEqual(mine.hooks.SessionStart[0]);

    const odd = '{ "permissions": {} }';
    put(SETTINGS, odd);
    const r = await setup("--write");
    expect(get(SETTINGS)).toBe(odd);
    expect(r.text).toMatch(/add a SessionStart hook that runs/);
  });

  it("the hook does nothing on a person's own computer, and says so in a cloud session when the script fails", () => {
    put(SCRIPT, "echo broken; exit 1\n");
    const hook = (remote: string) =>
      spawnSync("bash", ["-c", sessionHook("shop")], {
        encoding: "utf8",
        env: { ...env, CLAUDE_CODE_REMOTE: remote, CLAUDE_PROJECT_DIR: dir },
      });
    expect(hook("").stdout).toBe("");
    const cloud = hook("true");
    expect(cloud.status).toBe(0);
    expect(cloud.stdout).toMatch(/The sandbox setup failed[\s\S]*broken/);
    put(SCRIPT, "exit 0\n");
    expect(hook("true").stdout).toMatch(/This sandbox is set up/);
  });

  it("refuses what is no repository, a folder inside one, and a dev-container file that does not read", async () => {
    put("sub/x", "");
    const inside = await setupAt(path.join(dir, "sub"));
    expect([inside.code, inside.text]).toEqual([
      1,
      expect.stringContaining("is a folder inside the repository"),
    ]);
    const none = await setupAt(tmp);
    expect([none.code, none.text]).toEqual([
      1,
      expect.stringContaining("is not a git repository"),
    ]);
    put(CONTAINER, '{ "customizations": { "orchestrator": { "nope": 1 } } }');
    expect((await setup("--write")).code).toBe(1);
    expect(has(SCRIPT)).toBe(false);
  });
});

describe("a dev-container file that is there", () => {
  const IMAGE = '{ "image": "mcr.microsoft.com/devcontainers/base" }\n';
  const LOOSE = ".devcontainer.json";

  it("is used where it is: no second one, and the script and the check read that file", async () => {
    put(LOOSE, IMAGE);
    const r = await setup("--write", ...WHOLE);
    expect(r.code).toBe(0);
    expect(r.text).toContain(`found:\n  ${LOOSE}, which says what it needs`);
    expect(has(CONTAINER)).toBe(false);
    expect(get(LOOSE)).toBe(IMAGE);
    expect(get(SCRIPT)).toContain(`for this repository, from ${LOOSE}:`);
    expect(get(".github/workflows/sandbox-setup.yml")).toContain(
      `- "${LOOSE}"`,
    );
    expect((await setup("--write", ...WHOLE)).text).toMatch(/nothing to write/);
  });

  it("one of several is named by the person, among the ones that are there", async () => {
    const [go, node] = ["go", "node"].map(
      (n) => `.devcontainer/${n}/devcontainer.json`,
    ) as [string, string];
    put(go, IMAGE);
    put(node, IMAGE);
    const refused = await setup();
    expect(refused.code).toBe(1);
    expect(refused.text).toMatch(/several dev-container files: .*go.*node/);
    expect(refused.text).toMatch(/--devcontainer <path>/);
    expect((await setup("--devcontainer", "package.json")).code).toBe(1);
    expect((await setup("--devcontainer", node, "--write")).code).toBe(0);
    expect(get(SCRIPT)).toContain(node);
    expect((await setup("--devcontainer", node, "--print")).text).toContain(
      `from ${node}`,
    );
  });
});
