import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run, type Io } from "../src/cli.js";
import {
  checkoutDir,
  entryDir,
  hqEntry,
  hqRelative,
  hqRemotes,
  hqRepository,
  hqRoot,
  remoteSlug,
  resolveHq,
} from "../src/fleet/hq.js";
import { defaultLayout } from "../src/fleet/layout.js";
import type { FleetList } from "../src/fleet/list.js";
import {
  composePrompt,
  skillBody,
  type DryRun,
  type RunReport,
} from "../src/fleet/run.js";
import { FleetSchema } from "../src/schema/fleet.js";
import { formatIssues } from "../src/issues.js";
import { fillWorkerSlots, WorkerArgv } from "../src/schema/safe.js";

/**
 * The HQ's verbs (`fleet list|clone|exec|run`, `validate
 * --siblings`) and the fleet file's `agents:` block, on real temporary git
 * repositories laid out the way a pod and a laptop both are:
 *
 *   <tmp>/hq/.hq holds factory.yml (the HQ of the repository <tmp>/hq, origin: acme/hq)
 *   <tmp>/api    a sibling
 *   <tmp>/web    a sibling
 *
 * A worker here is a stand-in: a small node script that records its
 * arguments, its directory and what it was given on standard input. The
 * engine knows no worker by name, so neither does this suite.
 */

const haveGit = spawnSync("git", ["--version"]).status === 0;
const maybe = haveGit ? describe : describe.skip;

const HOST_FIXTURE = path.join(
  __dirname,
  "fixtures",
  "manifests",
  "hosts",
  "acme-hel1.yml",
);
const NODE = process.execPath;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

let tmp: string;
/** The repository that holds the HQ. */
let hq: string;
/** Its HQ: the `.hq/` folder, where the fleet file, the host specs and the rules are. */
let hqDir: string;
let records: string;
let agent: string;
let env: NodeJS.ProcessEnv;

/** The stand-in worker: writes what it was started with, says a line on each stream, fails where a `FAIL` file is. */
const AGENT_SOURCE = `
const fs = require("node:fs");
const path = require("node:path");
let stdin = "";
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  const name = path.basename(process.cwd());
  fs.writeFileSync(
    path.join(process.env.RECORD_DIR, name + ".json"),
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: fs.realpathSync(process.cwd()),
      stdin,
      hq: process.env.ORCHESTRATOR_HQ,
    }),
  );
  process.stdout.write("out from " + name + "\\n");
  process.stderr.write("err from " + name + "\\n");
  process.exit(fs.existsSync("FAIL") ? 3 : 0);
});
`;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** A checkout with one commit; `origin` when a URL is given. */
function checkout(dir: string, origin?: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  if (origin) git(dir, "remote", "add", "origin", origin);
  fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
}

const WEB_FILE =
  '{ "image": "acme/web", "forwardPorts": [3000], "portsAttributes": { "3000": { "label": "web" } }, "customizations": { "orchestrator": { "ports": { "web": { "auth": "none" } } } } }';
const API_FILE =
  '{ "image": "acme/api", "forwardPorts": [4000], "portsAttributes": { "4000": { "label": "api" } }, "customizations": { "orchestrator": { "ports": { "api": { "auth": "none" } } } } }';

const entry = (slug: string, extra = "") => `  - url: https://github.com/${slug}
    ref: main
    access:
      github:
        org: acme
${extra}`;

/** A fleet of the HQ itself, two container siblings and (optionally) more; `agents` is the block's text. */
function fleetText(opts: { agents?: string; extra?: string } = {}): string {
  return `version: 1
host: ./hosts/acme-hel1.yml
${opts.agents ?? ""}repos:
${entry("acme/HQ")}${entry("acme/api", opts.agents ? "    agent: by-file\n" : "")}${entry("acme/web")}${opts.extra ?? ""}`;
}

function agentsBlock(): string {
  return `agents:
  default: by-text
  workers:
    by-text: ${JSON.stringify([NODE, agent, "--flag", "{prompt}"])}
    by-file: ${JSON.stringify([NODE, agent, "--prompt-file={promptFile}"])}
`;
}

function writeFleet(text: string): string {
  const file = path.join(hqDir, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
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
  return { code, out: t.out.join("\n"), err: t.err.join("\n"), lines: t };
}

const record = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(records, `${name}.json`), "utf8")) as {
    argv: string[];
    cwd: string;
    stdin: string;
    hq: string;
  };

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fleet-hq-")));
  hq = path.join(tmp, "hq");
  hqDir = path.join(hq, ".hq");
  records = path.join(tmp, "records");
  agent = path.join(tmp, "agent.js");
  fs.mkdirSync(records);
  fs.writeFileSync(agent, AGENT_SOURCE);
  // The person's own git, but never THIS machine's configuration: an
  // identity for commits, no global or system file, and `github.com` served
  // from a folder of this test (`fleet clone` uses the plain URL).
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
    RECORD_DIR: records,
  };
  checkout(hq, "git@github.com:acme/hq.git");
  fs.mkdirSync(path.join(hqDir, "hosts"), { recursive: true });
  fs.copyFileSync(HOST_FIXTURE, path.join(hqDir, "hosts", "acme-hel1.yml"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the `agents:` block (schema/fleet.ts, schema/safe.ts)", () => {
  const base = (agents: string, extra = "") =>
    yaml.parse(
      `version: 1\nhost: ./hosts/x.yml\n${agents}repos:\n${entry("acme/api", extra)}`,
    ) as unknown;
  const issues = (raw: unknown) => {
    const r = FleetSchema.safeParse(raw);
    if (r.success) throw new Error("expected a refusal");
    return formatIssues(r.error.issues);
  };
  const withWorker = (argv: unknown) =>
    base(`agents:\n  default: w\n  workers:\n    w: ${JSON.stringify(argv)}\n`);

  it("a fleet without the block parses to exactly what it did: no `agents`, no `agent`", () => {
    const r = FleetSchema.parse(base(""));
    expect("agents" in r).toBe(false);
    expect("agent" in r.repos[0]!).toBe(false);
  });

  it("takes a filter of an entry's skills, one way or the other, names or globs", () => {
    const of = (filter: string) => base("", `    skills: ${filter}\n`);
    for (const [text, skills] of [
      ['{ only: [deploy, "feature-*"] }', { only: ["deploy", "feature-*"] }],
      ["{ only: [] }", { only: [] }],
      ['{ except: ["scaffold-*"] }', { except: ["scaffold-*"] }],
    ] as const)
      expect(FleetSchema.parse(of(text)).repos[0]!.skills).toEqual(skills);
    for (const bad of [
      "{ only: [a], except: [b] }",
      "{ except: [] }",
      "{ only: [../a] }",
      "[a]",
    ])
      expect(FleetSchema.safeParse(of(bad)).success).toBe(false);
  });

  it("accepts workers as argument lists, a default, an entry's own worker, and defaults `rules`", () => {
    const r = FleetSchema.parse(
      base(
        'agents:\n  default: one\n  workers:\n    one: ["tool", "-p", "{prompt}"]\n    two: ["./bin/tool", "run", "--from={promptFile}", "a b"]\n',
        "    agent: two\n",
      ),
    );
    expect(r.agents).toEqual({
      default: "one",
      workers: {
        one: ["tool", "-p", "{prompt}"],
        two: ["./bin/tool", "run", "--from={promptFile}", "a b"],
      },
      rules: ".agents/worker.md",
    });
    expect(r.repos[0]!.agent).toBe("two");
  });

  it.each([
    ["a blank (a shell string)", ["tool -p", "{prompt}"]],
    ["a semicolon", ["tool;id", "{prompt}"]],
    ["a substitution", ["$(tool)", "{prompt}"]],
    ["a backtick", ["`tool`", "{prompt}"]],
    ["a pipe", ["tool|sh", "{prompt}"]],
    ["a slot", ["{prompt}", "{prompt}"]],
    ["a leading dash", ["-tool", "{prompt}"]],
  ])("refuses a command with %s", (_what, argv) => {
    expect(issues(withWorker(argv))).toContain(
      "the command is a program name or a path to one",
    );
  });

  it("refuses a shell STRING where the list belongs, an unknown slot, no slot, and a line break", () => {
    expect(issues(withWorker("tool -p {prompt}"))).toContain(
      "agents.workers.w",
    );
    expect(issues(withWorker(["tool", "{repo}", "{prompt}"]))).toContain(
      "unknown slot `{repo}`: the only slots are `{prompt}`",
    );
    expect(issues(withWorker(["tool", "run"]))).toContain(
      "no argument names `{prompt}` or `{promptFile}`",
    );
    expect(issues(withWorker(["tool", "a\nb", "{prompt}"]))).toContain(
      "an argument cannot hold a control character or a line break",
    );
    expect(issues(withWorker(["tool"]))).toContain(
      "a worker is an argument list",
    );
  });

  it("braces that are not a slot are ordinary text", () => {
    expect(
      WorkerArgv.safeParse(["tool", '--config={"a":1}', "{}", "{prompt}"])
        .success,
    ).toBe(true);
  });

  it("refuses a name nothing defines: `default`, an entry's `agent`, an `agent` with no block, an empty `workers`", () => {
    expect(
      issues(
        base(
          'agents:\n  default: nope\n  workers:\n    w: ["tool", "{prompt}"]\n',
        ),
      ),
    ).toContain("agents.default: `nope` is not one of `agents.workers` (`w`)");
    expect(
      issues(
        base(
          'agents:\n  default: w\n  workers:\n    w: ["tool", "{prompt}"]\n',
          "    agent: other\n",
        ),
      ),
    ).toContain("repos[0].agent: `other` is not one of `agents.workers` (`w`)");
    expect(issues(base("", "    agent: w\n"))).toContain(
      "repos[0].agent: `repos[].agent` names a worker of a top-level `agents:` block",
    );
    expect(issues(base("agents:\n  default: w\n  workers: {}\n"))).toContain(
      "name at least one worker",
    );
  });

  it("refuses a `rules` path that leaves the repository", () => {
    expect(
      issues(
        base(
          'agents:\n  default: w\n  rules: ../elsewhere.md\n  workers:\n    w: ["tool", "{prompt}"]\n',
        ),
      ),
    ).toContain("agents.rules");
  });

  it("fills the two slots in ONE pass: a prompt that spells a slot is not substituted again", () => {
    expect(
      fillWorkerSlots("--x={prompt} {promptFile} {other}", {
        prompt: "say {promptFile}",
        promptFile: "/p",
      }),
    ).toBe("--x=say {promptFile} /p {other}");
  });
});

describe("fleet/hq.ts: the pure parts", () => {
  it("reads `owner/name` out of every spelling of a clone URL", () => {
    expect(remoteSlug("https://github.com/acme/api")).toBe("acme/api");
    expect(remoteSlug("https://github.com/acme/api.git/")).toBe("acme/api");
    expect(remoteSlug("git@github.com:acme/api.git")).toBe("acme/api");
    expect(remoteSlug("ssh://git@github.com/acme/api.git")).toBe("acme/api");
    expect(remoteSlug("http://proxy@127.0.0.1:8080/git/acme/api")).toBe(
      "acme/api",
    );
    expect(remoteSlug("https://github.com/acme")).toBeNull();
    expect(remoteSlug("/srv/git/api")).toBeNull();
    expect(remoteSlug("")).toBeNull();
  });

  it("hqRoot is the fleet file's directory; hqRelative is `.` or `../<name>`", () => {
    expect(hqRoot("/a/b/factory.yml")).toBe("/a/b");
    expect(hqRelative("/a/b", "/a/b")).toBe(".");
    expect(hqRelative("/a/b", "/a/api")).toBe("../api");
  });
});

maybe("fleet/hq.ts on real checkouts", () => {
  const repos = [
    { url: "https://github.com/acme/HQ" },
    { url: "https://github.com/acme/api" },
  ];

  it("hqRepository reads the origin remote (ssh form here); null without one", () => {
    expect(hqRepository(hq)).toBe("acme/hq");
    const bare = path.join(tmp, "no-remote");
    checkout(bare);
    expect(hqRepository(bare)).toBeNull();
    expect(hqRepository(path.join(tmp, "not-there"))).toBeNull();
  });

  it("the HQ's entry is the one whose URL is the origin, compared without case", () => {
    expect(hqEntry(hqDir, repos, "acme/hq")).toBe("acme/HQ");
    expect(resolveHq(path.join(hqDir, "factory.yml"), repos)).toEqual({
      root: hqDir,
      layout: defaultLayout(hqDir),
      repository: "acme/hq",
      entry: "acme/HQ",
    });
    expect(hqEntry(hqDir, [repos[1]!], "acme/hq")).toBeNull();
  });

  it("with another origin (a fork) or none, the entry whose directory is the repository of the HQ is the HQ", () => {
    expect(hqEntry(hqDir, repos, "someone/fork")).toBe("acme/HQ");
    expect(hqEntry(hqDir, repos, null)).toBe("acme/HQ");
  });

  it("a checkout of a fork is the HQ by its `upstream`, in a folder of any name", () => {
    const fork = path.join(tmp, "my-fork-of-it");
    checkout(fork, "git@github.com:someone/fork.git");
    git(fork, "remote", "add", "upstream", "https://github.com/acme/hq.git");
    expect(hqRemotes(fork)).toEqual(["someone/fork", "acme/hq"]);
    expect(hqRepository(fork)).toBe("someone/fork");
    const forkHq = path.join(fork, ".hq");
    fs.mkdirSync(forkHq);
    const h = resolveHq(path.join(forkHq, "factory.yml"), repos);
    expect(h.entry).toBe("acme/HQ");
    expect(entryDir(h, repos[0]!)).toBe(fork);
    // Without the upstream the folder's name is no entry's, so nothing says it is the HQ.
    git(fork, "remote", "remove", "upstream");
    expect(resolveHq(path.join(forkHq, "factory.yml"), repos).entry).toBeNull();
  });

  it("a sibling is `<parent>/<member name>`; a folder spelled like the URL is used when that one is absent", () => {
    const labs = { url: "https://github.com/acme/MixedCase" };
    const side = { layout: defaultLayout(hqDir) };
    expect(checkoutDir(side, labs)).toBe(path.join(tmp, "mixedcase"));
    fs.mkdirSync(path.join(tmp, "MixedCase"));
    expect(path.basename(checkoutDir(side, labs))).toMatch(/^mixedcase$/i);
    expect(fs.existsSync(checkoutDir(side, labs))).toBe(true);
    const h = resolveHq(path.join(hqDir, "factory.yml"), repos);
    expect(entryDir(h, repos[0]!)).toBe(hq);
    expect(entryDir(h, repos[1]!)).toBe(path.join(tmp, "api"));
  });
});

maybe("fleet list", () => {
  it("with no fleet file: ONE line that says how to make one, exit 2, for every HQ verb", async () => {
    const missing = path.join(tmp, "elsewhere", "factory.yml");
    for (const argv of [
      ["fleet", "list"],
      ["fleet", "list", "--json"],
      ["fleet", "clone"],
      ["fleet", "exec", "--", "true"],
      ["fleet", "run", "--task", "t.md"],
    ]) {
      const r = await cli(
        ...argv.slice(0, 2),
        "--fleet",
        missing,
        ...argv.slice(2),
      );
      expect([argv.join(" "), r.code]).toEqual([argv.join(" "), 2]);
      expect(r.out).toBe("");
      expect(r.lines.err).toHaveLength(1);
      expect(r.err.split("\n")).toHaveLength(1);
      expect(r.err).toContain("no `factory.yml` at ");
      expect(r.err).toContain("the `setup` skill (`.agents/skills/setup`)");
      expect(r.err).toContain("`pnpm hq init fleet --help`");
    }
  });

  it("an invalid fleet file is its schema errors, exit 1", async () => {
    const file = writeFleet("version: 1\nhost: ./hosts/x.yml\nrepos: 3\n");
    const r = await cli("fleet", "list", "--fleet", file);
    expect(r.code).toBe(1);
    expect(r.err).toContain("is invalid");
  });

  it("one row per entry: the HQ is `..` (its repository), a sibling `../../<name>`, with what is on disk; no host and no network is read", async () => {
    checkout(path.join(tmp, "api"));
    fs.writeFileSync(path.join(tmp, "api", "AGENTS.md"), "rules\n");
    // A dev-container file: its env file and secrets are in the row (the fleet entry names the repo).
    fs.mkdirSync(path.join(tmp, "api", ".devcontainer"));
    fs.writeFileSync(
      path.join(tmp, "api", ".devcontainer", "devcontainer.json"),
      JSON.stringify({
        name: "api",
        image: "acme/api",
        forwardPorts: [4000],
        portsAttributes: { "4000": { label: "api" } },
        customizations: {
          orchestrator: {
            ports: { api: { auth: "none" } },
            env: {
              secrets: ["API_TOKEN", "HOST_KEY"],
              minted: ["HMAC_KEY"],
            },
            egress: {
              proxy: {
                secrets: [
                  {
                    name: "HOST_KEY",
                    hosts: ["api.example.com"],
                    headers: ["x-api-key"],
                  },
                ],
              },
            },
          },
        },
      }),
    );
    fs.writeFileSync(path.join(hq, "CLAUDE.md"), "@AGENTS.md\n");
    fs.mkdirSync(path.join(tmp, "off")); // a folder that is not a checkout
    const file = writeFleet(
      fleetText({
        agents: agentsBlock(),
        extra: `${entry("acme/docs", "    devcontainer: false\n")}${entry("acme/off", "    enabled: false\n")}pod: {}\n`,
      }).replace("host: ./hosts/acme-hel1.yml", "host: ./hosts/absent.yml"),
    );
    const r = await cli("fleet", "list", "--fleet", file, "--json");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const list = JSON.parse(r.out) as FleetList;
    expect(list.version).toBe(1);
    expect(list.hq).toEqual({
      repository: "acme/hq",
      entry: "acme/HQ",
      root: hqDir,
    });
    expect(list.agents).toEqual({
      default: "by-text",
      workers: ["by-text", "by-file"],
      rules: ".agents/worker.md",
    });
    expect(list.discover).toBe(0);
    // Where each is on disk (`dir`) is the contract's own field.
    expect(list.repos.every((r) => path.isAbsolute(r.dir))).toBe(true);
    expect(list.repos.map(({ dir: _d, ...r }) => r)).toEqual([
      {
        name: "hq",
        slug: "acme/HQ",
        url: "https://github.com/acme/HQ",
        ref: "main",
        kind: "container",
        path: "..",
        hq: true,
        present: true,
        rules: ["CLAUDE.md"],
        agent: "by-text",
        env: null,
      },
      {
        name: "api",
        slug: "acme/api",
        url: "https://github.com/acme/api",
        ref: "main",
        kind: "container",
        path: "../../api",
        hq: false,
        present: true,
        rules: ["AGENTS.md"],
        agent: "by-file",
        env: {
          file: ".env.local",
          // What a sandbox reads from its environment: not the credential a proxy swaps, not the minted one.
          secrets: ["API_TOKEN"],
          minted: ["HMAC_KEY"],
          swapped: [
            {
              name: "HOST_KEY",
              hosts: ["api.example.com"],
              headers: ["x-api-key"],
            },
          ],
        },
      },
      {
        name: "web",
        slug: "acme/web",
        url: "https://github.com/acme/web",
        ref: "main",
        kind: "container",
        path: "../../web",
        hq: false,
        present: false,
        rules: [],
        agent: "by-text",
        env: null,
      },
      {
        name: "docs",
        slug: "acme/docs",
        url: "https://github.com/acme/docs",
        ref: "main",
        kind: "workspace",
        path: "../../docs",
        hq: false,
        present: false,
        rules: [],
        agent: "by-text",
        env: null,
      },
      {
        name: "off",
        slug: "acme/off",
        url: "https://github.com/acme/off",
        ref: "main",
        kind: "disabled",
        path: "../../off",
        hq: false,
        present: false,
        rules: [],
        agent: "by-text",
        env: null,
      },
    ]);

    const text = await cli("fleet", "list", "--fleet", file);
    expect(text.code).toBe(0);
    expect(text.out).toContain("hq    container (hq)  main  ..");
    expect(text.out).toContain(
      "2 not checked out (web, docs): `hq fleet clone` fetches them",
    );
  });

  it("without an `agents:` block every row's agent is null; an unknown flag is exit 2 with the usage line", async () => {
    const file = writeFleet(fleetText());
    const r = await cli("fleet", "list", "--fleet", file, "--json");
    const list = JSON.parse(r.out) as FleetList;
    expect(list.agents).toBeNull();
    expect(list.repos.map((x) => x.agent)).toEqual([null, null, null]);
    const bad = await cli("fleet", "list", "--fleet", file, "--verbose");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("fleet list takes no --verbose");
    expect(bad.err).toContain("usage: hq fleet list");
  });
});

maybe("fleet clone", () => {
  /** What `https://github.com/acme/<name>` answers in this suite: a repository with `main` and `next`. */
  function remote(name: string): string {
    const dir = path.join(tmp, "remotes", "acme", name);
    checkout(dir);
    git(dir, "branch", "next");
    return dir;
  }

  it("clones each missing sibling next to the HQ with plain git, at the entry's branch, and never the HQ", async () => {
    remote("api");
    remote("web");
    const file = writeFleet(
      fleetText().replace(/(acme\/web\n {4}ref: )main/, "$1next"),
    );
    const r = await cli("fleet", "clone", "--fleet", file);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("cloned: api (../../api) at main");
    expect(r.out).toContain("cloned: web (../../web) at next");
    expect(r.out).not.toContain("hq");
    expect(
      git(path.join(tmp, "api"), "rev-parse", "--abbrev-ref", "HEAD"),
    ).toBe("main");
    expect(
      git(path.join(tmp, "web"), "rev-parse", "--abbrev-ref", "HEAD"),
    ).toBe("next");
    // The clone's remote is the plain URL: nothing of the person's access is written into it.
    expect(git(path.join(tmp, "api"), "config", "remote.origin.url")).toBe(
      "https://github.com/acme/api",
    );

    const again = await cli("fleet", "clone", "--fleet", file);
    expect(again.code).toBe(0);
    expect(again.out).toBe(
      "every sibling is checked out (2); nothing to do (--pull fast-forwards them)",
    );
  });

  it("never touches a directory that exists: a checkout keeps its changes, a folder that is not one is reported and left", async () => {
    remote("api");
    remote("web");
    const file = writeFleet(fleetText());
    checkout(path.join(tmp, "api"));
    fs.writeFileSync(path.join(tmp, "api", "work.txt"), "unpushed work\n");
    const before = git(path.join(tmp, "api"), "rev-parse", "HEAD");
    fs.mkdirSync(path.join(tmp, "web"));
    fs.writeFileSync(path.join(tmp, "web", "notes.txt"), "mine\n");

    const r = await cli("fleet", "clone", "--fleet", file);
    expect(r.code).toBe(1);
    expect(r.out).toContain("present: api (../../api)");
    expect(r.out).toContain(
      "blocked: web (../../web) a directory is there and it is not a git checkout; it was left as it is",
    );
    expect(git(path.join(tmp, "api"), "rev-parse", "HEAD")).toBe(before);
    expect(fs.readFileSync(path.join(tmp, "api", "work.txt"), "utf8")).toBe(
      "unpushed work\n",
    );
    expect(fs.readdirSync(path.join(tmp, "web"))).toEqual(["notes.txt"]);
  });

  it("--pull is fast-forward only: a checkout behind moves, a diverged one is reported and left where it was", async () => {
    const api = remote("api");
    const web = remote("web");
    const file = writeFleet(fleetText());
    expect((await cli("fleet", "clone", "--fleet", file)).code).toBe(0);

    for (const r of [api, web]) {
      fs.writeFileSync(path.join(r, "new.txt"), "upstream\n");
      git(r, "add", ".");
      git(r, "commit", "-q", "-m", "upstream");
    }
    // web diverges: a local commit the remote does not have.
    fs.writeFileSync(path.join(tmp, "web", "local.txt"), "local\n");
    git(path.join(tmp, "web"), "add", ".");
    git(path.join(tmp, "web"), "commit", "-q", "-m", "local");
    const webHead = git(path.join(tmp, "web"), "rev-parse", "HEAD");

    const r = await cli("fleet", "clone", "--fleet", file, "--pull");
    expect(r.code).toBe(1);
    expect(r.out).toContain("pulled: api (../../api)");
    expect(r.out).toContain(
      "failed: web (../../web) git pull --ff-only said no; the checkout is as it was",
    );
    expect(git(path.join(tmp, "api"), "rev-parse", "HEAD")).toBe(
      git(api, "rev-parse", "HEAD"),
    );
    expect(git(path.join(tmp, "web"), "rev-parse", "HEAD")).toBe(webHead);
    expect(fs.existsSync(path.join(tmp, "web", "local.txt"))).toBe(true);
  });

  it("--repos picks; a name the fleet does not list is exit 2 naming the ones it does", async () => {
    remote("api");
    const file = writeFleet(fleetText());
    const r = await cli(
      "fleet",
      "clone",
      "--fleet",
      file,
      "--repos",
      "acme/API",
    );
    expect(r.code).toBe(0);
    expect(r.out).toBe("cloned: api (../../api) at main");
    expect(fs.existsSync(path.join(tmp, "web"))).toBe(false);
    const bad = await cli("fleet", "clone", "--fleet", file, "--repos", "nope");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain(
      "--repos names `nope`, which the fleet file does not list (it lists hq, api, web)",
    );
  });
});

maybe("fleet exec", () => {
  beforeEach(() => {
    checkout(path.join(tmp, "api"));
    checkout(path.join(tmp, "web"));
  });

  it("runs the argument list in every sibling's own directory, the HQ only when asked, and passes each word as it is", async () => {
    const file = writeFleet(fleetText());
    const script = path.join(tmp, "where.js");
    fs.writeFileSync(
      script,
      'console.log(require("node:path").basename(process.cwd()) + " " + JSON.stringify(process.argv.slice(2)))',
    );
    const r = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--max",
      "1",
      "--",
      NODE,
      script,
      "a b",
      "$(touch pwned); echo `id`",
      "--json",
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      '== api (../../api)\napi ["a b","$(touch pwned); echo `id`","--json"]',
    );
    expect(r.out).toContain("== web (../../web)\nweb [");
    expect(r.out).not.toContain("== hq");
    expect(r.out).toContain("api   ../../api  ok");
    expect(fs.existsSync(path.join(tmp, "api", "pwned"))).toBe(false);

    const withHq = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--include-hq",
      "--",
      NODE,
      script,
    );
    expect(withHq.out).toContain("== hq (..)\nhq []");
  });

  it("one failure, or a selected sibling that is not checked out, is exit 1 and says which", async () => {
    const file = writeFleet(fleetText());
    const script = path.join(tmp, "check.js");
    fs.writeFileSync(
      script,
      'process.exit(require("node:fs").existsSync("FAIL") ? 7 : 0)',
    );
    fs.writeFileSync(path.join(tmp, "web", "FAIL"), "");
    const failed = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--",
      NODE,
      script,
    );
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("api   ../../api  ok");
    expect(failed.out).toContain("web   ../../web  failed (exit 7)");

    fs.rmSync(path.join(tmp, "web"), { recursive: true });
    const missing = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--json",
      "--",
      NODE,
      script,
    );
    expect(missing.code).toBe(1);
    expect(
      (
        JSON.parse(missing.out) as { repos: { name: string; status: string }[] }
      ).repos.map((x) => [x.name, x.status]),
    ).toEqual([
      ["api", "ok"],
      ["web", "missing"],
    ]);
    const text = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--",
      NODE,
      script,
    );
    expect(text.out).toContain(
      "not checked out: web (../../web); `hq fleet clone` fetches it",
    );
  });

  it("--allow-absent names a sibling that is not checked out and skips it: exit 0, still failing on a real failure", async () => {
    const file = writeFleet(fleetText());
    const script = path.join(tmp, "ok.js");
    fs.writeFileSync(script, "process.exit(0)");
    fs.rmSync(path.join(tmp, "web"), { recursive: true });
    const plain = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--",
      NODE,
      script,
    );
    expect(plain.code).toBe(1);
    const allowed = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--allow-absent",
      "--",
      NODE,
      script,
    );
    expect(allowed.code).toBe(0);
    expect(allowed.out).toContain("web   ../../web  not checked out");
    expect(allowed.out).toContain(
      "not checked out: web (../../web); `hq fleet clone` fetches it",
    );
    const failing = path.join(tmp, "fail.js");
    fs.writeFileSync(failing, "process.exit(3)");
    const failed = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--allow-absent",
      "--",
      NODE,
      failing,
    );
    expect(failed.code).toBe(1);
  });

  it("a program that does not exist is a failed row, not a crash; no command, a bad --max and a stray word are exit 2", async () => {
    const file = writeFleet(fleetText());
    const r = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--repos",
      "api",
      "--",
      "no-such-program-here",
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("failed (cannot run `no-such-program-here`");

    for (const argv of [
      ["fleet", "exec", "--fleet", file],
      ["fleet", "exec", "--fleet", file, "--"],
      ["fleet", "exec", "--fleet", file, "--max", "0", "--", "true"],
      ["fleet", "exec", "--fleet", file, "stray", "--", "true"],
      ["fleet", "exec", "--fleet", file, "--include-hq", "x", "--", "true"],
    ]) {
      const bad = await cli(...argv);
      expect([argv.slice(4).join(" "), bad.code]).toEqual([
        argv.slice(4).join(" "),
        2,
      ]);
      expect(bad.err).toContain("usage: hq fleet exec");
    }
  });
});

maybe("fleet run", () => {
  let file: string;
  let task: string;

  beforeEach(() => {
    checkout(path.join(tmp, "api"));
    checkout(path.join(tmp, "web"));
    fs.mkdirSync(path.join(hqDir, ".agents", "skills", "checklist"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(hqDir, ".agents", "skills", "notes"));
    fs.mkdirSync(path.join(hqDir, ".agents", "skills", "empty"));
    fs.writeFileSync(
      path.join(hqDir, ".agents", "worker.md"),
      "Work in this repository only.\n",
    );
    fs.writeFileSync(
      path.join(hqDir, ".agents", "skills", "checklist", "SKILL.md"),
      "---\nname: checklist\ndescription: Review a change.\n---\n\nRead the diff, then say what is wrong.\n",
    );
    fs.writeFileSync(
      path.join(hqDir, ".agents", "skills", "notes", "SKILL.md"),
      "Land it.\n",
    );
    task = path.join(hqDir, "task.md");
    fs.writeFileSync(task, "Rename the flag.\n\n");
    file = writeFleet(fleetText({ agents: agentsBlock() }));
  });

  const PROMPT =
    "# Rules\n\nWork in this repository only.\n\n# Skill: checklist\n\nRead the diff, then say what is wrong.\n\n# Task\n\nRename the flag.\n";

  it("composes the prompt under fixed headings; a skill's leading block is not part of it", () => {
    expect(skillBody("---\nname: x\n---\nbody\n")).toBe("body\n");
    expect(skillBody("no block\n")).toBe("no block\n");
    expect(
      composePrompt([
        { part: "rules", heading: "Rules", source: "r", text: "a\n\n" },
        { part: "task", heading: "Task", source: "t", text: "\nb" },
      ]),
    ).toBe("# Rules\n\na\n\n# Task\n\nb\n");
  });

  it("finds the rules and the skills at the root of a repository that keeps them there, as a copy of `hq` does", async () => {
    const run = () =>
      cli(
        ...["fleet", "run", "--fleet", file, "--task", task],
        ...["--skill", "checklist", "--dry-run"],
      );
    const inside = await run();
    fs.renameSync(
      path.join(hqDir, ".agents"),
      path.join(hqDir, "..", ".agents"),
    );
    const around = await run();
    expect(around.err).toBe("");
    expect(around.code).toBe(0);
    expect(around.out).toBe(inside.out);
  });

  it("starts each sibling's worker in its checkout with the prompt as text or as a file, nothing on standard input, and keeps prompt and log", async () => {
    const r = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--skill",
      "checklist",
      "--json",
    );
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out) as RunReport;
    expect(report.dryRun).toBe(false);
    expect(report.dir).toBe(`.orchestrator/agents/${report.run}`);
    expect(report.repos).toEqual([
      {
        name: "api",
        cwd: "../../api",
        worker: "by-file",
        status: "ok",
        code: 0,
        log: `${report.dir}/api.log`,
      },
      {
        name: "web",
        cwd: "../../web",
        worker: "by-text",
        status: "ok",
        code: 0,
        log: `${report.dir}/web.log`,
      },
    ]);
    const dir = path.join(hqDir, report.dir);
    expect(fs.readdirSync(dir).sort()).toEqual([
      "api.log",
      "api.prompt.md",
      "web.log",
      "web.prompt.md",
    ]);
    expect(fs.readFileSync(path.join(dir, "api.prompt.md"), "utf8")).toBe(
      PROMPT,
    );

    // by-text: the prompt is ONE argument, whatever it holds.
    expect(record("web")).toEqual({
      argv: ["--flag", PROMPT],
      cwd: path.join(tmp, "web"),
      stdin: "",
      hq: hqDir,
    });
    // by-file (the api entry's own worker): the absolute path of its prompt file.
    expect(record("api")).toEqual({
      argv: [`--prompt-file=${path.join(dir, "api.prompt.md")}`],
      cwd: path.join(tmp, "api"),
      stdin: "",
      hq: hqDir,
    });
    expect(fs.existsSync(path.join(records, "hq.json"))).toBe(false);
    // Both streams, in one file.
    expect(fs.readFileSync(path.join(dir, "web.log"), "utf8")).toBe(
      "out from web\nerr from web\n",
    );
    // The run folder ignores itself.
    expect(
      fs.readFileSync(path.join(hqDir, ".orchestrator", ".gitignore"), "utf8"),
    ).toBe("*\n");
    expect(git(hqDir, "status", "--porcelain", "--", ".orchestrator")).toBe("");
  });

  it("--agent overrides every entry's worker; --include-HQ and --repos choose where", async () => {
    const r = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--agent",
      "by-text",
      "--repos",
      "api",
      "--include-hq",
    );
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/hq\s+by-text\s+ok/);
    expect(r.out).toMatch(/api\s+by-text\s+ok/);
    expect(r.out).toMatch(/prompts and logs: \.orchestrator\/agents\/\S+\//);
    expect(record("api").argv[0]).toBe("--flag");
    expect(record("hq").cwd).toBe(hq);
    expect(fs.existsSync(path.join(records, "web.json"))).toBe(false);
  });

  it("one failing worker makes the exit 1, the others still run, and its log is kept", async () => {
    fs.writeFileSync(path.join(tmp, "api", "FAIL"), "");
    const r = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--json",
    );
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out) as RunReport;
    expect(report.repos.map((x) => [x.name, x.status, x.code])).toEqual([
      ["api", "failed", 3],
      ["web", "ok", 0],
    ]);
    expect(
      fs.readFileSync(path.join(hqDir, report.repos[0]!.log!), "utf8"),
    ).toBe("out from api\nerr from api\n");
    expect(record("web").stdin).toBe("");
  });

  it("a worker whose program is not there is a failed row whose log says why; a sibling not checked out is named", async () => {
    fs.rmSync(path.join(tmp, "web"), { recursive: true });
    const gone = writeFleet(
      fleetText({
        agents:
          'agents:\n  default: w\n  workers:\n    w: ["no-such-worker-here", "{prompt}"]\n',
      }).replace("    agent: by-file\n", ""),
    );
    const r = await cli(
      "fleet",
      "run",
      "--fleet",
      gone,
      "--task",
      task,
      "--json",
    );
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out) as RunReport;
    expect(report.repos.map((x) => [x.name, x.status, x.log])).toEqual([
      ["api", "failed", `${report.dir}/api.log`],
      ["web", "missing", null],
    ]);
    expect(
      fs.readFileSync(path.join(hqDir, report.dir, "api.log"), "utf8"),
    ).toContain("cannot run `no-such-worker-here`");
    const text = await cli("fleet", "run", "--fleet", gone, "--task", task);
    expect(text.out).toContain(
      "not checked out: web (../../web); `hq fleet clone` fetches it",
    );
  });

  it("--dry-run writes nothing, starts nothing, and prints the same bytes every time", async () => {
    const argv = [
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--skill",
      "checklist",
      "--dry-run",
    ];
    const a = await cli(...argv);
    const b = await cli(...argv);
    expect(a.code).toBe(0);
    expect(a.err).toBe("");
    expect(Buffer.from(a.out).equals(Buffer.from(b.out))).toBe(true);
    expect(fs.existsSync(path.join(hqDir, ".orchestrator"))).toBe(false);
    expect(fs.readdirSync(records)).toEqual([]);
    // Nothing in it depends on where the HQ is, or on when it ran (the
    // worker's own program path is this suite's, written in the fleet file).
    expect(a.out.split(agent).join("")).not.toContain(tmp);
    const sha = digest(PROMPT);
    const size = Buffer.byteLength(PROMPT);
    const part = (label: string, source: string, text: string) =>
      `  ${label.padEnd(5)}  ${source} (${Buffer.byteLength(text)} bytes, sha256 ${digest(text)})`;
    expect(a.out).toBe(
      [
        "dry run: nothing is written and nothing is started",
        `prompt: ${size} bytes, sha256 ${sha}`,
        part("rules", ".agents/worker.md", "Work in this repository only.\n"),
        part(
          "skill",
          ".agents/skills/checklist/SKILL.md",
          "\nRead the diff, then say what is wrong.\n",
        ),
        part("task", "task.md", "Rename the flag.\n\n"),
        "api",
        "  cwd:    ../../api",
        "  worker: by-file",
        `  argv:   ${JSON.stringify([NODE, agent, "--prompt-file=<hq>/.orchestrator/agents/<run id>/api.prompt.md"])}`,
        "  prompt: .orchestrator/agents/<run id>/api.prompt.md",
        "web",
        "  cwd:    ../../web",
        "  worker: by-text",
        `  argv:   ${JSON.stringify([NODE, agent, "--flag", `<prompt: ${size} bytes, sha256 ${sha}>`])}`,
        "  prompt: .orchestrator/agents/<run id>/web.prompt.md",
      ].join("\n"),
    );

    const json = await cli(...argv, "--json");
    const again = await cli(...argv, "--json");
    expect(json.out).toBe(again.out);
    const d = JSON.parse(json.out) as DryRun;
    expect(d.dryRun).toBe(true);
    expect(d.prompt.sha256).toBe(sha);
    expect(d.prompt.parts.map((p) => [p.part, p.source])).toEqual([
      ["rules", ".agents/worker.md"],
      ["skill", ".agents/skills/checklist/SKILL.md"],
      ["task", "task.md"],
    ]);
    expect(d.repos.map((x) => [x.name, x.cwd, x.present, x.worker])).toEqual([
      ["api", "../../api", true, "by-file"],
      ["web", "../../web", true, "by-text"],
    ]);
  });

  it("--dry-run is exit 1 when a selected sibling is not checked out, and says so", async () => {
    fs.rmSync(path.join(tmp, "web"), { recursive: true });
    const r = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--dry-run",
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("web (not checked out)");
    expect(r.out).toContain("`hq fleet clone` fetches it");
  });

  it("no `agents:` block: ONE line that says what to add, exit 2", async () => {
    const bare = writeFleet(fleetText());
    const r = await cli("fleet", "run", "--fleet", bare, "--task", task);
    expect(r.code).toBe(2);
    expect(r.out).toBe("");
    expect(r.lines.err).toHaveLength(1);
    expect(r.err.split("\n")).toHaveLength(1);
    expect(r.err).toContain("the fleet file has no `agents:` block");
    expect(r.err).toContain("agents: { default: <name>, workers:");
  });

  it("names what is missing: the worker rules file, an unknown skill (listing the ones there), the task file, --task itself, an unknown --agent", async () => {
    const unknown = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--skill",
      "../../etc",
    );
    expect(unknown.code).toBe(1);
    expect(unknown.err).toBe(
      "error: no skill `../../etc` in .agents/skills: the skills there are checklist, notes",
    );

    const noTask = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      "nope.md",
    );
    expect(noTask.code).toBe(1);
    expect(noTask.err).toBe("error: cannot read the task file nope.md");

    const noFlag = await cli("fleet", "run", "--fleet", file);
    expect(noFlag.code).toBe(2);
    expect(noFlag.err).toContain("fleet run needs --task <file>");

    const agentFlag = await cli(
      "fleet",
      "run",
      "--fleet",
      file,
      "--task",
      task,
      "--agent",
      "nobody",
    );
    expect(agentFlag.code).toBe(2);
    expect(agentFlag.err).toContain(
      "--agent nobody is not one of the fleet file's `agents.workers` (by-text, by-file)",
    );

    fs.rmSync(path.join(hqDir, ".agents", "worker.md"));
    const noRules = await cli("fleet", "run", "--fleet", file, "--task", task);
    expect(noRules.code).toBe(1);
    expect(noRules.err).toContain(
      "the worker rules file .agents/worker.md is not in the HQ",
    );
    expect(fs.existsSync(path.join(hqDir, ".orchestrator"))).toBe(false);
  });
});

maybe("validate --siblings", () => {
  const noNetwork = {
    fetch: (() => {
      throw new Error("validate --siblings made a network call");
    }) as unknown as typeof fetch,
  };

  function siblings(): string {
    for (const [name, text] of [
      ["api", API_FILE],
      ["web", WEB_FILE],
    ] as const) {
      const dir = path.join(tmp, name);
      checkout(dir);
      fs.mkdirSync(path.join(dir, ".devcontainer"));
      fs.writeFileSync(
        path.join(dir, ".devcontainer", "devcontainer.json"),
        text,
      );
    }
    // The HQ is not an entry of this fleet: only its two siblings are.
    return writeFleet(
      `version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n${entry("acme/api")}${entry("acme/web")}`,
    );
  }

  async function validate(...argv: string[]) {
    const t = io();
    const code = await run(["validate", ...argv], {
      ...t.io,
      containerDeps: noNetwork as never,
    });
    return { code, out: t.out.join("\n"), err: t.err.join("\n") };
  }

  it("reads each entry's dev-container file from its checkout next to the fleet file: no GitHub call, the checkout's own commit", async () => {
    const file = siblings();
    const r = await validate(file, "--siblings");
    expect(r.err).not.toContain("error:");
    expect(r.code).toBe(0);
    expect(r.out).toContain("fleet OK (host acme-hel1 from");
    expect(r.out).toContain("2 repo(s) read from the checkouts next to it:");
    expect(r.out).toContain(
      `acme/api@main → ${git(path.join(tmp, "api"), "rev-parse", "HEAD")} (.devcontainer/devcontainer.json)`,
    );

    // What is on disk is what is checked: an edit that is not committed, let alone pushed.
    fs.writeFileSync(
      path.join(tmp, "web", ".devcontainer", "devcontainer.json"),
      '{ "image": "acme/web" }',
    );
    const edited = await validate(file, "--siblings");
    expect(edited.code).toBe(1);
    expect(edited.err).toContain("`forwardPorts` must list at least one port");
  });

  it("an entry that is not checked out is an error that names the place and the verb that fetches it; nothing is fetched", async () => {
    const file = siblings();
    fs.rmSync(path.join(tmp, "web"), { recursive: true });
    const r = await validate(file, "--siblings", "--json");
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out) as { errors: string[] };
    expect(report.errors).toEqual([
      "fleet repo `acme/web`: not checked out at ../../web: a local read takes each repository's files from the directory next to the fleet file (`hq fleet clone` fetches the missing ones)",
    ]);
  });

  it("a checkout without the file says so; the HQ's own entry is read from the HQ; --offline beside it is exit 2", async () => {
    const file = siblings();
    fs.rmSync(path.join(tmp, "api", ".devcontainer"), { recursive: true });
    const r = await validate(file, "--siblings");
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "fleet repo `acme/api`: no `.devcontainer/devcontainer.json` in its checkout at ../../api",
    );

    fs.mkdirSync(path.join(hq, ".devcontainer"));
    fs.writeFileSync(
      path.join(hq, ".devcontainer", "devcontainer.json"),
      API_FILE,
    );
    const own = writeFleet(
      `version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n${entry("acme/hq")}`,
    );
    const mine = await validate(own, "--siblings");
    expect(mine.err).not.toContain("error:");
    expect(mine.code).toBe(0);

    const both = await validate(own, "--siblings", "--offline");
    expect(both.code).toBe(2);
    expect(both.err).toContain("use one of them");
  });
});
