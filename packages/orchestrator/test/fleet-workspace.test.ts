import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { checkoutDir, hqAt } from "../src/fleet/hq.js";
import {
  defaultLayout,
  resolveLayout,
  WORKSPACE_ROOT_ENV,
} from "../src/fleet/layout.js";
import type { FleetList } from "../src/fleet/list.js";
import { podWorkspacePath } from "../src/plan.js";
import { FleetSchema } from "../src/schema/fleet.js";
import { FleetListSchema } from "../src/schema/fleet-list.js";
import { checkHq } from "../src/standard/hq.js";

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

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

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

function io(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { out: (s) => out.push(s), err: (s) => err.push(s), env },
    out,
    err,
  };
}

async function cli(...argv: string[]) {
  const t = io();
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
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-ws-")));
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
    expect(r.code).toBe(0);
    expect(r.out.split(tmp).join("<tmp>")).toBe(GOLDEN_DEFAULT);
  });

  it("golden: the `fleet list` table is byte-identical too", async () => {
    const r = await cli("fleet", "list", "--fleet", fleetOf(hq));
    expect(r.out).toBe(GOLDEN_TABLE);
  });

  it("the parsed fleet carries no `workspace` key, and the default layout is `../..` of the `.hq/` folder", () => {
    const f = FleetSchema.parse({
      version: 1,
      host: "./hosts/h.yml",
      repos: [
        { url: "acme/api", ref: "main", access: { github: { org: "acme" } } },
      ],
    });
    expect("workspace" in f).toBe(false);
    const l = defaultLayout(hqDirOf(hq));
    expect([l.root, l.rootValue, l.source]).toEqual([tmp, "../..", "default"]);
  });
});

maybe("layouts", () => {
  it("side by side: `../../<name>`, next to the repository that holds `.hq/`", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "api"));
    writeFleet(hq, fleetText());
    const l = await list(hq);
    expect([pathOf(l, "api"), pathOf(l, "web")]).toEqual([
      "../../api",
      "../../web",
    ]);
  });

  it("nested (`root: ../repos`, inside the repository): `../repos/<name>`, found, run in and listed", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(hq, "repos", "api"));
    writeFleet(hq, fleetText("workspace:\n  root: ../repos\n"));
    const l = await list(hq);
    expect(pathOf(l, "api")).toBe("../repos/api");
    expect(l.repos.find((r) => r.name === "api")!.present).toBe(true);
    expect(l.repos.find((r) => r.name === "web")!.present).toBe(false);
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
    expect(ex.code).toBe(0);
    expect(ex.out).toContain(path.join(hq, "repos", "api"));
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
    expect(dry.code).not.toBe(0);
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
    expect(r.code).toBe(0);
    expect(fs.existsSync(path.join(hq, "repos", "web", ".git"))).toBe(true);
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
    expect(open.code).toBe(1);
    expect(open.out).toContain("git does not ignore it");
    expect(open.out).toContain("add `repos/` to the HQ's .gitignore");
    expect(fs.existsSync(path.join(hq, "repos"))).toBe(false);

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
    expect(tracked.code).toBe(1);
    expect(tracked.out).toContain("holds files the HQ's git tracks");
  });

  it("standard check names a nested root git does not ignore, with the line to add", () => {
    checkout(hq, "git@github.com:acme/hq.git");
    writeFleet(hq, fleetText("workspace:\n  root: ../repos\n"));
    const find = () =>
      checkHq({ dir: hqDirOf(hq) }).filter((f) => f.rule === "root-gitignore");
    const found = find();
    expect(found).toHaveLength(1);
    expect(found[0]!.fix).toBe("add `repos/` to .gitignore");
    fs.writeFileSync(path.join(hq, ".gitignore"), "/repos\n");
    expect(find()).toEqual([]);
    // Side by side has nothing inside the repository to ignore.
    writeFleet(hq, fleetText());
    fs.writeFileSync(path.join(hq, ".gitignore"), "");
    expect(find()).toEqual([]);
  });

  it("a root inside the `.hq/` folder itself: listed, refused and checked by the folder to ignore, never `.hq/`", async () => {
    checkout(hq, "git@github.com:acme/hq.git", ["AGENTS.md"]);
    checkout(path.join(tmp, "remotes", "acme", "web"));
    const fleet = fleetOf(hq);
    writeFleet(hq, fleetText("workspace:\n  root: repos\n"));
    const l = await list(hq);
    expect(pathOf(l, "web")).toBe("repos/web");
    expect(l.repos.find((r) => r.name === "hq")!.hq).toBe(true);
    const open = await cli(
      "fleet",
      "clone",
      "--fleet",
      fleet,
      "--repos",
      "web",
    );
    expect(open.code).toBe(1);
    expect(open.out).toContain(
      ".hq/repos/web is inside the HQ and git does not ignore",
    );
    expect(open.out).toContain("add `.hq/repos/` to the HQ's .gitignore");
    expect(fs.existsSync(path.join(hqDirOf(hq), "repos"))).toBe(false);
    const found = checkHq({ dir: hqDirOf(hq) }).filter(
      (f) => f.rule === "root-gitignore",
    );
    expect(found.map((f) => f.fix)).toEqual(["add `.hq/repos/` to .gitignore"]);
    fs.writeFileSync(path.join(hq, ".gitignore"), "/.hq/repos/\n");
    const ok = await cli("fleet", "clone", "--fleet", fleet, "--repos", "web");
    expect(ok.code).toBe(0);
    expect(fs.existsSync(path.join(hqDirOf(hq), "repos", "web", ".git"))).toBe(
      true,
    );
    expect(
      checkHq({ dir: hqDirOf(hq) }).filter((f) => f.rule === "root-gitignore"),
    ).toEqual([]);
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
      expect(l.version).toBe(1);
      expect(l.layout.readable).toEqual(readable);
      expect(l.hq.root).toBe(hqDirOf(hq));
      for (const r of l.repos) expect(path.isAbsolute(r.dir)).toBe(true);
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
    expect(w.code).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(`{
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
`);
    const again = await cli(
      "fleet",
      "workspace",
      "--fleet",
      fleetOf(hq),
      "--write",
      file,
    );
    expect(again.code).toBe(1);
    expect(again.err).toContain("is yours");
    const none = await cli("fleet", "workspace", "--fleet", fleetOf(hq));
    expect(none.code).toBe(2);
  });

  it("parent is home (`root: ../../..`): the checkouts are two folders above the repository", async () => {
    const home = path.join(tmp, "home");
    hq = path.join(home, "team", "hq");
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(home, "api"));
    writeFleet(hq, fleetText("workspace:\n  root: ../../..\n"));
    const l = await list(hq);
    expect(pathOf(l, "api")).toBe("../../../api");
    expect(l.repos.find((r) => r.name === "api")!.present).toBe(true);
    expect(pathOf(l, "web")).toBe("../../../web");
  });

  it("a per-name path: that name is its own folder under the root, the others are `<root>/<name>`", async () => {
    checkout(hq, "git@github.com:acme/hq.git");
    checkout(path.join(tmp, "services", "api-server"));
    writeFleet(
      hq,
      fleetText("workspace:\n  paths:\n    api: services/api-server\n"),
    );
    const l = await list(hq);
    expect(pathOf(l, "api")).toBe("../../services/api-server");
    expect(l.repos.find((r) => r.name === "api")!.present).toBe(true);
    expect(pathOf(l, "web")).toBe("../../web");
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
    expect(bad({ paths: { nope: "x" } }).success).toBe(false);
    expect(bad({ paths: { api: "/abs" } }).success).toBe(false);
    expect(bad({ paths: { api: "." } }).success).toBe(false);
    expect(bad({ root: "/abs" }).success).toBe(false);
    expect(bad({ root: "~/x" }).success).toBe(false);
    expect(bad({ extra: 1 }).success).toBe(false);
    expect(bad({ root: "repos", paths: { api: "a/b" } }).success).toBe(true);
  });

  it("an `exact` spelling of the URL is still found when the member name's folder is absent", () => {
    checkout(hq, "git@github.com:acme/hq.git");
    fs.mkdirSync(path.join(hqDirOf(hq), "repos", "MixedCase"), {
      recursive: true,
    });
    const layout = resolveLayout(hqDirOf(hq), { root: "repos" });
    if (layout.status !== "ok") throw new Error("layout");
    expect(
      checkoutDir(
        { layout: layout.layout },
        { url: "https://github.com/acme/MixedCase" },
      ),
    ).toBe(path.join(hqDirOf(hq), "repos", "MixedCase"));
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
    expect(await apiPath()).toBe("from-fleet/api");

    fs.writeFileSync(localOf(hq), "workspace:\n  root: from-local\n");
    expect(await apiPath()).toBe("from-local/api");

    env[WORKSPACE_ROOT_ENV] = abs("from-env");
    expect(await apiPath()).toBe("../../from-env/api");

    expect(await apiPath("--workspace-root", abs("from-flag"))).toBe(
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
    expect(at({})).toBe("fleet-file");
    expect(at({ env: { [WORKSPACE_ROOT_ENV]: "x" } })).toBe("env");
    expect(at({ env: { [WORKSPACE_ROOT_ENV]: "x" }, flag: "y" })).toBe("flag");
    expect(at({ env: { [WORKSPACE_ROOT_ENV]: "  " } })).toBe("fleet-file");
    fs.writeFileSync(localOf(hq), "workspace:\n  root: l\n");
    expect(at({})).toBe("local-file");
    fs.rmSync(localOf(hq));
    expect(at({}, null)).toBe("default");
  });

  it("`paths` merge by name, the local file's winning, and apply under the winning root", () => {
    fs.writeFileSync(localOf(hq), "workspace:\n  paths:\n    api: mine/api\n");
    const r = resolveLayout(
      hqDirOf(hq),
      { root: "from-fleet", paths: { api: "theirs/api", web: "theirs/web" } },
      { flag: abs("flag") },
    );
    if (r.status !== "ok") throw new Error("layout");
    expect(r.layout.paths).toEqual({ api: "mine/api", web: "theirs/web" });
    const h = hqAt(
      hqDirOf(hq),
      [{ url: "acme/api" }, { url: "acme/web" }],
      undefined,
      r.layout,
    );
    expect(checkoutDir(h, { url: "acme/api" })).toBe(abs("flag/mine/api"));
    expect(checkoutDir(h, { url: "acme/web" })).toBe(abs("flag/theirs/web"));
  });

  it("an empty flag is refused", async () => {
    const r = await cli(
      "fleet",
      "list",
      "--fleet",
      fleetOf(hq),
      "--workspace-root=",
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain("--workspace-root needs a folder");
  });
});

maybe("hq.local.yml holds `workspace` and nothing else", () => {
  beforeEach(() => {
    checkout(hq, "git@github.com:acme/hq.git");
    writeFleet(hq, fleetText());
  });

  it.each([
    ["repos", "repos: []\n"],
    ["host", "host: ./hosts/other.yml\n"],
    ["agents", "agents:\n  default: w\n"],
  ])(
    "refuses `%s`, naming it, and every fleet verb exits 1",
    async (key, body) => {
      fs.writeFileSync(localOf(hq), `workspace:\n  root: x\n${body}`);
      for (const verb of ["list", "clone"]) {
        const r = await cli("fleet", verb, "--fleet", fleetOf(hq));
        expect([verb, r.code]).toEqual([verb, 1]);
        expect(r.err).toContain(`\`${key}\` is not allowed here`);
      }
    },
  );

  it("refuses an unknown key inside `workspace`, and a file that is not a mapping", async () => {
    fs.writeFileSync(localOf(hq), "workspace:\n  roots: x\n");
    const a = await cli("fleet", "list", "--fleet", fleetOf(hq));
    expect(a.code).toBe(1);
    expect(a.err).toContain("hq.local.yml: workspace");
    fs.writeFileSync(localOf(hq), "- a\n");
    const b = await cli("fleet", "list", "--fleet", fleetOf(hq));
    expect(b.code).toBe(1);
    expect(b.err).toContain("hq.local.yml");
  });

  it("accepts an empty file and an absolute root", async () => {
    fs.writeFileSync(localOf(hq), "");
    expect((await cli("fleet", "list", "--fleet", fleetOf(hq))).code).toBe(0);
    fs.writeFileSync(
      localOf(hq),
      `workspace:\n  root: ${path.join(tmp, "abs")}\n`,
    );
    expect(pathOf(await list(hq), "api")).toBe("../../abs/api");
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
    expect(f.workspace?.root).toBe("repos");
    expect(podWorkspacePath("api")).toBe("/workspace/api");
  });

  it("only the HQ's own verbs import the layout: nothing the pod, the gateway or the host plan with does", () => {
    const src = path.resolve(__dirname, "..", "src");
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) {
          const specs = [
            ...fs
              .readFileSync(p, "utf8")
              .matchAll(/from "(\.{1,2}\/[^"]*layout)\.js"/g),
          ].map((m) => path.resolve(path.dirname(p), m[1]! + ".ts"));
          if (specs.includes(path.join(src, "fleet", "layout.ts")))
            importers.push(path.relative(src, p).split(path.sep).join("/"));
        }
      }
    };
    walk(src);
    expect(importers.sort()).toEqual([
      "fleet/clone.ts",
      "fleet/collisions.ts",
      "fleet/hq.ts",
      "fleet/list.ts",
      "fleet/verbs.ts",
      // `hq sandbox setup` and `hq sandbox pointers` are HQ verbs: they read the fleet the HQ holds.
      "runtime/in-place/pointers.ts",
      "runtime/in-place/verb.ts",
      "standard/hq.ts",
      "validate.ts",
    ]);
  });
});
