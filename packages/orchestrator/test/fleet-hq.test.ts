import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { git, tempDir } from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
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
} from "../src/fleet/hq.ts";
import { defaultLayout } from "../src/fleet/layout.ts";
import type { FleetList } from "../src/fleet/list.ts";
import {
  composePrompt,
  skillBody,
  type DryRun,
  type RunReport,
} from "../src/fleet/run.ts";
import { FleetSchema } from "../src/schema/fleet.ts";
import { formatIssues } from "../src/validate/issues.ts";
import { fillWorkerSlots, WorkerArgv } from "../src/schema/safe.ts";
import { recordedIo } from "./helpers/io.ts";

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
  import.meta.dirname,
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

async function cli(...argv: string[]) {
  const t = recordedIo(env);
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
  tmp = fs.realpathSync(tempDir("fleet-hq-"));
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
    assert.equal("agents" in r, false);
    assert.equal("agent" in r.repos[0]!, false);
  });

  it("takes a filter of an entry's skills, one way or the other, names or globs", () => {
    const of = (filter: string) => base("", `    skills: ${filter}\n`);
    for (const [text, skills] of [
      ['{ only: [deploy, "feature-*"] }', { only: ["deploy", "feature-*"] }],
      ["{ only: [] }", { only: [] }],
      ['{ except: ["scaffold-*"] }', { except: ["scaffold-*"] }],
    ] as const)
      assert.deepEqual(FleetSchema.parse(of(text)).repos[0]!.skills, skills);
    for (const bad of [
      "{ only: [a], except: [b] }",
      "{ except: [] }",
      "{ only: [../a] }",
      "[a]",
    ])
      assert.equal(FleetSchema.safeParse(of(bad)).success, false);
  });

  it("accepts workers as argument lists, a default, an entry's own worker, and defaults `rules`", () => {
    const r = FleetSchema.parse(
      base(
        'agents:\n  default: one\n  workers:\n    one: ["tool", "-p", "{prompt}"]\n    two: ["./bin/tool", "run", "--from={promptFile}", "a b"]\n',
        "    agent: two\n",
      ),
    );
    assert.deepEqual(r.agents, {
      default: "one",
      workers: {
        one: ["tool", "-p", "{prompt}"],
        two: ["./bin/tool", "run", "--from={promptFile}", "a b"],
      },
      rules: ".agents/worker.md",
    });
    assert.equal(r.repos[0]!.agent, "two");
  });

  for (const [what, argv] of [
    ["a blank (a shell string)", ["tool -p", "{prompt}"]],
    ["a semicolon", ["tool;id", "{prompt}"]],
    ["a substitution", ["$(tool)", "{prompt}"]],
    ["a backtick", ["`tool`", "{prompt}"]],
    ["a pipe", ["tool|sh", "{prompt}"]],
    ["a slot", ["{prompt}", "{prompt}"]],
    ["a leading dash", ["-tool", "{prompt}"]],
  ] as [string, string[]][])
    it(`refuses a command with ${what}`, () => {
      assert.ok(
        issues(withWorker(argv)).includes(
          "the command is a program name or a path to one",
        ),
      );
    });

  it("refuses a shell STRING where the list belongs, an unknown slot, no slot, and a line break", () => {
    assert.ok(
      issues(withWorker("tool -p {prompt}")).includes("agents.workers.w"),
    );
    assert.ok(
      issues(withWorker(["tool", "{repo}", "{prompt}"])).includes(
        "unknown slot `{repo}`: the only slots are `{prompt}`",
      ),
    );
    assert.ok(
      issues(withWorker(["tool", "run"])).includes(
        "no argument names `{prompt}` or `{promptFile}`",
      ),
    );
    assert.ok(
      issues(withWorker(["tool", "a\nb", "{prompt}"])).includes(
        "an argument cannot hold a control character or a line break",
      ),
    );
    assert.ok(
      issues(withWorker(["tool"])).includes("a worker is an argument list"),
    );
  });

  it("braces that are not a slot are ordinary text", () => {
    assert.equal(
      WorkerArgv.safeParse(["tool", '--config={"a":1}', "{}", "{prompt}"])
        .success,
      true,
    );
  });

  it("refuses a name nothing defines: `default`, an entry's `agent`, an `agent` with no block, an empty `workers`", () => {
    assert.ok(
      issues(
        base(
          'agents:\n  default: nope\n  workers:\n    w: ["tool", "{prompt}"]\n',
        ),
      ).includes("agents.default: `nope` is not one of `agents.workers` (`w`)"),
    );
    assert.ok(
      issues(
        base(
          'agents:\n  default: w\n  workers:\n    w: ["tool", "{prompt}"]\n',
          "    agent: other\n",
        ),
      ).includes(
        "repos[0].agent: `other` is not one of `agents.workers` (`w`)",
      ),
    );
    assert.ok(
      issues(base("", "    agent: w\n")).includes(
        "repos[0].agent: `repos[].agent` names a worker of a top-level `agents:` block",
      ),
    );
    assert.ok(
      issues(base("agents:\n  default: w\n  workers: {}\n")).includes(
        "name at least one worker",
      ),
    );
  });

  it("refuses a `rules` path that leaves the repository", () => {
    assert.ok(
      issues(
        base(
          'agents:\n  default: w\n  rules: ../elsewhere.md\n  workers:\n    w: ["tool", "{prompt}"]\n',
        ),
      ).includes("agents.rules"),
    );
  });

  it("fills the two slots in ONE pass: a prompt that spells a slot is not substituted again", () => {
    assert.equal(
      fillWorkerSlots("--x={prompt} {promptFile} {other}", {
        prompt: "say {promptFile}",
        promptFile: "/p",
      }),
      "--x=say {promptFile} /p {other}",
    );
  });
});

describe("fleet/hq.ts: the pure parts", () => {
  it("reads `owner/name` out of every spelling of a clone URL", () => {
    assert.equal(remoteSlug("https://github.com/acme/api"), "acme/api");
    assert.equal(remoteSlug("https://github.com/acme/api.git/"), "acme/api");
    assert.equal(remoteSlug("git@github.com:acme/api.git"), "acme/api");
    assert.equal(remoteSlug("ssh://git@github.com/acme/api.git"), "acme/api");
    assert.equal(
      remoteSlug("http://proxy@127.0.0.1:8080/git/acme/api"),
      "acme/api",
    );
    assert.equal(remoteSlug("https://github.com/acme"), null);
    assert.equal(remoteSlug("/srv/git/api"), null);
    assert.equal(remoteSlug(""), null);
  });

  it("hqRoot is the fleet file's directory; hqRelative is `.` or `../<name>`", () => {
    assert.equal(hqRoot("/a/b/factory.yml"), "/a/b");
    assert.equal(hqRelative("/a/b", "/a/b"), ".");
    assert.equal(hqRelative("/a/b", "/a/api"), "../api");
  });
});

maybe("fleet/hq.ts on real checkouts", () => {
  const repos = [
    { url: "https://github.com/acme/HQ" },
    { url: "https://github.com/acme/api" },
  ];

  it("hqRepository reads the origin remote (ssh form here); null without one", () => {
    assert.equal(hqRepository(hq), "acme/hq");
    const bare = path.join(tmp, "no-remote");
    checkout(bare);
    assert.equal(hqRepository(bare), null);
    assert.equal(hqRepository(path.join(tmp, "not-there")), null);
  });

  it("the HQ's entry is the one whose URL is the origin, compared without case", () => {
    assert.equal(hqEntry(hqDir, repos, "acme/hq"), "acme/HQ");
    assert.deepEqual(resolveHq(path.join(hqDir, "factory.yml"), repos), {
      root: hqDir,
      layout: defaultLayout(hqDir),
      repository: "acme/hq",
      entry: "acme/HQ",
    });
    assert.equal(hqEntry(hqDir, [repos[1]!], "acme/hq"), null);
  });

  it("with another origin (a fork) or none, the entry whose directory is the repository of the HQ is the HQ", () => {
    assert.equal(hqEntry(hqDir, repos, "someone/fork"), "acme/HQ");
    assert.equal(hqEntry(hqDir, repos, null), "acme/HQ");
  });

  it("a checkout of a fork is the HQ by its `upstream`, in a folder of any name", () => {
    const fork = path.join(tmp, "my-fork-of-it");
    checkout(fork, "git@github.com:someone/fork.git");
    git(fork, "remote", "add", "upstream", "https://github.com/acme/hq.git");
    assert.deepEqual(hqRemotes(fork), ["someone/fork", "acme/hq"]);
    assert.equal(hqRepository(fork), "someone/fork");
    const forkHq = path.join(fork, ".hq");
    fs.mkdirSync(forkHq);
    const h = resolveHq(path.join(forkHq, "factory.yml"), repos);
    assert.equal(h.entry, "acme/HQ");
    assert.equal(entryDir(h, repos[0]!), fork);
    // Without the upstream the folder's name is no entry's, so nothing says it is the HQ.
    git(fork, "remote", "remove", "upstream");
    assert.equal(
      resolveHq(path.join(forkHq, "factory.yml"), repos).entry,
      null,
    );
  });

  it("a sibling is `<parent>/<member name>`; a folder spelled like the URL is used when that one is absent", () => {
    const labs = { url: "https://github.com/acme/MixedCase" };
    const side = { layout: defaultLayout(hqDir) };
    assert.equal(checkoutDir(side, labs), path.join(tmp, "mixedcase"));
    fs.mkdirSync(path.join(tmp, "MixedCase"));
    assert.match(path.basename(checkoutDir(side, labs)), /^mixedcase$/i);
    assert.equal(fs.existsSync(checkoutDir(side, labs)), true);
    const h = resolveHq(path.join(hqDir, "factory.yml"), repos);
    assert.equal(entryDir(h, repos[0]!), hq);
    assert.equal(entryDir(h, repos[1]!), path.join(tmp, "api"));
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
      assert.deepEqual([argv.join(" "), r.code], [argv.join(" "), 2]);
      assert.equal(r.out, "");
      assert.equal(r.lines.err.length, 1);
      assert.equal(r.err.split("\n").length, 1);
      assert.ok(r.err.includes("no `factory.yml` at "), r.err);
      assert.ok(
        r.err.includes("the `setup` skill (`.agents/skills/setup`)"),
        r.err,
      );
      assert.ok(r.err.includes("`pnpm hq init fleet --help`"), r.err);
    }
  });

  it("an invalid fleet file is its schema errors, exit 1", async () => {
    const file = writeFleet("version: 1\nhost: ./hosts/x.yml\nrepos: 3\n");
    const r = await cli("fleet", "list", "--fleet", file);
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("is invalid"), r.err);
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
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    const list = JSON.parse(r.out) as FleetList;
    assert.equal(list.version, 1);
    assert.deepEqual(list.hq, {
      repository: "acme/hq",
      entry: "acme/HQ",
      root: hqDir,
    });
    assert.deepEqual(list.agents, {
      default: "by-text",
      workers: ["by-text", "by-file"],
      rules: ".agents/worker.md",
    });
    assert.equal(list.discover, 0);
    // Where each is on disk (`dir`) is the contract's own field.
    assert.equal(
      list.repos.every((r) => path.isAbsolute(r.dir)),
      true,
    );
    assert.deepEqual(
      list.repos.map(({ dir: _d, ...r }) => r),
      [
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
      ],
    );

    const text = await cli("fleet", "list", "--fleet", file);
    assert.equal(text.code, 0);
    assert.ok(text.out.includes("hq    container (hq)  main  .."), text.out);
    assert.ok(
      text.out.includes(
        "2 not checked out (web, docs): `hq fleet clone` fetches them",
      ),
      text.out,
    );
  });

  it("without an `agents:` block every row's agent is null; an unknown flag is exit 2 with the usage line", async () => {
    const file = writeFleet(fleetText());
    const r = await cli("fleet", "list", "--fleet", file, "--json");
    const list = JSON.parse(r.out) as FleetList;
    assert.equal(list.agents, null);
    assert.deepEqual(
      list.repos.map((x) => x.agent),
      [null, null, null],
    );
    const bad = await cli("fleet", "list", "--fleet", file, "--verbose");
    assert.equal(bad.code, 2);
    assert.ok(bad.err.includes("fleet list takes no --verbose"), bad.err);
    assert.ok(bad.err.includes("usage: hq fleet list"), bad.err);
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
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("cloned: api (../../api) at main"), r.out);
    assert.ok(r.out.includes("cloned: web (../../web) at next"), r.out);
    assert.ok(!r.out.includes("hq"), r.out);
    assert.equal(
      git(path.join(tmp, "api"), "rev-parse", "--abbrev-ref", "HEAD"),
      "main",
    );
    assert.equal(
      git(path.join(tmp, "web"), "rev-parse", "--abbrev-ref", "HEAD"),
      "next",
    );
    // The clone's remote is the plain URL: nothing of the person's access is written into it.
    assert.equal(
      git(path.join(tmp, "api"), "config", "remote.origin.url"),
      "https://github.com/acme/api",
    );

    const again = await cli("fleet", "clone", "--fleet", file);
    assert.equal(again.code, 0);
    assert.equal(
      again.out,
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
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("present: api (../../api)"), r.out);
    assert.ok(
      r.out.includes(
        "blocked: web (../../web) a directory is there and it is not a git checkout; it was left as it is",
      ),
      r.out,
    );
    assert.equal(git(path.join(tmp, "api"), "rev-parse", "HEAD"), before);
    assert.equal(
      fs.readFileSync(path.join(tmp, "api", "work.txt"), "utf8"),
      "unpushed work\n",
    );
    assert.deepEqual(fs.readdirSync(path.join(tmp, "web")), ["notes.txt"]);
  });

  it("--pull is fast-forward only: a checkout behind moves, a diverged one is reported and left where it was", async () => {
    const api = remote("api");
    const web = remote("web");
    const file = writeFleet(fleetText());
    assert.equal((await cli("fleet", "clone", "--fleet", file)).code, 0);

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
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("pulled: api (../../api)"), r.out);
    assert.ok(
      r.out.includes(
        "failed: web (../../web) git pull --ff-only said no; the checkout is as it was",
      ),
      r.out,
    );
    assert.equal(
      git(path.join(tmp, "api"), "rev-parse", "HEAD"),
      git(api, "rev-parse", "HEAD"),
    );
    assert.equal(git(path.join(tmp, "web"), "rev-parse", "HEAD"), webHead);
    assert.equal(fs.existsSync(path.join(tmp, "web", "local.txt")), true);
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
    assert.equal(r.code, 0);
    assert.equal(r.out, "cloned: api (../../api) at main");
    assert.equal(fs.existsSync(path.join(tmp, "web")), false);
    const bad = await cli("fleet", "clone", "--fleet", file, "--repos", "nope");
    assert.equal(bad.code, 2);
    assert.ok(
      bad.err.includes(
        "--repos names `nope`, which the fleet file does not list (it lists hq, api, web)",
      ),
      bad.err,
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
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    assert.ok(
      r.out.includes(
        '== api (../../api)\napi ["a b","$(touch pwned); echo `id`","--json"]',
      ),
      r.out,
    );
    assert.ok(r.out.includes("== web (../../web)\nweb ["), r.out);
    assert.ok(!r.out.includes("== hq"), r.out);
    assert.ok(r.out.includes("api   ../../api  ok"), r.out);
    assert.equal(fs.existsSync(path.join(tmp, "api", "pwned")), false);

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
    assert.ok(withHq.out.includes("== hq (..)\nhq []"), withHq.out);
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
    assert.equal(failed.code, 1);
    assert.ok(failed.out.includes("api   ../../api  ok"), failed.out);
    assert.ok(
      failed.out.includes("web   ../../web  failed (exit 7)"),
      failed.out,
    );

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
    assert.equal(missing.code, 1);
    assert.deepEqual(
      (
        JSON.parse(missing.out) as { repos: { name: string; status: string }[] }
      ).repos.map((x) => [x.name, x.status]),
      [
        ["api", "ok"],
        ["web", "missing"],
      ],
    );
    const text = await cli(
      "fleet",
      "exec",
      "--fleet",
      file,
      "--",
      NODE,
      script,
    );
    assert.ok(
      text.out.includes(
        "not checked out: web (../../web); `hq fleet clone` fetches it",
      ),
      text.out,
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
    assert.equal(plain.code, 1);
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
    assert.equal(allowed.code, 0);
    assert.ok(
      allowed.out.includes("web   ../../web  not checked out"),
      allowed.out,
    );
    assert.ok(
      allowed.out.includes(
        "not checked out: web (../../web); `hq fleet clone` fetches it",
      ),
      allowed.out,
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
    assert.equal(failed.code, 1);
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
    assert.equal(r.code, 1);
    assert.ok(
      r.out.includes("failed (cannot run `no-such-program-here`"),
      r.out,
    );

    for (const argv of [
      ["fleet", "exec", "--fleet", file],
      ["fleet", "exec", "--fleet", file, "--"],
      ["fleet", "exec", "--fleet", file, "--max", "0", "--", "true"],
      ["fleet", "exec", "--fleet", file, "stray", "--", "true"],
      ["fleet", "exec", "--fleet", file, "--include-hq", "x", "--", "true"],
    ]) {
      const bad = await cli(...argv);
      assert.deepEqual(
        [argv.slice(4).join(" "), bad.code],
        [argv.slice(4).join(" "), 2],
      );
      assert.ok(bad.err.includes("usage: hq fleet exec"), bad.err);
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
    assert.equal(skillBody("---\nname: x\n---\nbody\n"), "body\n");
    assert.equal(skillBody("no block\n"), "no block\n");
    assert.equal(
      composePrompt([
        { part: "rules", heading: "Rules", source: "r", text: "a\n\n" },
        { part: "task", heading: "Task", source: "t", text: "\nb" },
      ]),
      "# Rules\n\na\n\n# Task\n\nb\n",
    );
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
    assert.equal(around.err, "");
    assert.equal(around.code, 0);
    assert.equal(around.out, inside.out);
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
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    const report = JSON.parse(r.out) as RunReport;
    assert.equal(report.dryRun, false);
    assert.equal(report.dir, `.orchestrator/agents/${report.run}`);
    assert.deepEqual(report.repos, [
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
    assert.deepEqual(fs.readdirSync(dir).sort(), [
      "api.log",
      "api.prompt.md",
      "web.log",
      "web.prompt.md",
    ]);
    assert.equal(
      fs.readFileSync(path.join(dir, "api.prompt.md"), "utf8"),
      PROMPT,
    );

    // by-text: the prompt is ONE argument, whatever it holds.
    assert.deepEqual(record("web"), {
      argv: ["--flag", PROMPT],
      cwd: path.join(tmp, "web"),
      stdin: "",
      hq: hqDir,
    });
    // by-file (the api entry's own worker): the absolute path of its prompt file.
    assert.deepEqual(record("api"), {
      argv: [`--prompt-file=${path.join(dir, "api.prompt.md")}`],
      cwd: path.join(tmp, "api"),
      stdin: "",
      hq: hqDir,
    });
    assert.equal(fs.existsSync(path.join(records, "hq.json")), false);
    // Both streams, in one file.
    assert.equal(
      fs.readFileSync(path.join(dir, "web.log"), "utf8"),
      "out from web\nerr from web\n",
    );
    // The run folder ignores itself.
    assert.equal(
      fs.readFileSync(path.join(hqDir, ".orchestrator", ".gitignore"), "utf8"),
      "*\n",
    );
    assert.equal(
      git(hqDir, "status", "--porcelain", "--", ".orchestrator"),
      "",
    );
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
    assert.equal(r.code, 0);
    assert.match(r.out, /hq\s+by-text\s+ok/);
    assert.match(r.out, /api\s+by-text\s+ok/);
    assert.match(r.out, /prompts and logs: \.orchestrator\/agents\/\S+\//);
    assert.equal(record("api").argv[0], "--flag");
    assert.equal(record("hq").cwd, hq);
    assert.equal(fs.existsSync(path.join(records, "web.json")), false);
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
    assert.equal(r.code, 1);
    const report = JSON.parse(r.out) as RunReport;
    assert.deepEqual(
      report.repos.map((x) => [x.name, x.status, x.code]),
      [
        ["api", "failed", 3],
        ["web", "ok", 0],
      ],
    );
    assert.equal(
      fs.readFileSync(path.join(hqDir, report.repos[0]!.log!), "utf8"),
      "out from api\nerr from api\n",
    );
    assert.equal(record("web").stdin, "");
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
    assert.equal(r.code, 1);
    const report = JSON.parse(r.out) as RunReport;
    assert.deepEqual(
      report.repos.map((x) => [x.name, x.status, x.log]),
      [
        ["api", "failed", `${report.dir}/api.log`],
        ["web", "missing", null],
      ],
    );
    assert.ok(
      fs
        .readFileSync(path.join(hqDir, report.dir, "api.log"), "utf8")
        .includes("cannot run `no-such-worker-here`"),
    );
    const text = await cli("fleet", "run", "--fleet", gone, "--task", task);
    assert.ok(
      text.out.includes(
        "not checked out: web (../../web); `hq fleet clone` fetches it",
      ),
      text.out,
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
    assert.equal(a.code, 0);
    assert.equal(a.err, "");
    assert.equal(Buffer.from(a.out).equals(Buffer.from(b.out)), true);
    assert.equal(fs.existsSync(path.join(hqDir, ".orchestrator")), false);
    assert.deepEqual(fs.readdirSync(records), []);
    // Nothing in it depends on where the HQ is, or on when it ran (the
    // worker's own program path is this suite's, written in the fleet file).
    assert.ok(!a.out.split(agent).join("").includes(tmp));
    const sha = digest(PROMPT);
    const size = Buffer.byteLength(PROMPT);
    const part = (label: string, source: string, text: string) =>
      `  ${label.padEnd(5)}  ${source} (${Buffer.byteLength(text)} bytes, sha256 ${digest(text)})`;
    assert.equal(
      a.out,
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
    assert.equal(json.out, again.out);
    const d = JSON.parse(json.out) as DryRun;
    assert.equal(d.dryRun, true);
    assert.equal(d.prompt.sha256, sha);
    assert.deepEqual(
      d.prompt.parts.map((p) => [p.part, p.source]),
      [
        ["rules", ".agents/worker.md"],
        ["skill", ".agents/skills/checklist/SKILL.md"],
        ["task", "task.md"],
      ],
    );
    assert.deepEqual(
      d.repos.map((x) => [x.name, x.cwd, x.present, x.worker]),
      [
        ["api", "../../api", true, "by-file"],
        ["web", "../../web", true, "by-text"],
      ],
    );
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
    assert.equal(r.code, 1);
    assert.ok(r.out.includes("web (not checked out)"), r.out);
    assert.ok(r.out.includes("`hq fleet clone` fetches it"), r.out);
  });

  it("no `agents:` block: ONE line that says what to add, exit 2", async () => {
    const bare = writeFleet(fleetText());
    const r = await cli("fleet", "run", "--fleet", bare, "--task", task);
    assert.equal(r.code, 2);
    assert.equal(r.out, "");
    assert.equal(r.lines.err.length, 1);
    assert.equal(r.err.split("\n").length, 1);
    assert.ok(r.err.includes("the fleet file has no `agents:` block"), r.err);
    assert.ok(r.err.includes("agents: { default: <name>, workers:"), r.err);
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
    assert.equal(unknown.code, 1);
    assert.equal(
      unknown.err,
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
    assert.equal(noTask.code, 1);
    assert.equal(noTask.err, "error: cannot read the task file nope.md");

    const noFlag = await cli("fleet", "run", "--fleet", file);
    assert.equal(noFlag.code, 2);
    assert.ok(noFlag.err.includes("fleet run needs --task <file>"), noFlag.err);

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
    assert.equal(agentFlag.code, 2);
    assert.ok(
      agentFlag.err.includes(
        "--agent nobody is not one of the fleet file's `agents.workers` (by-text, by-file)",
      ),
      agentFlag.err,
    );

    fs.rmSync(path.join(hqDir, ".agents", "worker.md"));
    const noRules = await cli("fleet", "run", "--fleet", file, "--task", task);
    assert.equal(noRules.code, 1);
    assert.ok(
      noRules.err.includes(
        "the worker rules file .agents/worker.md is not in the HQ",
      ),
      noRules.err,
    );
    assert.equal(fs.existsSync(path.join(hqDir, ".orchestrator")), false);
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
    const t = recordedIo(env);
    const code = await run(["validate", ...argv], {
      ...t.io,
      containerDeps: noNetwork as never,
    });
    return { code, out: t.out.join("\n"), err: t.err.join("\n") };
  }

  it("reads each entry's dev-container file from its checkout next to the fleet file: no GitHub call, the checkout's own commit", async () => {
    const file = siblings();
    const r = await validate(file, "--siblings");
    assert.ok(!r.err.includes("error:"), r.err);
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("fleet OK (host acme-hel1 from"), r.out);
    assert.ok(
      r.out.includes("2 repo(s) read from the checkouts next to it:"),
      r.out,
    );
    assert.ok(
      r.out.includes(
        `acme/api@main → ${git(path.join(tmp, "api"), "rev-parse", "HEAD")} (.devcontainer/devcontainer.json)`,
      ),
      r.out,
    );

    // What is on disk is what is checked: an edit that is not committed, let alone pushed.
    fs.writeFileSync(
      path.join(tmp, "web", ".devcontainer", "devcontainer.json"),
      '{ "name": "web" }',
    );
    const edited = await validate(file, "--siblings");
    assert.equal(edited.code, 1);
    assert.ok(edited.err.includes("the file names no container"), edited.err);
  });

  it("an entry that is not checked out is an error that names the place and the verb that fetches it; nothing is fetched", async () => {
    const file = siblings();
    fs.rmSync(path.join(tmp, "web"), { recursive: true });
    const r = await validate(file, "--siblings", "--json");
    assert.equal(r.code, 1);
    const report = JSON.parse(r.out) as { errors: string[] };
    assert.deepEqual(report.errors, [
      "fleet repo `acme/web`: not checked out at ../../web: a local read takes each repository's files from the directory next to the fleet file (`hq fleet clone` fetches the missing ones)",
    ]);
  });

  it("a checkout without the file says so; the HQ's own entry is read from the HQ; --offline beside it is exit 2", async () => {
    const file = siblings();
    fs.rmSync(path.join(tmp, "api", ".devcontainer"), { recursive: true });
    const r = await validate(file, "--siblings");
    assert.equal(r.code, 1);
    assert.ok(
      r.err.includes(
        "fleet repo `acme/api`: no `.devcontainer/devcontainer.json` in its checkout at ../../api",
      ),
      r.err,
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
    assert.ok(!mine.err.includes("error:"), mine.err);
    assert.equal(mine.code, 0);

    const both = await validate(own, "--siblings", "--offline");
    assert.equal(both.code, 2);
    assert.ok(both.err.includes("use one of them"), both.err);
  });
});
