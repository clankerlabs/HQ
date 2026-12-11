import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as yaml from "yaml";
import { run, type Io } from "../src/cli.js";
import { unifiedDiff } from "../src/repo-new.js";
import { FleetSchema } from "../src/schema/fleet.js";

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
  __dirname,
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

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
  if (r.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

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

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (s) => out.push(s), err: (s) => err.push(s), env };
  const code = await run(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** `repo new` in the repository (the fleet path is absolute, so the cwd does not matter). */
const repoNew = (...argv: string[]) =>
  cli("repo", "new", ...argv, "--fleet", path.join(hq, "factory.yml"));

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "repo-new-")));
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
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("dry run: nothing was written");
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
      expect(r.out).toContain(`  ${f}`);
    expect(r.out).toContain("+  - url: https://github.com/acme/my-service");
    expect(r.out).toContain("access` copied from acme/team-home");
    expect(r.out).toContain("--write");
    expect(fs.existsSync(sibling("my-service"))).toBe(false);
    expect(readFleet()).toBe(before);
    expect(fs.readdirSync(tmp).sort()).toEqual([HOME_NAME]);
  });

  it("--json: the same facts as data, and the exit code of a dry run is 0", async () => {
    const r = await repoNew("my-service", "--json");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as Record<string, unknown> & {
      fleet: Record<string, string>;
    };
    expect(Object.keys(j).sort()).toEqual([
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
    expect(j).toMatchObject({
      ok: true,
      status: "dry-run",
      name: "my-service",
      dir: "../../my-service",
      url: "https://github.com/acme/my-service",
      errors: [],
    });
    expect(j.files).toContain("AGENTS.md");
    expect(Object.keys(j.fleet).sort()).toEqual([
      "accessFrom",
      "diff",
      "entry",
      "file",
    ]);
    expect(j.fleet).toMatchObject({
      file: "factory.yml",
      accessFrom: "acme/team-home",
    });
    expect(j.fleet.diff).toContain(
      "+  - url: https://github.com/acme/my-service",
    );
    expect((j.next as string[]).length).toBeGreaterThan(3);
  });
});

maybe("repo new --write", () => {
  it("creates the sibling folder and the entry; the entry grants nothing and copies the home's access", async () => {
    const r = await repoNew("my-service", "--write", "--ref", SHA);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("wrote ../../my-service (10 files)");

    const dir = sibling("my-service");
    for (const f of [
      ".devcontainer/devcontainer.json",
      ".github/workflows/ci.yml",
      "orchestrator.config.ts",
      "AGENTS.md",
      "CLAUDE.md",
    ])
      expect([f, fs.existsSync(path.join(dir, f))]).toEqual([f, true]);
    // The rendered pipeline carries the pin that was given.
    expect(
      fs.readFileSync(path.join(dir, ".github/workflows/ci.yml"), "utf8"),
    ).toContain(`ref: ${SHA}`);
    // It runs no git and makes no repository: the folder is not a checkout.
    expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);

    const fleet = FleetSchema.parse(yaml.parse(readFleet()));
    expect(fleet.repos).toHaveLength(3);
    const added = fleet.repos[2]!;
    expect(added.url).toBe("https://github.com/acme/my-service");
    expect(added.ref).toBe("main");
    expect(added.allow).toBeUndefined();
    expect(added.access).toEqual(fleet.repos[1]!.access);
    expect(added.access.github).toEqual({ users: ["alice", "bob"] });
  });

  it("the home is not named in the repository's rules: a relative pointer, and CLAUDE.md imports AGENTS.md", async () => {
    await repoNew("my-service", "--write");
    const dir = sibling("my-service");
    const agents = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8");
    expect(agents.split("\n").slice(0, 4).join("\n")).toContain(
      "your own copy of the `hq` repository, by default next to this one (`..` then holds both)",
    );
    expect(agents).toContain("HQ");
    expect(agents).toContain("pnpm hq fleet list");
    // The standard's own rules ride along, as the body.
    expect(agents).toContain("## Layout");
    expect(agents).not.toContain("# CLAUDE.md");
    for (const file of fs
      .readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath, e.name)))
      expect([file, fs.readFileSync(file, "utf8").includes(HOME_NAME)]).toEqual(
        [file, false],
      );
    expect(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8")).toBe(
      "@AGENTS.md\n",
    );
  });

  it("the written repository passes `standard check --strict` (once its lockfile exists), `doctor --dir` and the fleet's sibling check", async () => {
    await repoNew("my-service", "--write", "--ref", SHA);
    const dir = sibling("my-service");

    // Everything the engine writes is right except the lockfile, which needs the network.
    const first = await cli(
      "standard",
      "check",
      "--strict",
      "--dir",
      dir,
      "--json",
    );
    const findings = (JSON.parse(first.out) as { findings: { rule: string }[] })
      .findings;
    expect(findings.map((f) => f.rule)).toEqual(["package-manager"]);
    fs.writeFileSync(
      path.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    const strict = await cli("standard", "check", "--strict", "--dir", dir);
    expect([strict.code, strict.out]).toEqual([
      0,
      expect.stringContaining("follows the standard"),
    ]);

    const doctor = await cli("doctor", "--dir", dir);
    expect(doctor.out).not.toContain("SKEW");
    expect(doctor.code).toBe(0);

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
    expect(err.join("\n")).not.toContain("error:");
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("acme/my-service@main");
  });

  it.each(["static-site", "worker", "site-and-worker"])(
    "--profile %s: its environments config declares the standard and the tree still passes",
    async (profile) => {
      const r = await repoNew("edge-app", "--profile", profile, "--write");
      expect(r.code).toBe(0);
      const dir = sibling("edge-app");
      const config = fs.readFileSync(
        path.join(dir, "orchestrator.config.ts"),
        "utf8",
      );
      expect(config).toMatch(/standard: \{\n\s+profile: "repo"/);
      const withWorker = profile !== "static-site";
      expect(fs.existsSync(path.join(dir, "worker", "index.mjs"))).toBe(
        withWorker,
      );
      expect(config.includes('path: "worker"')).toBe(withWorker);
      fs.writeFileSync(
        path.join(dir, "pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n",
      );
      const check = await cli("standard", "check", "--strict", "--dir", dir);
      expect([check.code, check.out]).toEqual([
        0,
        expect.stringContaining("0 to fix"),
      ]);
    },
  );

  it("keeps every comment and every byte of the fleet file: the file only grows by the entry", async () => {
    const before = readFleet();
    await repoNew("my-service", "--write");
    const after = readFleet();
    const added = lines(after).filter(
      (l, i, all) => !lines(before).includes(l) || all.indexOf(l) !== i,
    );
    expect(added.join("\n")).toContain(
      "# my-service: started by `orchestrator repo new`",
    );
    // Remove the inserted block and the original is back, byte for byte.
    const start = after.indexOf("  # my-service: started by");
    const end = after.indexOf("\n\nsync:");
    expect(
      after.slice(0, start).replace(/\n+$/, "\n") + after.slice(end + 1),
    ).toBe(before.replace("\nsync:", "\nsync:"));
    for (const comment of [
      "# The fleet of the team.",
      "# the first service",
      "# this very repository",
      "# the daily convergence",
    ])
      expect(after).toContain(comment);
    // The diff shows additions only.
    const body = unifiedDiff("factory.yml", before, after).split("\n").slice(3);
    expect(body.filter((l) => l.startsWith("-"))).toEqual([]);
  });

  it("is idempotent: the same command again changes nothing and says so", async () => {
    await repoNew("my-service", "--write", "--ref", SHA);
    const fleetBefore = readFleet();
    const agentsBefore = fs.readFileSync(
      path.join(sibling("my-service"), "AGENTS.md"),
      "utf8",
    );
    const again = await repoNew("my-service", "--write", "--ref", SHA);
    expect(again.code).toBe(0);
    expect(again.out).toContain("nothing to do");
    expect(readFleet()).toBe(fleetBefore);
    expect(
      fs.readFileSync(path.join(sibling("my-service"), "AGENTS.md"), "utf8"),
    ).toBe(agentsBefore);
    const json = await repoNew("my-service", "--ref", SHA, "--json");
    expect(JSON.parse(json.out)).toMatchObject({
      ok: true,
      status: "unchanged",
      fleet: null,
    });
    // Files a person added since do not make it a different repository.
    fs.writeFileSync(path.join(sibling("my-service"), "pnpm-lock.yaml"), "x\n");
    expect(
      (await repoNew("my-service", "--write", "--ref", SHA)).out,
    ).toContain("nothing to do");
  });

  it("a repository edited since is not rewritten: the same name is refused, nothing changes", async () => {
    await repoNew("my-service", "--write", "--ref", SHA);
    fs.appendFileSync(
      path.join(sibling("my-service"), "AGENTS.md"),
      "\nmine\n",
    );
    const fleetBefore = readFleet();
    const r = await repoNew("my-service", "--write", "--ref", SHA);
    expect(r.code).toBe(1);
    expect(r.err).toContain("is already in");
    expect(readFleet()).toBe(fleetBefore);
    expect(
      fs.readFileSync(path.join(sibling("my-service"), "AGENTS.md"), "utf8"),
    ).toContain("mine");
  });
});

maybe("repo new: refusals", () => {
  it("a name the fleet already has is refused, whoever owns it; nothing is written", async () => {
    const before = readFleet();
    const r = await repoNew("api", "--write");
    expect(r.code).toBe(1);
    expect(r.err).toContain("`api` is already in");
    expect(r.err).toContain("acme/api");
    const other = await repoNew("api", "--write", "--owner", "someone-else");
    expect(other.code).toBe(1);
    expect(readFleet()).toBe(before);
    expect(fs.existsSync(sibling("api"))).toBe(false);
  });

  it("a folder that exists and has files is refused; an empty one is used", async () => {
    fs.mkdirSync(sibling("taken"));
    fs.writeFileSync(path.join(sibling("taken"), "notes.txt"), "mine\n");
    const before = readFleet();
    const r = await repoNew("taken", "--write");
    expect(r.code).toBe(1);
    expect(r.err).toContain("../taken already exists and is not empty");
    expect(readFleet()).toBe(before);
    expect(fs.readdirSync(sibling("taken"))).toEqual(["notes.txt"]);

    fs.mkdirSync(sibling("blank"));
    const ok = await repoNew("blank", "--write");
    expect(ok.code).toBe(0);
    expect(fs.existsSync(path.join(sibling("blank"), "AGENTS.md"))).toBe(true);
  });

  it("no origin remote and no --owner is refused with a message asking for --owner", async () => {
    git(home, "remote", "remove", "origin");
    const before = readFleet();
    const r = await repoNew("my-service", "--write");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--owner <login>");
    expect(readFleet()).toBe(before);
    const ok = await repoNew("my-service", "--write", "--owner", "acme");
    expect(ok.code).toBe(0);
    expect(readFleet()).toContain("url: https://github.com/acme/my-service");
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
      expect([argv, r.code]).toEqual([argv, 2]);
      expect(r.err).toContain(why);
    }
    expect(readFleet()).toBe(before);
    expect(fs.readdirSync(tmp).sort()).toEqual([HOME_NAME]);
  });

  it("with no fleet file it says how to make one", async () => {
    fs.rmSync(path.join(hq, "factory.yml"));
    const r = await repoNew("my-service");
    expect(r.code).toBe(2);
    expect(r.err).toContain("not an HQ yet");
  });

  it("a fleet the schema refuses is reported, not edited", async () => {
    writeFleet("version: 1\nrepos: not-a-list\n");
    const r = await repoNew("my-service", "--write");
    expect(r.code).toBe(1);
    expect(r.err).toContain("invalid");
    expect(fs.existsSync(sibling("my-service"))).toBe(false);
  });
});

describe("repo new: the fleet entry's place", () => {
  it("copies the first entry's access when the home is not listed", async () => {
    writeFleet(FLEET.replace(/ {2}# the home itself[\s\S]*?\n\n/, ""));
    const r = await repoNew("my-service", "--json");
    expect(JSON.parse(r.out)).toMatchObject({
      fleet: { accessFrom: "acme/api" },
    });
  });

  it("entries written without blank lines between them stay that way", async () => {
    writeFleet(
      "version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n  - url: https://github.com/acme/api\n    ref: main\n    access:\n      github:\n        org: acme\n",
    );
    await repoNew("my-service", "--write");
    expect(readFleet()).toBe(
      "version: 1\nhost: ./hosts/acme-hel1.yml\nrepos:\n  - url: https://github.com/acme/api\n    ref: main\n    access:\n      github:\n        org: acme\n" +
        "  # my-service: started by `orchestrator repo new`. It grants nothing yet (no `allow`):\n" +
        "  # add one only for what its dev-container file may ask of the host.\n" +
        "  - url: https://github.com/acme/my-service\n    ref: main\n    access:\n      github:\n        org: acme\n",
    );
  });

  it("a fleet whose repos are not a block list is refused with the entry to add by hand", async () => {
    writeFleet(
      "version: 1\nhost: ./hosts/acme-hel1.yml\nrepos: [{ url: https://github.com/acme/api, ref: main, access: { github: { org: acme } } }]\n",
    );
    const r = await repoNew("my-service", "--write");
    expect(r.code).toBe(1);
    expect(r.err).toContain("add the entry by hand");
    expect(fs.existsSync(sibling("my-service"))).toBe(false);
  });
});
