import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import {
  git,
  tempDir,
  assertParts,
  filesUnder,
} from "@clankerlabs/common/testing";
import { run } from "../src/cli.ts";
import { unifiedDiff } from "../src/init/repo-new.ts";
import { FleetSchema } from "../src/schema/fleet.ts";
import { runCli } from "./helpers/io.ts";

/**
 * `orchestrator repo new`: a new repository next to the one that holds the HQ, with every feature, and its entry
 * in the fleet file. On real temporary git repositories laid out the way a pod and a laptop
 * both are:
 *
 *   <tmp>/team-home   the repository that holds the HQ (origin: acme/team-home); its `.hq/` holds factory.yml
 *   <tmp>/<name>      what the verb writes
 *
 * Nothing here touches the network: the verb makes no call, and `validate --siblings` reads
 * the checkouts.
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
const SHA = "c".repeat(40);
const HOME_NAME = "team-home";
const HOME_FILE =
  '{ "image": "acme/home", "forwardPorts": [4000], "portsAttributes": { "4000": { "label": "home" } }, "customizations": { "orchestrator": { "ports": { "home": { "auth": "none" } } } } }';

let tmp: string;
let home: string;
/** The HQ folder: `.hq/` of the repository that holds it. */
let hq: string;
let env: NodeJS.ProcessEnv;

/** The fleet file: comments everywhere, the repository itself the SECOND entry, its own `access`. */
const FLEET = `# The fleet of the team.
# Keep it small.
version: 1
host: ./hosts/acme-hel1.yml

repos:
  # the first service
  - url: https://github.com/acme/api
    ref: main
    access:
      github:
        org: api-people

  # the home itself
  - url: https://github.com/acme/team-home # this very repository
    ref: main
    access: { github: { users: [alice, bob] } }

sync:
  # the daily convergence
  schedule: "0 6 * * *"
`;

function writeFleet(text = FLEET): string {
  const file = path.join(hq, "factory.yml");
  fs.writeFileSync(file, text);
  return file;
}
const readFleet = () => fs.readFileSync(path.join(hq, "factory.yml"), "utf8");

/** `repo new` in the repository (the fleet path is absolute, so the cwd does not matter). */
const repoNew = (...argv: string[]) =>
  runCli(env, "repo", "new", ...argv, "--fleet", path.join(hq, "factory.yml"));

beforeEach(() => {
  tmp = fs.realpathSync(tempDir("repo-new-"));
  home = path.join(tmp, HOME_NAME);
  hq = path.join(home, ".hq");
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.test",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.test",
  };
  fs.mkdirSync(home);
  if (haveGit) {
    git(home, "init", "-q", "-b", "main");
    git(
      home,
      "remote",
      "add",
      "origin",
      `git@github.com:acme/${HOME_NAME}.git`,
    );
  }
  fs.mkdirSync(path.join(hq, "hosts"), { recursive: true });
  fs.copyFileSync(HOST_FIXTURE, path.join(hq, "hosts", "acme-hel1.yml"));
  writeFleet();
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sibling = (name: string) => path.join(tmp, name);
const lines = (s: string) => s.split("\n");

maybe("repo new: a dry run", () => {
  it("writes nothing, lists every file and prints the fleet change", async () => {
    const before = readFleet();
    const r = await repoNew("my-service");
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("dry run: nothing was written"), r.out);
    for (const f of [
      ".devcontainer/devcontainer.json",
      ".github/workflows/ci.yml",
      ".gitignore",
      "AGENTS.md",
      "CLAUDE.md",
      "README.md",
      "package.json",
      "pnpm-workspace.yaml",
      "orchestrator.config.ts",
      "tsconfig.base.json",
    ])
      assert.ok(r.out.includes(`  ${f}`), r.out);
    assert.ok(
      r.out.includes("+  - url: https://github.com/acme/my-service"),
      r.out,
    );
    assert.ok(r.out.includes("access` copied from acme/team-home"), r.out);
    assert.ok(r.out.includes("--write"), r.out);
    assert.equal(fs.existsSync(sibling("my-service")), false);
    assert.equal(readFleet(), before);
    assert.deepEqual(fs.readdirSync(tmp).sort(), [HOME_NAME]);
  });

  it("--json: the same facts as data, and the exit code of a dry run is 0", async () => {
    const r = await repoNew("my-service", "--json");
    assert.equal(r.code, 0);
    const j = JSON.parse(r.out) as Record<string, unknown> & {
      fleet: Record<string, string>;
    };
    assert.deepEqual(Object.keys(j).sort(), [
      "dir",
      "errors",
      "files",
      "fleet",
      "name",
      "next",
      "ok",
      "status",
      "url",
    ]);
    assertParts(j, {
      ok: true,
      status: "dry-run",
      name: "my-service",
      dir: "../../my-service",
      url: "https://github.com/acme/my-service",
      errors: [],
    });
    assert.equal((j.errors as unknown[]).length, 0);
    assert.ok((j.files as unknown[] | undefined)?.includes("AGENTS.md"));
    assert.deepEqual(Object.keys(j.fleet).sort(), [
      "accessFrom",
      "diff",
      "entry",
      "file",
    ]);
    assertParts(j.fleet, {
      file: "factory.yml",
      accessFrom: "acme/team-home",
    });
    assert.ok(
      j.fleet.diff?.includes("+  - url: https://github.com/acme/my-service"),
      j.fleet.diff,
    );
    assert.ok((j.next as string[]).length > 3);
  });
});

maybe("repo new --write", () => {
  it("creates the sibling folder and the entry; the entry grants nothing and copies the home's access", async () => {
    const r = await repoNew("my-service", "--write", "--ref", SHA);
    assert.equal(r.err, "");
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("wrote ../../my-service (10 files)"), r.out);

    const dir = sibling("my-service");
    for (const f of [
      ".devcontainer/devcontainer.json",
      ".github/workflows/ci.yml",
      "orchestrator.config.ts",
      "AGENTS.md",
      "CLAUDE.md",
    ])
      assert.deepEqual([f, fs.existsSync(path.join(dir, f))], [f, true]);
    // The rendered pipeline carries the pin that was given.
    assert.ok(
      fs
        .readFileSync(path.join(dir, ".github/workflows/ci.yml"), "utf8")
        .includes(`ref: ${SHA}`),
    );
    // It runs no git and makes no repository: the folder is not a checkout.
    assert.equal(fs.existsSync(path.join(dir, ".git")), false);

    const fleet = FleetSchema.parse(yaml.parse(readFleet()));
    assert.equal(fleet.repos.length, 3);
    const added = fleet.repos[2]!;
    assert.equal(added.url, "https://github.com/acme/my-service");
    assert.equal(added.ref, "main");
    assert.equal(added.allow, undefined);
    assert.deepEqual(added.access, fleet.repos[1]!.access);
    assert.deepEqual(added.access.github, { users: ["alice", "bob"] });
  });

  it("the home is not named in the repository's rules: a relative pointer, and CLAUDE.md imports AGENTS.md", async () => {
    await repoNew("my-service", "--write");
    const dir = sibling("my-service");
    const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    assert.ok(
      agents
        .split("\n")
        .slice(0, 4)
        .join("\n")
        .includes(
          "your own copy of the `hq` repository, by default next to this one (`..` then holds both)",
        ),
    );
    assert.ok(agents.includes("HQ"), agents);
    assert.ok(agents.includes("pnpm hq fleet list"), agents);
    // The standard's own rules ride along, as the body.
    assert.ok(agents.includes("## Layout"), agents);
    assert.ok(!agents.includes("# CLAUDE.md"), agents);
    for (const file of filesUnder(dir))
      assert.deepEqual(
        [file, fs.readFileSync(file, "utf8").includes(HOME_NAME)],
        [file, false],
      );
    assert.equal(
      fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"),
      "@AGENTS.md\n",
    );
  });

  it("the written repository passes `standard check --strict` (once its lockfile exists), `doctor --dir` and the fleet's sibling check", async () => {
    await repoNew("my-service", "--write", "--ref", SHA);
    const dir = sibling("my-service");

    // Everything the engine writes is right except the lockfile, which needs the network.
    const first = await runCli(
      env,
      "standard",
      "check",
      "--strict",
      "--dir",
      dir,
      "--json",
    );
    const findings = (JSON.parse(first.out) as { findings: { rule: string }[] })
      .findings;
    assert.deepEqual(
      findings.map((f) => f.rule),
      ["package-manager"],
    );
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    const strict = await runCli(
      env,
      "standard",
      "check",
      "--strict",
      "--dir",
      dir,
    );
    assert.equal(strict.code, 0);
    assert.ok(strict.out.includes("follows the standard"), strict.out);

    const doctor = await runCli(env, "doctor", "--dir", dir);
    assert.ok(!doctor.out.includes("SKEW"), doctor.out);
    assert.equal(doctor.code, 0);

    // The sibling check reads checkouts: the home's own entry from the home, the new one after
    // its first commit (the person's step, which the verb only prints).
    fs.mkdirSync(path.join(home, ".devcontainer"));
    fs.writeFileSync(
      path.join(home, ".devcontainer", "devcontainer.json"),
      HOME_FILE,
    );
    fs.mkdirSync(path.join(tmp, "api", ".devcontainer"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "api", ".devcontainer", "devcontainer.json"),
      HOME_FILE.replaceAll("4000", "4001").replaceAll("home", "api"),
    );
    git(path.join(tmp, "api"), "init", "-q", "-b", "main");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "chore: start the repository");
    const noNetwork = {
      fetch: (() => {
        throw new Error("validate --siblings made a network call");
      }) as unknown as typeof fetch,
    };
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(
      ["validate", path.join(hq, "factory.yml"), "--siblings"],
      {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        env,
        containerDeps: noNetwork as never,
      },
    );
    assert.ok(!err.join("\n").includes("error:"));
    assert.equal(code, 0);
    assert.ok(out.join("\n").includes("acme/my-service@main"));
  });

  for (const profile of ["static-site", "worker", "site-and-worker"])
    it(`--profile ${profile}: its environments config declares the standard and the tree still passes`, async () => {
      const r = await repoNew("edge-app", "--profile", profile, "--write");
      assert.equal(r.code, 0);
      const dir = sibling("edge-app");
      const config = fs.readFileSync(
        path.join(dir, "orchestrator.config.ts"),
        "utf8",
      );
      assert.match(config, /standard: \{\n\s+profile: "repo"/);
      const withWorker = profile !== "static-site";
      assert.equal(
        fs.existsSync(path.join(dir, "worker", "index.mjs")),
        withWorker,
      );
      assert.equal(config.includes('path: "worker"'), withWorker);
      fs.writeFileSync(
        path.join(dir, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n",
      );
      const check = await runCli(
        env,
        "standard",
        "check",
        "--strict",
        "--dir",
        dir,
      );
      assert.equal(check.code, 0);
      assert.ok(check.out.includes("0 to fix"), check.out);
    });

  it("keeps every comment and every byte of the fleet file: the file only grows by the entry", async () => {
    const before = readFleet();
    await repoNew("my-service", "--write");
    const after = readFleet();
    const added = lines(after).filter(
      (l, i, all) => !lines(before).includes(l) || all.indexOf(l) !== i,
    );
    assert.ok(
      added.join("\n").includes("# my-service: started by `hq repo new`"),
    );
    // Remove the inserted block and the original is back, byte for byte.
    const start = after.indexOf("  # my-service: started by");
    const end = after.indexOf("\n\nsync:");
    assert.equal(
      after.slice(0, start).replace(/\n+$/, "\n") + after.slice(end + 1),
      before.replace("\nsync:", "\nsync:"),
    );
    for (const comment of [
      "# The fleet of the team.",
      "# the first service",
      "# this very repository",
      "# the daily convergence",
    ])
      assert.ok(after.includes(comment), after);
    // The diff shows additions only.
    const body = unifiedDiff("factory.yml", before, after).split("\n").slice(3);
    assert.deepEqual(
      body.filter((l) => l.startsWith("-")),
      [],
    );
  });

  it("is idempotent: the same command again changes nothing and says so", async () => {
    await repoNew("my-service", "--write", "--ref", SHA);
    const fleetBefore = readFleet();
    const agentsBefore = fs.readFileSync(
      path.join(sibling("my-service"), "AGENTS.md"),
      "utf8",
    );
    const again = await repoNew("my-service", "--write", "--ref", SHA);
    assert.equal(again.code, 0);
    assert.ok(again.out.includes("nothing to do"), again.out);
    assert.equal(readFleet(), fleetBefore);
    assert.equal(
      fs.readFileSync(path.join(sibling("my-service"), "AGENTS.md"), "utf8"),
      agentsBefore,
    );
    const json = await repoNew("my-service", "--ref", SHA, "--json");
    assertParts(JSON.parse(json.out), {
      ok: true,
      status: "unchanged",
      fleet: null,
    });
    // Files a person added since do not make it a different repository.
    fs.writeFileSync(path.join(sibling("my-service"), "pnpm-lock.yaml"), "x\n");
    assert.ok(
      (await repoNew("my-service", "--write", "--ref", SHA)).out.includes(
        "nothing to do",
      ),
    );
  });

  it("a repository edited since is not rewritten: the same name is refused, nothing changes", async () => {
    await repoNew("my-service", "--write", "--ref", SHA);
    fs.appendFileSync(
      path.join(sibling("my-service"), "AGENTS.md"),
      "\nmine\n",
    );
    const fleetBefore = readFleet();
    const r = await repoNew("my-service", "--write", "--ref", SHA);
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("is already in"), r.err);
    assert.equal(readFleet(), fleetBefore);
    assert.ok(
      fs
        .readFileSync(path.join(sibling("my-service"), "AGENTS.md"), "utf8")
        .includes("mine"),
    );
  });
});

maybe("repo new: refusals", () => {
  it("a name the fleet already has is refused, whoever owns it; nothing is written", async () => {
    const before = readFleet();
    const r = await repoNew("api", "--write");
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("`api` is already in"), r.err);
    assert.ok(r.err.includes("acme/api"), r.err);
    const other = await repoNew("api", "--write", "--owner", "someone-else");
    assert.equal(other.code, 1);
    assert.equal(readFleet(), before);
    assert.equal(fs.existsSync(sibling("api")), false);
  });

  it("a folder that exists and has files is refused; an empty one is used", async () => {
    fs.mkdirSync(sibling("taken"));
    fs.writeFileSync(path.join(sibling("taken"), "notes.txt"), "mine\n");
    const before = readFleet();
    const r = await repoNew("taken", "--write");
    assert.equal(r.code, 1);
    assert.ok(
      r.err.includes("../taken already exists and is not empty"),
      r.err,
    );
    assert.equal(readFleet(), before);
    assert.deepEqual(fs.readdirSync(sibling("taken")), ["notes.txt"]);

    fs.mkdirSync(sibling("blank"));
    const ok = await repoNew("blank", "--write");
    assert.equal(ok.code, 0);
    assert.equal(fs.existsSync(path.join(sibling("blank"), "AGENTS.md")), true);
  });

  it("no origin remote and no --owner is refused with a message asking for --owner", async () => {
    git(home, "remote", "remove", "origin");
    const before = readFleet();
    const r = await repoNew("my-service", "--write");
    assert.equal(r.code, 2);
    assert.ok(r.err.includes("--owner <login>"), r.err);
    assert.equal(readFleet(), before);
    const ok = await repoNew("my-service", "--write", "--owner", "acme");
    assert.equal(ok.code, 0);
    assert.ok(readFleet().includes("url: https://github.com/acme/my-service"));
  });

  it("a command that is wrong is exit 2 and writes nothing", async () => {
    const before = readFleet();
    for (const [argv, why] of [
      [["My_Service"], "is not a repository name"],
      [
        ["x", "--profile", "mobile"],
        "is not one of static-site, worker, site-and-worker",
      ],
      [["x", "--ref", "main"], "is not a commit"],
      [["x", "--owner", "not a login"], "is not a GitHub login"],
      [["x", "--frobnicate"], "takes no --frobnicate"],
      [["x", "y"], "takes one name"],
      [[], "needs the repository's name"],
    ] as const) {
      const r = await repoNew(...argv);
      assert.deepEqual([argv, r.code], [argv, 2]);
      assert.ok(r.err.includes(why), r.err);
    }
    assert.equal(readFleet(), before);
    assert.deepEqual(fs.readdirSync(tmp).sort(), [HOME_NAME]);
  });

  it("with no fleet file it says how to make one", async () => {
    fs.rmSync(path.join(hq, "factory.yml"));
    const r = await repoNew("my-service");
    assert.equal(r.code, 2);
    assert.ok(r.err.includes("not an HQ yet"), r.err);
  });

  it("a fleet the schema refuses is reported, not edited", async () => {
    writeFleet("version: 1\nrepos: not-a-list\n");
    const r = await repoNew("my-service", "--write");
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("invalid"), r.err);
    assert.equal(fs.existsSync(sibling("my-service")), false);
  });
});

describe("repo new: the fleet entry's place", () => {
  it("copies the first entry's access when the home is not listed", async () => {
    writeFleet(FLEET.replace(/ {2}# the home itself[\s\S]*?\n\n/, ""));
    const r = await repoNew("my-service", "--json");
    assertParts(JSON.parse(r.out), {
      fleet: { accessFrom: "acme/api" },
    });
  });

  it("entries written without blank lines between them stay that way", async () => {
    writeFleet(
      "version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n  - url: https://github.com/acme/api\n    ref: main\n    access:\n      github:\n        org: acme\n",
    );
    await repoNew("my-service", "--write");
    assert.equal(
      readFleet(),
      "version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n  - url: https://github.com/acme/api\n    ref: main\n    access:\n      github:\n        org: acme\n" +
        "  # my-service: started by `hq repo new`. It grants nothing yet (no `allow`):\n" +
        "  # add one only for what its dev-container file may ask of the host.\n" +
        "  - url: https://github.com/acme/my-service\n    ref: main\n    access:\n      github:\n        org: acme\n",
    );
  });

  it("a fleet whose repos are not a block list is refused with the entry to add by hand", async () => {
    writeFleet(
      "version: 1\nhost: ./hosts/acme-hel1.yml\nrepos: [{ url: https://github.com/acme/api, ref: main, access: { github: { org: acme } } }]\n",
    );
    const r = await repoNew("my-service", "--write");
    assert.equal(r.code, 1);
    assert.ok(r.err.includes("add the entry by hand"), r.err);
    assert.equal(fs.existsSync(sibling("my-service")), false);
  });
});
