import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run, type Io } from "../src/cli.js";
import { FLEET_DIR, FLEET_FILE } from "../src/fleet/fleet-file.js";
import { replicaRoot } from "../src/replica.js";
import { initFleet, renderInitFleet } from "../src/init-fleet.js";
import { HQ_RULE_ID } from "../src/schema/standard.js";
import { checkStandard } from "../src/standard/check.js";
import {
  checkHq,
  hqOnlyStandard,
  isHq,
  loadHqSet,
  pointerText,
  skillFrontmatter,
  syncHq,
} from "../src/standard/hq.js";
import { STANDARDS_DIR, loadStandard } from "../src/standard/load.js";
import { checkStandardRemote } from "../src/standard/remote.js";
import { standardRun } from "../src/standard/run.js";
import { standardSync } from "../src/standard/sync.js";

/**
 * The HQ add-on (`standard/hq.ts`, `standards/hq/hq.json`): the `.hq/` folder of a repository
 * holds the fleet file and carries the rules file and the skills agents read. Real folders in
 * a temp dir; the default skills are the engine checkout's own (`.agents/skills`), the one
 * copy there is.
 */
const set = loadHqSet();
const ENGINE = replicaRoot();

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "home-"));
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
      expect(fs.existsSync(path.join(STANDARDS_DIR, f.template))).toBe(true);
    // The copy ships two skills (how to set a host up, how to add a skill); the others are this repository's own.
    expect(set.skills.defaults).toEqual(["setup", "write-skill"]);
    expect(new Set(set.skills.defaults).size).toBe(set.skills.defaults.length);
    for (const name of set.skills.defaults) {
      const file = path.join(ENGINE, set.skills.dir, name, set.skills.file);
      expect([name, fs.existsSync(file)]).toEqual([name, true]);
      const fm = skillFrontmatter(fs.readFileSync(file, "utf8"));
      expect(fm?.name).toBe(name);
      expect(Object.keys(fm ?? {}).sort()).toEqual(["description", "name"]);
    }
    for (const m of set.managed)
      expect(fs.existsSync(path.join(ENGINE, m.path))).toBe(true);
  });

  it("an HQ holds one rules file: no second rules file, no link, no settings files", () => {
    expect(set.files.map((f) => f.path)).toEqual(["AGENTS.md"]);
    expect(set.rules.path).toBe("AGENTS.md");
    expect(set.managed.map((m) => m.path)).toEqual([".agents/worker.md"]);
    expect(set).not.toHaveProperty("links");
    expect(set).not.toHaveProperty("imports");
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
    expect(
      under(path.join(STANDARDS_DIR, "hq")).filter((f) =>
        f.endsWith(set.skills.file),
      ),
    ).toEqual([]);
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
      expect(rules).toContain(pointerText(p.text));
  });
});

describe("hq-skills: what an HQ is held to", () => {
  it("an HQ laid down by sync passes, with a skill of its own beside the default ones", () => {
    const dir = hq();
    write(dir, ".agents/skills/release-notes/SKILL.md", skill("release-notes"));
    expect(checkHq({ dir })).toEqual([]);
    expect(isHq(dir)).toBe(true);
  });

  it("a pointer line missing from the rules file is named by its command or path", () => {
    const dir = hq();
    write(
      dir,
      "AGENTS.md",
      read(dir, "AGENTS.md").replace("pnpm hq fleet list", "a command"),
    );
    const found = checkHq({ dir });
    expect(found.map((f) => [f.rule, f.path, f.severity])).toEqual([
      [HQ_RULE_ID, "AGENTS.md", "error"],
    ]);
    expect(found[0]!.message).toContain("`pnpm hq fleet list`");
    // The words around a pointer are the repository's own: only the commands and paths count.
    write(
      dir,
      "AGENTS.md",
      set.rules.pointers.map((p) => `- ${pointerText(p.text)}`).join("\n"),
    );
    expect(checkHq({ dir })).toEqual([]);
    fs.rmSync(path.join(dir, "AGENTS.md"));
    expect(messages(dir).join("\n")).toContain("the HQ has no AGENTS.md");
  });

  it("a skill's name is its folder's, it has a description, and nothing else is in its frontmatter", () => {
    const dir = hq();
    const file = ".agents/skills/my-skill/SKILL.md";
    write(dir, file, skill("other-name"));
    expect(messages(dir)).toEqual([
      expect.stringContaining(
        "names the skill `other-name`; its folder is `my-skill`",
      ),
    ]);
    write(dir, file, "---\nname: my-skill\n---\n\n# x\n");
    expect(messages(dir)).toEqual([
      expect.stringContaining("has no description"),
    ]);
    // A skill written elsewhere says who wrote it and under what terms: that changes nothing a tool does.
    write(
      dir,
      file,
      "---\nname: my-skill\ndescription: Use it.\nlicense: MIT\nmetadata:\n  author: someone\n---\n",
    );
    expect(messages(dir)).toEqual([]);
    write(
      dir,
      file,
      "---\nname: my-skill\ndescription: Use it.\nallowed-tools: Bash\n---\n",
    );
    expect(messages(dir)).toEqual([
      expect.stringContaining("only some tools read: allowed-tools"),
    ]);
    write(dir, file, "# No frontmatter\n");
    expect(messages(dir)).toEqual([
      expect.stringContaining("does not start with a frontmatter block"),
    ]);
    fs.rmSync(path.join(dir, file));
    expect(messages(dir)).toEqual([".agents/skills/my-skill has no SKILL.md"]);
    // A folder name that is not lowercase words joined by dashes is refused even when it matches.
    fs.rmSync(path.join(dir, ".agents/skills/my-skill"), { recursive: true });
    write(dir, ".agents/skills/My_Skill/SKILL.md", skill("My_Skill"));
    expect(messages(dir)).toHaveLength(1);
    // A file beside the skill folders (an index, an owner table) is not a skill.
    fs.rmSync(path.join(dir, ".agents/skills/My_Skill"), { recursive: true });
    write(dir, ".agents/skills/owners.json", "{}");
    expect(checkHq({ dir })).toEqual([]);
  });

  it("a skill is at most the set's number of lines", () => {
    const dir = hq();
    const file = ".agents/skills/long-one/SKILL.md";
    const head = skill("long-one", "").split("\n").length - 1;
    const lines = (n: number) =>
      skill("long-one", Array.from({ length: n }, () => "line\n").join(""));
    write(dir, file, lines(set.skills.maxLines - head));
    expect(checkHq({ dir })).toEqual([]);
    write(dir, file, lines(set.skills.maxLines - head + 1));
    expect(messages(dir)).toEqual([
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
    expect(found.map((f) => f.path)).toEqual([
      `${set.skills.dir}/${one}`,
      ".agents/worker.md",
    ]);
    expect(found[0]!.message).toContain("is not the engine's copy");
    expect(found[0]!.fix).toContain("standard sync --write");
    // Absent: nobody is made to carry a skill (sync offers it again).
    const without = hq();
    fs.rmSync(path.join(without, set.skills.dir, one), { recursive: true });
    fs.rmSync(path.join(without, ".agents/worker.md"));
    expect(checkHq({ dir: without })).toEqual([]);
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
    expect(read(dir, `${set.skills.dir}/${one}/scripts/run.mjs`)).toBe(
      "// run\n",
    );
    expect(checkHq({ dir, engineRoot: engine })).toEqual([]);
    fs.rmSync(path.join(dir, set.skills.dir, one, "scripts/run.mjs"));
    expect(checkHq({ dir, engineRoot: engine }).map((f) => f.path)).toEqual([
      `${set.skills.dir}/${one}`,
    ]);
    // Edited, it is the engine's bytes no longer.
    write(dir, `${set.skills.dir}/${one}/scripts/run.mjs`, "// edited\n");
    expect(checkHq({ dir, engineRoot: engine }).map((f) => f.path)).toEqual([
      `${set.skills.dir}/${one}`,
    ]);
  });

  it("the engine checkout is its own source: nothing to compare its skills with", () => {
    const stray = checkHq({ dir: path.join(ENGINE, FLEET_DIR) }).filter((f) =>
      f.message.includes("is not the engine's copy"),
    );
    expect(stray).toEqual([]);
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
    expect(rules(repo)).toContain(HQ_RULE_ID);
    expect(rules(repo, { hq: false })).not.toContain(HQ_RULE_ID);
    // Pointed at the `.hq/` folder itself, the rule is the same.
    expect(rules(dir)).toContain(HQ_RULE_ID);
    fs.rmSync(path.join(dir, FLEET_FILE));
    expect(rules(repo)).not.toContain(HQ_RULE_ID);
  });

  it("a finding is exempted like any other, by path and rule, with a reason", () => {
    const dir = hq();
    fs.rmSync(path.join(dir, "AGENTS.md"));
    const report = checkStandard({
      dir: repoOf(dir),
      standard: hqOnlyStandard(),
      exempt: [{ path: "AGENTS.md", rule: HQ_RULE_ID, reason: "moving" }],
    });
    expect(report.findings).toEqual([]);
    expect(report.exempted.map((f) => [f.rule, f.reason])).toEqual([
      [HQ_RULE_ID, "moving"],
    ]);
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
    expect(report.standard.id).toBe("hq");
    expect(report.findings).toEqual([]);
    await expect(standardRun({ dir: tmp() })).rejects.toThrow(
      /no standard to use/,
    );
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
    expect((await cli(["standard", "check", "--dir", repo])).code).toBe(0);
    write(dir, "AGENTS.md", "# Rules\n");
    const r = await cli(["standard", "check", "--dir", repo]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`[${HQ_RULE_ID}]`);
    // Findings are named from the `.hq/` folder.
    expect(r.out).toContain("AGENTS.md");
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
    expect(report.findings.map((f) => f.rule)).not.toContain(HQ_RULE_ID);
  });
});

describe("the repository's own rules file", () => {
  const pointer = ".hq/AGENTS.md";

  it("a repository with neither CLAUDE.md nor AGENTS.md gets an AGENTS.md once, naming the HQ's", () => {
    const dir = bareHq();
    const repo = repoOf(dir);
    gitInit(repo);
    expect(checkHq({ dir }).map((f) => f.path)).toContain("AGENTS.md");
    const r = syncHq({ dir, write: true });
    expect(r.created).toContain("AGENTS.md (at the repository's root)");
    expect(read(repo, "AGENTS.md")).toContain(`\`${pointer}\``);
    expect(r.next).toEqual([]);
    expect(checkHq({ dir })).toEqual([]);
    // Once: a second run keeps it.
    const again = syncHq({ dir, write: true });
    expect(again.created).toEqual([]);
    expect(again.next).toEqual([]);
  });

  it("a rules file the repository has is never edited: the line to add is said, and the check holds it", () => {
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      const dir = bareHq();
      const repo = repoOf(dir);
      gitInit(repo);
      write(repo, name, "# Ours\n");
      const r = syncHq({ dir, write: true });
      expect(r.created).not.toContain("AGENTS.md (at the repository's root)");
      expect(read(repo, name)).toBe("# Ours\n");
      expect(fs.existsSync(path.join(repo, "AGENTS.md"))).toBe(
        name === "AGENTS.md",
      );
      expect(r.next).toEqual([expect.stringContaining(`names \`${pointer}\``)]);
      expect(r.next[0]).toContain(`add a line to ${name}`);
      const found = checkHq({ dir });
      expect(found.map((f) => [f.rule, f.path])).toEqual([[HQ_RULE_ID, name]]);
      // Once the line is there, there is nothing left.
      write(repo, name, `# Ours\n\nSee ${pointer}.\n`);
      expect(checkHq({ dir })).toEqual([]);
      expect(syncHq({ dir, write: true }).next).toEqual([]);
    }
  });

  it("CLAUDE.md is the file named when both exist: Claude Code reads AGENTS.md only without one", () => {
    const dir = hq();
    const repo = repoOf(dir);
    gitInit(repo);
    write(repo, "CLAUDE.md", "# Ours\n");
    write(repo, "AGENTS.md", "# Ours too\n");
    expect(checkHq({ dir }).map((f) => f.path)).toEqual(["CLAUDE.md"]);
  });

  it("agentFiles: none writes and checks no agent file", () => {
    const dir = path.join(tmp(), FLEET_DIR);
    write(dir, FLEET_FILE, "version: 1\nagentFiles: none\n");
    gitInit(repoOf(dir));
    const r = syncHq({ dir, write: true });
    expect(r).toEqual({ created: [], kept: [], refreshed: [], next: [] });
    expect(fs.readdirSync(dir)).toEqual([FLEET_FILE]);
    expect(fs.existsSync(path.join(repoOf(dir), "AGENTS.md"))).toBe(false);
    expect(checkHq({ dir })).toEqual([]);
  });
});

describe("standard sync on an HQ", () => {
  it("an empty HQ gets everything; a second run writes nothing", () => {
    const dir = bareHq();
    const repo = repoOf(dir);
    const opts = { dir: repo, standard: hqOnlyStandard(), write: true };
    const first = standardSync(opts);
    expect(first.created).toEqual([
      ...set.files.map((f) => f.path),
      ...set.skills.defaults.map((n) => `${set.skills.dir}/${n}`),
      ...set.managed.map((m) => m.path),
    ]);
    expect(first.refreshed).toEqual([]);
    // Everything is inside the `.hq/` folder: the repository's root is not touched.
    expect(fs.readdirSync(repo)).toEqual([FLEET_DIR]);
    expect(fs.existsSync(path.join(dir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "CLAUDE.md"))).toBe(false);
    expect(checkHq({ dir })).toEqual([]);
    const second = standardSync(opts);
    expect(second.created).toEqual([]);
    expect(second.refreshed).toEqual([]);
    expect(second.kept).toEqual(set.files.map((f) => f.path));
  });

  it("a dry run says what it would write and writes nothing", () => {
    const dir = bareHq();
    const r = standardSync({
      dir: repoOf(dir),
      standard: hqOnlyStandard(),
      write: false,
    });
    expect(r.created).toContain("AGENTS.md");
    expect(r.created).toContain(`${set.skills.dir}/setup`);
    expect(fs.readdirSync(dir)).toEqual([FLEET_FILE]);
  });

  it("`--dir .hq` itself is the same HQ", () => {
    const dir = bareHq();
    const r = standardSync({
      dir,
      standard: hqOnlyStandard(),
      write: true,
    });
    expect(r.created).toContain("AGENTS.md");
    expect(checkHq({ dir })).toEqual([]);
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
    expect(read(dir, "AGENTS.md")).toBe("# Ours\n");
    expect(r.refreshed).toEqual([`${set.skills.dir}/write-skill/SKILL.md`]);
    expect(r.created).toEqual([".agents/worker.md"]);
    expect(fs.readFileSync(drifted, "utf8")).toBe(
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
    expect(r.created).toContain("package.json");
    // The profile's CLAUDE.md is the repository's own; the HQ's rules are in `.hq/AGENTS.md`.
    expect(r.created.filter((f) => f === "CLAUDE.md")).toHaveLength(1);
    expect(read(repo, "CLAUDE.md")).not.toBe("@AGENTS.md\n");
    expect(fs.existsSync(path.join(dir, "AGENTS.md"))).toBe(true);
    // Without the HQ the profile writes its own, and nothing of the HQ's.
    const plain = tmp();
    const p = standardSync({
      dir: plain,
      standard: loadStandard("repo"),
      name: "acme",
      write: true,
    });
    expect(p.created).not.toContain("AGENTS.md");
    expect(fs.existsSync(path.join(plain, FLEET_DIR))).toBe(false);
  });

  it("a folder at the old link's name is not the engine's business", () => {
    const dir = bareHq();
    write(dir, ".claude/skills/mine/SKILL.md", skill("mine"));
    const r = syncHq({ dir, write: true });
    expect(r.created).not.toContain(".claude/skills");
    expect(r.kept).not.toContain(".claude/skills");
    expect(fs.lstatSync(path.join(dir, ".claude/skills")).isDirectory()).toBe(
      true,
    );
    expect(checkHq({ dir })).toEqual([]);
  });
});

describe("init fleet lays the HQ down", () => {
  const base = { host: "acme", repos: ["acme/api"], users: ["octocat"] };
  const hqDir = () => path.join(tmp(), FLEET_DIR);

  it("writes the fleet file and the HQ's files into the folder, and the result passes the check", () => {
    const dir = hqDir();
    const r = initFleet({ dir, ...base });
    expect(r.ok).toBe(true);
    expect(r.written).toEqual([
      "factory.yml",
      ...set.files.map((f) => f.path),
      ...set.skills.defaults.map((n) => `${set.skills.dir}/${n}`),
      ...set.managed.map((m) => m.path),
      "package.json", // the `hq` script the rules file's command needs
    ]);
    expect(checkHq({ dir })).toEqual([]);
    expect(JSON.parse(read(dir, "package.json")).scripts.hq).toMatch(
      /^node \.\.\/\.\.\/.+\/packages\/hq\/bin\/hq\.mjs$/,
    );
    // No `images.yml` is written: the next steps say what to do.
    expect(fs.existsSync(path.join(dir, ".github"))).toBe(false);
    expect(r.next.join("\n")).toContain("images.yml");
    const out = renderInitFleet(r).split("\n");
    expect(out[0]).toBe("wrote factory.yml");
    expect(out).toContain("  AGENTS.md");
    expect(out).toContain("  .agents/skills/setup");
  });

  it("overwrites nothing that was there", () => {
    const dir = hqDir();
    write(dir, "AGENTS.md", "# Ours\n");
    const r = initFleet({ dir, ...base });
    expect(r.written).not.toContain("AGENTS.md");
    expect(read(dir, "AGENTS.md")).toBe("# Ours\n");
    // What is left to do is what the check then says.
    expect(checkHq({ dir }).map((f) => f.path)).toEqual(
      expect.arrayContaining(["AGENTS.md"]),
    );
  });

  it("a repository without a rules file is told how the HQ's is found", () => {
    const dir = hqDir();
    gitInit(repoOf(dir));
    const r = initFleet({ dir, ...base });
    expect(r.ok).toBe(true);
    expect(r.written).toContain("AGENTS.md (at the repository's root)");
    expect(read(repoOf(dir), "AGENTS.md")).toContain(".hq/AGENTS.md");
  });

  it("a refusal writes none of it", () => {
    const dir = hqDir();
    const r = initFleet({ dir, host: "acme", repos: ["acme/api"] });
    expect(r.ok).toBe(false);
    expect(fs.existsSync(dir)).toBe(false);
  });
});
