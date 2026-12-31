import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { git, tempDir, filesUnder } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { checkoutDir, hqAt } from "../src/fleet/hq.ts";
import {
  defaultLayout,
  resolveLayout,
  WORKSPACE_ROOT_ENV,
} from "../src/fleet/layout.ts";
import type { FleetList } from "../src/fleet/list.ts";
import { podWorkspacePath } from "../src/plan/plan.ts";
import { FleetSchema } from "../src/schema/fleet.ts";
import { FleetListSchema } from "../src/schema/fleet-list.ts";
import { checkHq } from "../src/standard/hq.ts";
import { recordedIo } from "./helpers/io.ts";

/**
 * The layout of the checkouts (`fleet/layout.ts`): side by side (the
 * default), nested inside the HQ, a parent that is the home, a folder of
 * another name; who wins between the flag, the environment, the person's
 * local file and the fleet file; the local file's one key; the pod, which
 * never reads any of it; and the output of a default HQ, byte for byte.
 */

const haveGit = spawnSync("git", ["--version"]).status === 0;
const maybe = haveGit ? describe : describe.skip;
const NODE = process.execPath;

let tmp: string;
let env: NodeJS.ProcessEnv;

/** A checkout with one commit, a `main` branch, an `origin` when given and these files. */
function checkout(dir: string, origin?: string, files: string[] = []): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  if (origin) git(dir, "remote", "add", "origin", origin);
  fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
  for (const f of files) fs.writeFileSync(path.join(dir, f), "rules\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
}

const entry = (slug: string, extra = "") => `  - url: https://github.com/${slug}
    ref: main
    access:
      github:
        org: acme
${extra}`;

/** The fleet file: the HQ, api, web and a disabled `old`, with `workspace` as given (a YAML block, or nothing). */
function fleetText(workspace = ""): string {
  return `version: 1
host: ./hosts/h.yml
${workspace}repos:
${entry("acme/HQ")}${entry("acme/api")}${entry("acme/web")}${entry("acme/old", "    enabled: false\n")}`;
}

/** The HQ of the repository at `repo`: its `.hq/` folder, the fleet file in it and the person's local file beside it. */
const hqDirOf = (repo: string) => path.join(repo, ".hq");
const fleetOf = (repo: string) => path.join(hqDirOf(repo), "factory.yml");
const localOf = (repo: string) => path.join(hqDirOf(repo), "hq.local.yml");

function writeFleet(repo: string, text: string): void {
  fs.mkdirSync(hqDirOf(repo), { recursive: true });
  fs.writeFileSync(fleetOf(repo), text);
}

async function cli(...argv: string[]) {
  const t = recordedIo(env);
  const code = await run(argv, t.io);
  return { code, out: t.out.join("\n"), err: t.err.join("\n") };
}

/** `fleet list --json` of the HQ in the repository at `hq`. */
async function list(hq: string, ...more: string[]): Promise<FleetList> {
  const r = await cli(
    "fleet",
    "list",
    "--json",
    "--fleet",
    fleetOf(hq),
    ...more,
  );
  if (r.code !== 0) throw new Error(`fleet list exited ${r.code}: ${r.err}`);
  return JSON.parse(r.out) as FleetList;
}

const pathOf = (l: FleetList, name: string) =>
  l.repos.find((r) => r.name === name)!.path;

let hq: string;

beforeEach(() => {
  tmp = fs.realpathSync(tempDir("fleet-ws-"));
  const remotes = path.join(tmp, "remotes");
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${remotes}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
  };
  hq = path.join(tmp, "hq");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const GOLDEN_DEFAULT = `{
  "version": 1,
  "hq": {
    "repository": "acme/hq",
    "entry": "acme/HQ",
    "root": "<tmp>/hq/.hq"
  },
  "layout": {
    "root": "<tmp>",
    "rootValue": "../..",
    "source": "default",
    "readable": [
      "../../"
    ]
  },
  "agents": null,
  "team": {
    "orgs": [
      "acme"
    ],
    "users": []
  },
  "repos": [
    {
      "name": "hq",
      "slug": "acme/HQ",
      "url": "https://github.com/acme/HQ",
      "ref": "main",
      "kind": "container",
      "path": "..",
      "dir": "<tmp>/hq",
      "hq": true,
      "present": true,
      "rules": [
        "AGENTS.md"
      ],
      "agent": null,
      "env": null
    },
    {
      "name": "api",
      "slug": "acme/api",
      "url": "https://github.com/acme/api",
      "ref": "main",
      "kind": "container",
      "path": "../../api",
      "dir": "<tmp>/api",
      "hq": false,
      "present": true,
      "rules": [
        "AGENTS.md",
        "CLAUDE.md"
      ],
      "agent": null,
      "env": null
    },
    {
      "name": "web",
      "slug": "acme/web",
      "url": "https://github.com/acme/web",
      "ref": "main",
      "kind": "container",
      "path": "../../web",
      "dir": "<tmp>/web",
      "hq": false,
      "present": false,
      "rules": [],
      "agent": null,
      "env": null
    },
    {
      "name": "old",
      "slug": "acme/old",
      "url": "https://github.com/acme/old",
      "ref": "main",
      "kind": "disabled",
      "path": "../../old",
      "dir": "<tmp>/old",
      "hq": false,
      "present": false,
      "rules": [],
      "agent": null,
      "env": null
    }
  ],
  "discover": 0
}`;

const GOLDEN_TABLE = `NAME  KIND            REF   PATH       CHECKED OUT  RULES                 AGENT
hq    container (hq)  main  ..         yes          AGENTS.md             -
api   container       main  ../../api  yes          AGENTS.md, CLAUDE.md  -
web   container       main  ../../web  no           -                     -
old   disabled        main  ../../old  no           -                     -
1 not checked out (web): \`hq fleet clone\` fetches them`;

maybe("a default HQ (no `workspace:` anywhere) is exactly what it was", () => {
  beforeEach(() => {
    checkout(hq, "git@github.com:acme/hq.git", ["AGENTS.md"]);
    checkout(path.join(tmp, "api"), undefined, ["AGENTS.md", "CLAUDE.md"]);
    writeFleet(hq, fleetText());
  });

  it("golden: `fleet list --json` of a default HQ (`.hq/` of a repository), byte for byte (version 1)", async () => {
    const r = await cli("fleet", "list", "--json", "--fleet", fleetOf(hq));
    assert.equal(r.code, 0);
    assert.equal(r.out.split(tmp).join("<tmp>"), GOLDEN_DEFAULT);
  });

  it("golden: the `fleet list` table is byte-identical too", async () => {
    const r = await cli("fleet", "list", "--fleet", fleetOf(hq));
    assert.equal(r.out, GOLDEN_TABLE);
  });

  it("the parsed fleet carries no `workspace` key, and the default layout is `../..` of the `.hq/` folder", () => {
    const f = FleetSchema.parse({
      version: 1,
      host: "./hosts/h.yml",
      repos: [
        { url: "acme/api", ref: "main", access: { github: { org: "acme" } } },
      ],
    });
    assert.equal("workspace" in f, false);
    const l = defaultLayout(hqDirOf(hq));
    assert.deepEqual(
      [l.root, l.rootValue, l.source],
      [tmp, "../..", "default"],
    );
  });
});

maybe("layouts", () => {
  it("side by side: `../../<name>`, next to the repository that holds `.hq/`", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "api"));
    writeFleet(hq, fleetText());
    const l = await list(hq);
    assert.deepEqual(
      [pathOf(l, "api"), pathOf(l, "web")],
      ["../../api", "../../web"],
    );
  });

  it("nested (`root: ../repos`, inside the repository): `../repos/<name>`, found, run in and listed", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(hq, "repos", "api"));
    writeFleet(hq, fleetText("workspace:\n  root: ../repos\n"));
    const l = await list(hq);
    assert.equal(pathOf(l, "api"), "../repos/api");
    assert.equal(l.repos.find((r) => r.name === "api")!.present, true);
    assert.equal(l.repos.find((r) => r.name === "web")!.present, false);
    const ex = await cli(
      "fleet",
      "exec",
      "--fleet",
      fleetOf(hq),
      "--repos",
      "api",
      "--",
      NODE,
      "-p",
      "process.cwd()",
    );
    assert.equal(ex.code, 0);
    assert.ok(ex.out.includes(path.join(hq, "repos", "api")), ex.out);
    const dry = await cli(
      "fleet",
      "run",
      "--fleet",
      fleetOf(hq),
      "--task",
      path.join(hq, "t.md"),
      "--dry-run",
      "--json",
    );
    // No `agents:` block: the verb says what to add, and still resolves nothing outside the layout.
    assert.notEqual(dry.code, 0);
  });

  it("nested: `fleet clone` makes the missing checkout inside the repository, where git ignores it", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "remotes", "acme", "web"));
    fs.writeFileSync(path.join(hq, ".gitignore"), "repos/\n");
    writeFleet(hq, fleetText("workspace:\n  root: ../repos\n"));
    const r = await cli(
      "fleet",
      "clone",
      "--fleet",
      fleetOf(hq),
      "--repos",
      "web",
    );
    assert.equal(r.code, 0);
    assert.equal(fs.existsSync(path.join(hq, "repos", "web", ".git")), true);
  });

  it("nested: `fleet clone` refuses a folder git does not ignore, and one that holds tracked files", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "remotes", "acme", "web"));
    writeFleet(hq, fleetText("workspace:\n  root: ../repos\n"));
    const open = await cli(
      "fleet",
      "clone",
      "--fleet",
      fleetOf(hq),
      "--repos",
      "web",
    );
    assert.equal(open.code, 1);
    assert.ok(open.out.includes("git does not ignore it"), open.out);
    assert.ok(
      open.out.includes("add `repos/` to the HQ's .gitignore"),
      open.out,
    );
    assert.equal(fs.existsSync(path.join(hq, "repos")), false);

    fs.writeFileSync(path.join(hq, ".gitignore"), "repos/*\n");
    fs.mkdirSync(path.join(hq, "repos", "web"), { recursive: true });
    fs.writeFileSync(path.join(hq, "repos", "web", "x.txt"), "x");
    git(hq, "add", "-f", "repos/web/x.txt");
    git(hq, "commit", "-q", "-m", "tracked");
    fs.rmSync(path.join(hq, "repos"), { recursive: true });
    const tracked = await cli(
      "fleet",
      "clone",
      "--fleet",
      fleetOf(hq),
      "--repos",
      "web",
    );
    assert.equal(tracked.code, 1);
    assert.ok(
      tracked.out.includes("holds files the HQ's git tracks"),
      tracked.out,
    );
  });

  it("standard check names a nested root git does not ignore, with the line to add", () => {
    checkout(hq, "git@github.com:acme/hq.git");
    writeFleet(hq, fleetText("workspace:\n  root: ../repos\n"));
    const find = () =>
      checkHq({ dir: hqDirOf(hq) }).filter((f) => f.rule === "root-gitignore");
    const found = find();
    assert.equal(found.length, 1);
    assert.equal(found[0]!.fix, "add `repos/` to .gitignore");
    fs.writeFileSync(path.join(hq, ".gitignore"), "/repos\n");
    assert.deepEqual(find(), []);
    // Side by side has nothing inside the repository to ignore.
    writeFleet(hq, fleetText());
    fs.writeFileSync(path.join(hq, ".gitignore"), "");
    assert.deepEqual(find(), []);
  });

  it("a root inside the `.hq/` folder itself: listed, refused and checked by the folder to ignore, never `.hq/`", async () => {
    checkout(hq, "git@github.com:acme/hq.git", ["AGENTS.md"]);
    checkout(path.join(tmp, "remotes", "acme", "web"));
    const fleet = fleetOf(hq);
    writeFleet(hq, fleetText("workspace:\n  root: repos\n"));
    const l = await list(hq);
    assert.equal(pathOf(l, "web"), "repos/web");
    assert.equal(l.repos.find((r) => r.name === "hq")!.hq, true);
    const open = await cli(
      "fleet",
      "clone",
      "--fleet",
      fleet,
      "--repos",
      "web",
    );
    assert.equal(open.code, 1);
    assert.ok(
      open.out.includes(
        ".hq/repos/web is inside the HQ and git does not ignore",
      ),
      open.out,
    );
    assert.ok(
      open.out.includes("add `.hq/repos/` to the HQ's .gitignore"),
      open.out,
    );
    assert.equal(fs.existsSync(path.join(hqDirOf(hq), "repos")), false);
    const found = checkHq({ dir: hqDirOf(hq) }).filter(
      (f) => f.rule === "root-gitignore",
    );
    assert.deepEqual(
      found.map((f) => f.fix),
      ["add `.hq/repos/` to .gitignore"],
    );
    fs.writeFileSync(path.join(hq, ".gitignore"), "/.hq/repos/\n");
    const ok = await cli("fleet", "clone", "--fleet", fleet, "--repos", "web");
    assert.equal(ok.code, 0);
    assert.equal(
      fs.existsSync(path.join(hqDirOf(hq), "repos", "web", ".git")),
      true,
    );
    assert.deepEqual(
      checkHq({ dir: hqDirOf(hq) }).filter((f) => f.rule === "root-gitignore"),
      [],
    );
  });

  it("the JSON contract: every layout's `fleet list --json` is a version-1 FleetList, with the readable folders", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(hq, "repos", "api"));
    const cases: [string, string[]][] = [
      ["", ["../../"]],
      ["workspace:\n  root: repos\n", []],
      ["workspace:\n  root: ../../..\n", ["../../../"]],
    ];
    for (const [workspace, readable] of cases) {
      writeFleet(hq, fleetText(workspace));
      const l = FleetListSchema.parse(await list(hq));
      assert.equal(l.version, 1);
      assert.deepEqual(l.layout.readable, readable);
      assert.equal(l.hq.root, hqDirOf(hq));
      for (const r of l.repos) assert.equal(path.isAbsolute(r.dir), true);
    }
  });

  it("`fleet workspace --write` makes a multi-root file of the HQ and the checkouts that are there; an existing file is kept", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "api"));
    writeFleet(hq, fleetText());
    const file = path.join(tmp, "team", "fleet.code-workspace");
    const w = await cli(
      "fleet",
      "workspace",
      "--fleet",
      fleetOf(hq),
      "--write",
      file,
    );
    assert.equal(w.code, 0);
    assert.equal(
      fs.readFileSync(file, "utf8"),
      `{
  "folders": [
    {
      "name": "hq",
      "path": "../hq"
    },
    {
      "name": "api",
      "path": "../api"
    }
  ]
}
`,
    );
    const again = await cli(
      "fleet",
      "workspace",
      "--fleet",
      fleetOf(hq),
      "--write",
      file,
    );
    assert.equal(again.code, 1);
    assert.ok(again.err.includes("is yours"), again.err);
    const none = await cli("fleet", "workspace", "--fleet", fleetOf(hq));
    assert.equal(none.code, 2);
  });

  it("parent is home (`root: ../../..`): the checkouts are two folders above the repository", async () => {
    const home = path.join(tmp, "home");
    hq = path.join(home, "team", "hq");
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(home, "api"));
    writeFleet(hq, fleetText("workspace:\n  root: ../../..\n"));
    const l = await list(hq);
    assert.equal(pathOf(l, "api"), "../../../api");
    assert.equal(l.repos.find((r) => r.name === "api")!.present, true);
    assert.equal(pathOf(l, "web"), "../../../web");
  });

  it("a per-name path: that name is its own folder under the root, the others are `<root>/<name>`", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "services", "api-server"));
    writeFleet(
      hq,
      fleetText("workspace:\n  paths:\n    api: services/api-server\n"),
    );
    const l = await list(hq);
    assert.equal(pathOf(l, "api"), "../../services/api-server");
    assert.equal(l.repos.find((r) => r.name === "api")!.present, true);
    assert.equal(pathOf(l, "web"), "../../web");
  });

  it("a per-name path names a member of the file, and stays a folder under the root", () => {
    const bad = (workspace: unknown) =>
      FleetSchema.safeParse({
        version: 1,
        host: "./hosts/h.yml",
        workspace,
        repos: [
          { url: "acme/api", ref: "main", access: { github: { org: "acme" } } },
        ],
      });
    assert.equal(bad({ paths: { nope: "x" } }).success, false);
    assert.equal(bad({ paths: { api: "/abs" } }).success, false);
    assert.equal(bad({ paths: { api: "." } }).success, false);
    assert.equal(bad({ root: "/abs" }).success, false);
    assert.equal(bad({ root: "~/x" }).success, false);
    assert.equal(bad({ extra: 1 }).success, false);
    assert.equal(bad({ root: "repos", paths: { api: "a/b" } }).success, true);
  });

  it("an `exact` spelling of the URL is still found when the member name's folder is absent", () => {
    checkout(hq, "git@github.com:acme/hq.git");
    fs.mkdirSync(path.join(hqDirOf(hq), "repos", "MixedCase"), {
      recursive: true,
    });
    const layout = resolveLayout(hqDirOf(hq), { root: "repos" });
    if (layout.status !== "ok") throw new Error("layout");
    assert.equal(
      checkoutDir(
        { layout: layout.layout },
        { url: "https://github.com/acme/MixedCase" },
      ),
      path.join(hqDirOf(hq), "repos", "MixedCase"),
    );
  });
});

maybe("precedence: flag > env > local file > fleet file > `../..`", () => {
  const abs = (n: string) => path.join(tmp, n);

  beforeEach(() => {
    checkout(hq, "git@github.com:acme/hq.git");
    writeFleet(hq, fleetText("workspace:\n  root: from-fleet\n"));
  });

  const apiPath = async (...more: string[]) =>
    pathOf(await list(hq, ...more), "api");

  it("each place wins over the ones below it, and says so", async () => {
    assert.equal(await apiPath(), "from-fleet/api");

    fs.writeFileSync(localOf(hq), "workspace:\n  root: from-local\n");
    assert.equal(await apiPath(), "from-local/api");

    env[WORKSPACE_ROOT_ENV] = abs("from-env");
    assert.equal(await apiPath(), "../../from-env/api");

    assert.equal(
      await apiPath("--workspace-root", abs("from-flag")),
      "../../from-flag/api",
    );
  });

  it("the source of the root is recorded, down to the default", () => {
    const ws = { root: "from-fleet" };
    const at = (
      input: Parameters<typeof resolveLayout>[2],
      w: typeof ws | null = ws,
    ) => {
      const r = resolveLayout(hqDirOf(hq), w ?? undefined, input);
      if (r.status !== "ok") throw new Error(r.errors.join());
      return r.layout.source;
    };
    assert.equal(at({}), "fleet-file");
    assert.equal(at({ env: { [WORKSPACE_ROOT_ENV]: "x" } }), "env");
    assert.equal(at({ env: { [WORKSPACE_ROOT_ENV]: "x" }, flag: "y" }), "flag");
    assert.equal(at({ env: { [WORKSPACE_ROOT_ENV]: "  " } }), "fleet-file");
    fs.writeFileSync(localOf(hq), "workspace:\n  root: l\n");
    assert.equal(at({}), "local-file");
    fs.rmSync(localOf(hq));
    assert.equal(at({}, null), "default");
  });

  it("`paths` merge by name, the local file's winning, and apply under the winning root", () => {
    fs.writeFileSync(localOf(hq), "workspace:\n  paths:\n    api: mine/api\n");
    const r = resolveLayout(
      hqDirOf(hq),
      { root: "from-fleet", paths: { api: "theirs/api", web: "theirs/web" } },
      { flag: abs("flag") },
    );
    if (r.status !== "ok") throw new Error("layout");
    assert.deepEqual(r.layout.paths, { api: "mine/api", web: "theirs/web" });
    const h = hqAt(
      hqDirOf(hq),
      [{ url: "acme/api" }, { url: "acme/web" }],
      undefined,
      r.layout,
    );
    assert.equal(checkoutDir(h, { url: "acme/api" }), abs("flag/mine/api"));
    assert.equal(checkoutDir(h, { url: "acme/web" }), abs("flag/theirs/web"));
  });

  it("an empty flag is refused", async () => {
    const r = await cli(
      "fleet",
      "list",
      "--fleet",
      fleetOf(hq),
      "--workspace-root=",
    );
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("--workspace-root needs a folder"), r.err);
  });
});

maybe("hq.local.yml holds `workspace` and nothing else", () => {
  beforeEach(() => {
    checkout(hq, "git@github.com:acme/hq.git");
    writeFleet(hq, fleetText());
  });

  for (const [key, body] of [
    ["repos", "repos: []\n"],
    ["host", "host: ./hosts/other.yml\n"],
    ["agents", "agents:\n  default: w\n"],
  ] as [string, string][])
    it(`refuses \`${key}\`, naming it, and every fleet verb exits 1`, async () => {
      fs.writeFileSync(localOf(hq), `workspace:\n  root: x\n${body}`);
      for (const verb of ["list", "clone"]) {
        const r = await cli("fleet", verb, "--fleet", fleetOf(hq));
        assert.deepEqual([verb, r.code], [verb, 1]);
        assert.ok(r.err.includes(`\`${key}\` is not allowed here`), r.err);
      }
    });

  it("refuses an unknown key inside `workspace`, and a file that is not a mapping", async () => {
    fs.writeFileSync(localOf(hq), "workspace:\n  roots: x\n");
    const a = await cli("fleet", "list", "--fleet", fleetOf(hq));
    assert.equal(a.code, 1);
    assert.ok(a.err.includes("hq.local.yml: workspace"), a.err);
    fs.writeFileSync(localOf(hq), "- a\n");
    const b = await cli("fleet", "list", "--fleet", fleetOf(hq));
    assert.equal(b.code, 1);
    assert.ok(b.err.includes("hq.local.yml"), b.err);
  });

  it("accepts an empty file and an absolute root", async () => {
    fs.writeFileSync(localOf(hq), "");
    assert.equal((await cli("fleet", "list", "--fleet", fleetOf(hq))).code, 0);
    fs.writeFileSync(
      localOf(hq),
      `workspace:\n  root: ${path.join(tmp, "abs")}\n`,
    );
    assert.equal(pathOf(await list(hq), "api"), "../../abs/api");
  });
});

describe("a pod never reads the layout", () => {
  it("a pod's checkout is `/workspace/<name>` whatever `workspace:` says", () => {
    const f = FleetSchema.parse({
      version: 1,
      host: "./hosts/h.yml",
      workspace: { root: "repos", paths: { api: "elsewhere/api" } },
      pod: {},
      repos: [
        { url: "acme/api", ref: "main", access: { github: { org: "acme" } } },
      ],
    });
    assert.equal(f.workspace?.root, "repos");
    assert.equal(podWorkspacePath("api"), "/workspace/api");
  });

  it("only the HQ's own verbs import the layout: nothing the pod, the gateway or the host plan with does", () => {
    const src = path.resolve(import.meta.dirname, "..", "src");
    const importers: string[] = [];
    for (const p of filesUnder(src, /\.ts$/)) {
      const specs = [
        ...fs
          .readFileSync(p, "utf8")
          .matchAll(/from "(\.{1,2}\/[^"]*layout\.ts)"/g),
      ].map((m) => path.resolve(path.dirname(p), m[1]!));
      if (specs.includes(path.join(src, "fleet", "layout.ts")))
        importers.push(path.relative(src, p).split(path.sep).join("/"));
    }
    assert.deepEqual(importers.sort(), [
      "commands/fleet.ts",
      "commands/sandbox.ts",
      "fleet/clone.ts",
      "fleet/collisions.ts",
      "fleet/hq.ts",
      "fleet/list.ts",
      // `hq sandbox setup` and `hq sandbox pointers` are HQ verbs: they read the fleet the HQ holds.
      "runtime/in-place/pointers.ts",
      "standard/hq.ts",
      "validate/validate.ts",
    ]);
  });
});
