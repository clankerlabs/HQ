import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { run, type Io } from "../src/cli.ts";
import { FLEET_DIR, FLEET_FILE } from "../src/fleet/fleet-file.ts";
import { replicaRoot } from "../src/replica/replica.ts";
import { initFleet, renderInitFleet } from "../src/init/init-fleet.ts";
import { HQ_RULE_ID } from "../src/schema/standard.ts";
import { checkStandard } from "../src/standard/check.ts";
import {
  checkHq,
  hqOnlyStandard,
  isHq,
  loadHqSet,
  pointerText,
  skillFrontmatter,
  syncHq,
} from "../src/standard/hq.ts";
import { STANDARDS_DIR, loadStandard } from "../src/standard/load.ts";
import { checkStandardRemote } from "../src/standard/remote.ts";
import { standardRun } from "../src/standard/run.ts";
import { standardSync } from "../src/standard/sync.ts";

/**
 * The HQ add-on (`standard/hq.ts`, `standards/hq/hq.json`): the `.hq/` folder of a repository
 * holds the fleet file and carries the rules file and the skills agents read. Real folders in
 * a temp dir; the default skills are the engine checkout's own (`.agents/skills`), the one
 * copy there is.
 */
const set = loadHqSet();
const ENGINE = replicaRoot();

const tmp = () => tempDir("home-");
const write = (dir: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const read = (dir: string, rel: string) =>
  fs.readFileSync(path.join(dir, rel), "utf8");

/** A repository with an HQ: `<repo>/.hq/factory.yml`, and nothing else yet. Returns the HQ folder. */
function bareHq(): string {
  const dir = path.join(tmp(), FLEET_DIR);
  write(dir, FLEET_FILE, "version: 1\n");
  return dir;
}

/** A complete HQ: the fleet file, then everything `syncHq` lays down. Returns the `.hq/` folder. */
function hq(): string {
  const dir = bareHq();
  syncHq({ dir, write: true });
  return dir;
}

/** The repository that holds an HQ folder. */
const repoOf = (hqDir: string) => path.dirname(hqDir);

/** Make the repository a git work tree, as every real one is. */
function gitInit(repo: string): void {
  execFileSync("git", ["init", "-q", repo]);
}

/** A skill of the repository's own, in the common shape. */
const skill = (name: string, body = "\n# A skill\n\n1. Do it.\n") =>
  `---\nname: ${name}\ndescription: Use when the thing needs doing.\n---\n${body}`;

const messages = (dir: string) => checkHq({ dir }).map((f) => f.message);

describe("the HQ set", () => {
  it("is data the engine ships: templates exist, and every default skill is in the engine checkout", () => {
    for (const f of set.files)
      assert.equal(fs.existsSync(path.join(STANDARDS_DIR, f.template)), true);
    // The copy ships two skills (how to set a host up, how to add a skill); the others are this repository's own.
    assert.deepEqual(set.skills.defaults, ["setup", "write-skill"]);
    assert.equal(new Set(set.skills.defaults).size, set.skills.defaults.length);
    for (const name of set.skills.defaults) {
      const file = path.join(ENGINE, set.skills.dir, name, set.skills.file);
      assert.deepEqual([name, fs.existsSync(file)], [name, true]);
      const fm = skillFrontmatter(fs.readFileSync(file, "utf8"));
      assert.equal(fm?.name, name);
      assert.deepEqual(Object.keys(fm ?? {}).sort(), ["description", "name"]);
    }
    for (const m of set.managed)
      assert.equal(fs.existsSync(path.join(ENGINE, m.path)), true);
  });

  it("an HQ holds one rules file: no second rules file, no link, no settings files", () => {
    assert.deepEqual(
      set.files.map((f) => f.path),
      ["AGENTS.md"],
    );
    assert.equal(set.rules.path, "AGENTS.md");
    assert.deepEqual(
      set.managed.map((m) => m.path),
      [".agents/worker.md"],
    );
    assert.ok(!("links" in set));
    assert.ok(!("imports" in set));
  });

  it("there is no second copy of a skill under the engine package", () => {
    const under = (dir: string): string[] =>
      fs
        .readdirSync(dir, { withFileTypes: true })
        .flatMap((e) =>
          e.isDirectory()
            ? under(path.join(dir, e.name))
            : [path.join(dir, e.name)],
        );
    assert.deepEqual(
      under(path.join(STANDARDS_DIR, "hq")).filter((f) =>
        f.endsWith(set.skills.file),
      ),
      [],
    );
  });

  it("the templates pass the rule they are checked by", () => {
    const rules = fs.readFileSync(
      path.join(
        STANDARDS_DIR,
        set.files.find((f) => f.path === set.rules.path)!.template,
      ),
      "utf8",
    );
    for (const p of set.rules.pointers)
      assert.ok(rules.includes(pointerText(p.text)), rules);
  });
});

describe("hq-skills: what an HQ is held to", () => {
  it("an HQ laid down by sync passes, with a skill of its own beside the default ones", () => {
    const dir = hq();
    write(dir, ".agents/skills/release-notes/SKILL.md", skill("release-notes"));
    assert.deepEqual(checkHq({ dir }), []);
    assert.equal(isHq(dir), true);
  });

  it("a pointer line missing from the rules file is named by its command or path", () => {
    const dir = hq();
    write(
      dir,
      "AGENTS.md",
      read(dir, "AGENTS.md").replace("pnpm hq fleet list", "a command"),
    );
    const found = checkHq({ dir });
    assert.deepEqual(
      found.map((f) => [f.rule, f.path, f.severity]),
      [[HQ_RULE_ID, "AGENTS.md", "error"]],
    );
    assert.ok(found[0]!.message.includes("`pnpm hq fleet list`"));
    // The words around a pointer are the repository's own: only the commands and paths count.
    write(
      dir,
      "AGENTS.md",
      set.rules.pointers.map((p) => `- ${pointerText(p.text)}`).join("\n"),
    );
    assert.deepEqual(checkHq({ dir }), []);
    fs.rmSync(path.join(dir, "AGENTS.md"));
    assert.ok(messages(dir).join("\n").includes("the HQ has no AGENTS.md"));
  });

  it("a skill's name is its folder's, it has a description, and nothing else is in its frontmatter", () => {
    const dir = hq();
    const file = ".agents/skills/my-skill/SKILL.md";
    write(dir, file, skill("other-name"));
    const got = messages(dir);
    assert.equal(got.length, 1);
    assert.ok(
      got[0]!.includes(
        "names the skill `other-name`; its folder is `my-skill`",
      ),
      got[0]!,
    );
    write(dir, file, "---\nname: my-skill\n---\n\n# x\n");
    const got2 = messages(dir);
    assert.equal(got2.length, 1);
    assert.ok(got2[0]!.includes("has no description"), got2[0]!);
    // A skill written elsewhere says who wrote it and under what terms: that changes nothing a tool does.
    write(
      dir,
      file,
      "---\nname: my-skill\ndescription: Use it.\nlicense: MIT\nmetadata:\n  author: someone\n---\n",
    );
    assert.deepEqual(messages(dir), []);
    write(
      dir,
      file,
      "---\nname: my-skill\ndescription: Use it.\nallowed-tools: Bash\n---\n",
    );
    const got3 = messages(dir);
    assert.equal(got3.length, 1);
    assert.ok(
      got3[0]!.includes("only some tools read: allowed-tools"),
      got3[0]!,
    );
    write(dir, file, "# No frontmatter\n");
    const got4 = messages(dir);
    assert.equal(got4.length, 1);
    assert.ok(
      got4[0]!.includes("does not start with a frontmatter block"),
      got4[0]!,
    );
    fs.rmSync(path.join(dir, file));
    assert.deepEqual(messages(dir), [
      ".agents/skills/my-skill has no SKILL.md",
    ]);
    // A folder name that is not lowercase words joined by dashes is refused even when it matches.
    fs.rmSync(path.join(dir, ".agents/skills/my-skill"), { recursive: true });
    write(dir, ".agents/skills/My_Skill/SKILL.md", skill("My_Skill"));
    assert.equal(messages(dir).length, 1);
    // A file beside the skill folders (an index, an owner table) is not a skill.
    fs.rmSync(path.join(dir, ".agents/skills/My_Skill"), { recursive: true });
    write(dir, ".agents/skills/owners.json", "{}");
    assert.deepEqual(checkHq({ dir }), []);
  });

  it("a skill is at most the set's number of lines", () => {
    const dir = hq();
    const file = ".agents/skills/long-one/SKILL.md";
    const head = skill("long-one", "").split("\n").length - 1;
    const lines = (n: number) =>
      skill("long-one", Array.from({ length: n }, () => "line\n").join(""));
    write(dir, file, lines(set.skills.maxLines - head));
    assert.deepEqual(checkHq({ dir }), []);
    write(dir, file, lines(set.skills.maxLines - head + 1));
    assert.deepEqual(messages(dir), [
      `${file} is ${set.skills.maxLines + 1} lines; a skill is at most ${set.skills.maxLines}`,
    ]);
  });

  it("a default skill or the worker rules that drifted from the engine's copy is reported; an absent one is not", () => {
    const one = set.skills.defaults[0]!;
    const dir = hq();
    fs.appendFileSync(
      path.join(dir, set.skills.dir, one, set.skills.file),
      "\nA local edit.\n",
    );
    fs.appendFileSync(path.join(dir, ".agents/worker.md"), "\nAnother.\n");
    const found = checkHq({ dir });
    assert.deepEqual(
      found.map((f) => f.path),
      [`${set.skills.dir}/${one}`, ".agents/worker.md"],
    );
    assert.ok(found[0]!.message.includes("is not the engine's copy"));
    assert.ok(found[0]!.fix.includes("standard sync --write"));
    // Absent: nobody is made to carry a skill (sync offers it again).
    const without = hq();
    fs.rmSync(path.join(without, set.skills.dir, one), { recursive: true });
    fs.rmSync(path.join(without, ".agents/worker.md"));
    assert.deepEqual(checkHq({ dir: without }), []);
  });

  it("a script a default skill ships is part of it, even when no real default ships one", () => {
    // A fixture engine: the real defaults plus one script in the first, so the rule is held
    // without relying on a skill of this repository that happens to carry a script.
    const engine = tmp();
    const one = set.skills.defaults[0]!;
    for (const name of set.skills.defaults)
      fs.cpSync(
        path.join(ENGINE, set.skills.dir, name),
        path.join(engine, set.skills.dir, name),
        { recursive: true },
      );
    fs.cpSync(
      path.join(ENGINE, ".agents/worker.md"),
      path.join(engine, ".agents/worker.md"),
    );
    write(engine, `${set.skills.dir}/${one}/scripts/run.mjs`, "// run\n");
    const dir = bareHq();
    syncHq({ dir, write: true, engineRoot: engine });
    assert.equal(
      read(dir, `${set.skills.dir}/${one}/scripts/run.mjs`),
      "// run\n",
    );
    assert.deepEqual(checkHq({ dir, engineRoot: engine }), []);
    fs.rmSync(path.join(dir, set.skills.dir, one, "scripts/run.mjs"));
    assert.deepEqual(
      checkHq({ dir, engineRoot: engine }).map((f) => f.path),
      [`${set.skills.dir}/${one}`],
    );
    // Edited, it is the engine's bytes no longer.
    write(dir, `${set.skills.dir}/${one}/scripts/run.mjs`, "// edited\n");
    assert.deepEqual(
      checkHq({ dir, engineRoot: engine }).map((f) => f.path),
      [`${set.skills.dir}/${one}`],
    );
  });

  it("the engine checkout is its own source: nothing to compare its skills with", () => {
    const stray = checkHq({ dir: path.join(ENGINE, FLEET_DIR) }).filter((f) =>
      f.message.includes("is not the engine's copy"),
    );
    assert.deepEqual(stray, []);
  });
});

describe("standard check on an HQ", () => {
  const std = loadStandard("repo");

  it("runs the HQ rule on top of the declared profile, and only where the fleet file is", () => {
    const dir = hq();
    const repo = repoOf(dir);
    fs.rmSync(path.join(dir, "AGENTS.md"));
    const rules = (d: string, more: object = {}) =>
      checkStandard({ dir: d, standard: std, ...more }).findings.map(
        (f) => f.rule,
      );
    assert.ok(rules(repo).includes(HQ_RULE_ID));
    assert.ok(!rules(repo, { hq: false }).includes(HQ_RULE_ID));
    // Pointed at the `.hq/` folder itself, the rule is the same.
    assert.ok(rules(dir).includes(HQ_RULE_ID));
    fs.rmSync(path.join(dir, FLEET_FILE));
    assert.ok(!rules(repo).includes(HQ_RULE_ID));
  });

  it("a finding is exempted like any other, by path and rule, with a reason", () => {
    const dir = hq();
    fs.rmSync(path.join(dir, "AGENTS.md"));
    const report = checkStandard({
      dir: repoOf(dir),
      standard: hqOnlyStandard(),
      exempt: [{ path: "AGENTS.md", rule: HQ_RULE_ID, reason: "moving" }],
    });
    assert.deepEqual(report.findings, []);
    assert.deepEqual(
      report.exempted.map((f) => [f.rule, f.reason]),
      [[HQ_RULE_ID, "moving"]],
    );
  });

  it("an HQ that declares no profile is judged by the HQ rule alone; a folder that is neither still needs a profile", async () => {
    const dir = hq();
    write(dir, "hosts/acme.yml", "id: acme\n");
    write(
      repoOf(dir),
      "notes/readme.txt",
      "any folder: no layout is declared\n",
    );
    const report = await standardRun({ dir: repoOf(dir) });
    assert.equal(report.standard.id, "hq");
    assert.deepEqual(report.findings, []);
    await assert.rejects(standardRun({ dir: tmp() }), {
      message: /no standard to use/,
    });
  });

  it("the CLI: exit 0 on a complete HQ, 1 with the finding once a pointer is gone", async () => {
    const cli = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const io: Io = {
        out: (s) => out.push(s),
        err: (s) => err.push(s),
        env: {},
      };
      return { code: await run(args, io), out: out.join("\n"), err };
    };
    const dir = hq();
    const repo = repoOf(dir);
    assert.equal((await cli(["standard", "check", "--dir", repo])).code, 0);
    write(dir, "AGENTS.md", "# Rules\n");
    const r = await cli(["standard", "check", "--dir", repo]);
    assert.equal(r.code, 1);
    assert.ok(r.out.includes(`[${HQ_RULE_ID}]`), r.out);
    // Findings are named from the `.hq/` folder.
    assert.ok(r.out.includes("AGENTS.md"), r.out);
  });

  it("a fleet entry read as a listing is not judged by it: a listing holds no skill bytes", async () => {
    const report = await checkStandardRemote({
      tree: {
        paths: [`${FLEET_DIR}/${FLEET_FILE}`, "AGENTS.md", "package.json"],
        truncated: false,
      },
      standard: std,
      read: async () => undefined,
    });
    assert.ok(!report.findings.map((f) => f.rule).includes(HQ_RULE_ID));
  });
});

describe("the repository's own rules file", () => {
  const pointer = ".hq/AGENTS.md";

  it("a repository with neither CLAUDE.md nor AGENTS.md gets an AGENTS.md once, naming the HQ's", () => {
    const dir = bareHq();
    const repo = repoOf(dir);
    gitInit(repo);
    assert.ok(
      checkHq({ dir })
        .map((f) => f.path)
        .includes("AGENTS.md"),
    );
    const r = syncHq({ dir, write: true });
    assert.ok(r.created.includes("AGENTS.md (at the repository's root)"));
    assert.ok(read(repo, "AGENTS.md").includes(`\`${pointer}\``));
    assert.deepEqual(r.next, []);
    assert.deepEqual(checkHq({ dir }), []);
    // Once: a second run keeps it.
    const again = syncHq({ dir, write: true });
    assert.deepEqual(again.created, []);
    assert.deepEqual(again.next, []);
  });

  it("a rules file the repository has is never edited: the line to add is said, and the check holds it", () => {
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      const dir = bareHq();
      const repo = repoOf(dir);
      gitInit(repo);
      write(repo, name, "# Ours\n");
      const r = syncHq({ dir, write: true });
      assert.ok(!r.created.includes("AGENTS.md (at the repository's root)"));
      assert.equal(read(repo, name), "# Ours\n");
      assert.equal(
        fs.existsSync(path.join(repo, "AGENTS.md")),
        name === "AGENTS.md",
      );
      assert.equal(r.next.length, 1);
      assert.ok(r.next[0]!.includes(`names \`${pointer}\``), r.next[0]!);
      assert.ok(r.next[0]?.includes(`add a line to ${name}`));
      const found = checkHq({ dir });
      assert.deepEqual(
        found.map((f) => [f.rule, f.path]),
        [[HQ_RULE_ID, name]],
      );
      // Once the line is there, there is nothing left.
      write(repo, name, `# Ours\n\nSee ${pointer}.\n`);
      assert.deepEqual(checkHq({ dir }), []);
      assert.deepEqual(syncHq({ dir, write: true }).next, []);
    }
  });

  it("CLAUDE.md is the file named when both exist: Claude Code reads AGENTS.md only without one", () => {
    const dir = hq();
    const repo = repoOf(dir);
    gitInit(repo);
    write(repo, "CLAUDE.md", "# Ours\n");
    write(repo, "AGENTS.md", "# Ours too\n");
    assert.deepEqual(
      checkHq({ dir }).map((f) => f.path),
      ["CLAUDE.md"],
    );
  });

  it("agentFiles: none writes and checks no agent file", () => {
    const dir = path.join(tmp(), FLEET_DIR);
    write(dir, FLEET_FILE, "version: 1\nagentFiles: none\n");
    gitInit(repoOf(dir));
    const r = syncHq({ dir, write: true });
    assert.deepEqual(r, { created: [], kept: [], refreshed: [], next: [] });
    assert.deepEqual(fs.readdirSync(dir), [FLEET_FILE]);
    assert.equal(fs.existsSync(path.join(repoOf(dir), "AGENTS.md")), false);
    assert.deepEqual(checkHq({ dir }), []);
  });
});

describe("standard sync on an HQ", () => {
  it("an empty HQ gets everything; a second run writes nothing", () => {
    const dir = bareHq();
    const repo = repoOf(dir);
    const opts = { dir: repo, standard: hqOnlyStandard(), write: true };
    const first = standardSync(opts);
    assert.deepEqual(first.created, [
      ...set.files.map((f) => f.path),
      ...set.skills.defaults.map((n) => `${set.skills.dir}/${n}`),
      ...set.managed.map((m) => m.path),
    ]);
    assert.deepEqual(first.refreshed, []);
    // Everything is inside the `.hq/` folder: the repository's root is not touched.
    assert.deepEqual(fs.readdirSync(repo), [FLEET_DIR]);
    assert.equal(fs.existsSync(path.join(dir, ".claude")), false);
    assert.equal(fs.existsSync(path.join(dir, "CLAUDE.md")), false);
    assert.deepEqual(checkHq({ dir }), []);
    const second = standardSync(opts);
    assert.deepEqual(second.created, []);
    assert.deepEqual(second.refreshed, []);
    assert.deepEqual(
      second.kept,
      set.files.map((f) => f.path),
    );
  });

  it("a dry run says what it would write and writes nothing", () => {
    const dir = bareHq();
    const r = standardSync({
      dir: repoOf(dir),
      standard: hqOnlyStandard(),
      write: false,
    });
    assert.ok(r.created.includes("AGENTS.md"));
    assert.ok(r.created.includes(`${set.skills.dir}/setup`));
    assert.deepEqual(fs.readdirSync(dir), [FLEET_FILE]);
  });

  it("`--dir .hq` itself is the same HQ", () => {
    const dir = bareHq();
    const r = standardSync({
      dir,
      standard: hqOnlyStandard(),
      write: true,
    });
    assert.ok(r.created.includes("AGENTS.md"));
    assert.deepEqual(checkHq({ dir }), []);
  });

  it("never overwrites a file the HQ starts with; refreshes an engine-owned one that differs", () => {
    const dir = hq();
    write(dir, "AGENTS.md", "# Ours\n");
    const drifted = path.join(dir, set.skills.dir, "write-skill/SKILL.md");
    fs.writeFileSync(drifted, "// edited\n");
    fs.rmSync(path.join(dir, ".agents/worker.md"));
    const r = standardSync({
      dir: repoOf(dir),
      standard: hqOnlyStandard(),
      write: true,
    });
    assert.equal(read(dir, "AGENTS.md"), "# Ours\n");
    assert.deepEqual(r.refreshed, [`${set.skills.dir}/write-skill/SKILL.md`]);
    assert.deepEqual(r.created, [".agents/worker.md"]);
    assert.equal(
      fs.readFileSync(drifted, "utf8"),
      fs.readFileSync(
        path.join(ENGINE, set.skills.dir, "write-skill/SKILL.md"),
        "utf8",
      ),
    );
  });

  it("with a layout profile, the repository's own files and the HQ's stay apart", () => {
    const dir = bareHq();
    const repo = repoOf(dir);
    const r = standardSync({
      dir: repo,
      standard: loadStandard("repo"),
      name: "acme",
      write: true,
    });
    assert.ok(r.created.includes("package.json"));
    // The profile's CLAUDE.md is the repository's own; the HQ's rules are in `.hq/AGENTS.md`.
    assert.equal(r.created.filter((f) => f === "CLAUDE.md").length, 1);
    assert.notEqual(read(repo, "CLAUDE.md"), "@AGENTS.md\n");
    assert.equal(fs.existsSync(path.join(dir, "AGENTS.md")), true);
    // Without the HQ the profile writes its own, and nothing of the HQ's.
    const plain = tmp();
    const p = standardSync({
      dir: plain,
      standard: loadStandard("repo"),
      name: "acme",
      write: true,
    });
    assert.ok(!p.created.includes("AGENTS.md"));
    assert.equal(fs.existsSync(path.join(plain, FLEET_DIR)), false);
  });

  it("a folder at the old link's name is not the engine's business", () => {
    const dir = bareHq();
    write(dir, ".claude/skills/mine/SKILL.md", skill("mine"));
    const r = syncHq({ dir, write: true });
    assert.ok(!r.created.includes(".claude/skills"));
    assert.ok(!r.kept.includes(".claude/skills"));
    assert.equal(
      fs.lstatSync(path.join(dir, ".claude/skills")).isDirectory(),
      true,
    );
    assert.deepEqual(checkHq({ dir }), []);
  });
});

describe("init fleet lays the HQ down", () => {
  const base = { host: "acme", repos: ["acme/api"], users: ["octocat"] };
  const hqDir = () => path.join(tmp(), FLEET_DIR);

  it("writes the fleet file and the HQ's files into the folder, and the result passes the check", () => {
    const dir = hqDir();
    const r = initFleet({ dir, ...base });
    assert.equal(r.ok, true);
    assert.deepEqual(r.written, [
      "factory.yml",
      ...set.files.map((f) => f.path),
      ...set.skills.defaults.map((n) => `${set.skills.dir}/${n}`),
      ...set.managed.map((m) => m.path),
      "package.json", // the `hq` script the rules file's command needs
    ]);
    assert.deepEqual(checkHq({ dir }), []);
    assert.match(
      JSON.parse(read(dir, "package.json")).scripts.hq,
      /^node \.\.\/\.\.\/.+\/packages\/hq\/bin\/hq\.mjs$/,
    );
    // No `images.yml` is written: the next steps say what to do.
    assert.equal(fs.existsSync(path.join(dir, ".github")), false);
    assert.ok(r.next.join("\n").includes("images.yml"));
    const out = renderInitFleet(r).split("\n");
    assert.equal(out[0], "wrote factory.yml");
    assert.ok(out.includes("  AGENTS.md"));
    assert.ok(out.includes("  .agents/skills/setup"));
  });

  it("overwrites nothing that was there", () => {
    const dir = hqDir();
    write(dir, "AGENTS.md", "# Ours\n");
    const r = initFleet({ dir, ...base });
    assert.ok(!r.written.includes("AGENTS.md"));
    assert.equal(read(dir, "AGENTS.md"), "# Ours\n");
    // What is left to do is what the check then says.
    assert.ok(
      checkHq({ dir })
        .map((f) => f.path)
        .includes("AGENTS.md"),
    );
  });

  it("a repository without a rules file is told how the HQ's is found", () => {
    const dir = hqDir();
    gitInit(repoOf(dir));
    const r = initFleet({ dir, ...base });
    assert.equal(r.ok, true);
    assert.ok(r.written.includes("AGENTS.md (at the repository's root)"));
    assert.ok(read(repoOf(dir), "AGENTS.md").includes(".hq/AGENTS.md"));
  });

  it("a refusal writes none of it", () => {
    const dir = hqDir();
    const r = initFleet({ dir, host: "acme", repos: ["acme/api"] });
    assert.equal(r.ok, false);
    assert.equal(fs.existsSync(dir), false);
  });
});
