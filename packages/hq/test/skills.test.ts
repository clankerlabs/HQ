// The siblings' skills, linked into the HQ's skills folder (src/agents/skills.ts): made, kept, removed when
// gone, never written over a folder that is not a link.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { standIn, tempDir } from "@clankerlabs/common/testing";
import { fleet as fleetReport } from "./fleet.ts";
import {
  LINK,
  planLinks,
  siblingSkills,
  skillWanted,
  skillsDirOf,
  syncLines,
  syncLinks,
} from "../src/agents/skills.ts";

const base = realpathSync(tempDir("hq-skills-"));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));

function skill(dir: string, name: string, frontmatterName = name) {
  mkdirSync(path.join(dir, name), { recursive: true });
  writeFileSync(
    path.join(dir, name, "SKILL.md"),
    `---\nname: ${frontmatterName}\ndescription: a skill\n---\n`,
  );
}

/** An HQ repository with its own skills, and siblings `api` (Claude's folder) and `lib` (the agents' folder). */
function fleet(label: string) {
  const root = path.join(base, label);
  const hq = path.join(root, "hq");
  mkdirSync(path.join(hq, ".hq"), { recursive: true });
  mkdirSync(path.join(hq, ".claude"), { recursive: true });
  skill(path.join(hq, ".agents", "skills"), "setup");
  symlinkSync(
    path.join("..", ".agents", "skills"),
    path.join(hq, ".claude", "skills"),
  );
  skill(path.join(root, "api", ".claude", "skills"), "feature-billing");
  skill(path.join(root, "api", ".claude", "skills"), "deploy");
  // A sibling whose Claude folder is a link to its agents folder: read once.
  skill(path.join(root, "lib", ".agents", "skills"), "release");
  mkdirSync(path.join(root, "lib", ".claude"), { recursive: true });
  symlinkSync(
    path.join("..", ".agents", "skills"),
    path.join(root, "lib", ".claude", "skills"),
  );
  const list = fleetReport({
    root: path.join(hq, ".hq"),
    repos: [
      { name: "api", dir: path.join(root, "api"), hq: false, present: true },
      { name: "hq", dir: hq, hq: true, present: true },
      { name: "lib", dir: path.join(root, "lib"), hq: false, present: true },
      { name: "gone", dir: path.join(root, "gone"), hq: false, present: false },
    ],
  });
  return { root, hq, list, skills: path.join(hq, ".agents", "skills") };
}

test("the link's shape: <repo>--<skill>, lowercase words", () => {
  assert.ok(LINK.test("api--feature-billing"));
  assert.ok(!LINK.test("setup"));
  assert.ok(!LINK.test("api--Feature"));
  assert.ok(!LINK.test("a--b--c"));
});

test("the HQ's skills folder is .hq/.agents/skills when it exists, else the repository's", () => {
  const f = fleet("where");
  assert.equal(skillsDirOf(standIn(f.list)), f.skills);
  skill(path.join(f.hq, ".hq", ".agents", "skills"), "setup");
  assert.equal(
    skillsDirOf(standIn(f.list)),
    path.join(f.hq, ".hq", ".agents", "skills"),
  );
  const none = fleetReport({ root: path.join(base, "none", ".hq") });
  assert.equal(skillsDirOf(standIn(none)), null);
});

test("every sibling's skills, from its .agents/skills or its .claude/skills, only folders with a SKILL.md", () => {
  const f = fleet("siblings");
  mkdirSync(path.join(f.root, "api", ".claude", "skills", "no-skill-file"));
  mkdirSync(path.join(f.root, "api", ".claude", "skills", "Bad_Name"));
  writeFileSync(
    path.join(f.root, "api", ".claude", "skills", "Bad_Name", "SKILL.md"),
    "",
  );
  // A sibling's own generated link is not linked again.
  symlinkSync(
    path.join(f.root, "lib", ".agents", "skills", "release"),
    path.join(f.root, "api", ".claude", "skills", "lib--release"),
  );
  assert.deepEqual(
    siblingSkills(standIn(f.list)).map((s) => [
      s.link,
      path.relative(f.root, s.target),
    ]),
    [
      ["api--deploy", "api/.claude/skills/deploy"],
      ["api--feature-billing", "api/.claude/skills/feature-billing"],
      ["lib--release", "lib/.agents/skills/release"],
    ],
  );
});

test("sync makes the links, a second run keeps them, a gone skill's link is removed, and nothing else is touched", () => {
  const f = fleet("sync");
  const first = syncLinks(standIn(f.list));
  assert.deepEqual(
    first.add.map((a) => a.link),
    ["api--deploy", "api--feature-billing", "lib--release"],
  );
  assert.equal(
    readlinkSync(path.join(f.skills, "api--deploy")),
    path.join("..", "..", "..", "api", ".claude", "skills", "deploy"),
  );
  assert.ok(
    lstatSync(path.join(f.skills, "setup")).isDirectory(),
    "the HQ's own skill stays",
  );
  assert.deepEqual(syncLines(first).at(-1), "3 linked, 0 removed, 0 kept");
  const second = syncLinks(standIn(f.list));
  assert.deepEqual(
    [second.add, second.remove, second.keep.length],
    [[], [], 3],
  );
  // The skill is gone: its link goes.
  rmSync(path.join(f.root, "api", ".claude", "skills", "deploy"), {
    recursive: true,
  });
  const third = syncLinks(standIn(f.list));
  assert.deepEqual(
    third.remove.map((r) => r.link),
    ["api--deploy"],
  );
  assert.throws(() => lstatSync(path.join(f.skills, "api--deploy")));
  // A link that points elsewhere is pointed right.
  rmSync(path.join(f.skills, "lib--release"));
  symlinkSync(path.join(f.root, "api"), path.join(f.skills, "lib--release"));
  const fourth = syncLinks(standIn(f.list));
  assert.deepEqual(
    fourth.add.map((a) => a.link),
    ["lib--release"],
  );
  assert.equal(
    realpathSync(path.join(f.skills, "lib--release")),
    path.join(f.root, "lib", ".agents", "skills", "release"),
  );
  // A sibling no longer checked out: its links go too.
  f.list.repos[0]!.present = false;
  const fifth = syncLinks(standIn(f.list));
  assert.deepEqual(
    fifth.remove.map((r) => r.link),
    ["api--feature-billing"],
  );
});

test("a folder named like a link is a clash: it is reported and never written over, and --dry-run writes nothing", () => {
  const f = fleet("clash");
  skill(f.skills, "api--deploy", "deploy");
  const plan = planLinks(standIn(f.list));
  assert.deepEqual(plan.clashes, ["api--deploy"]);
  assert.deepEqual(
    plan.add.map((a) => a.link),
    ["api--feature-billing", "lib--release"],
  );
  const dry = syncLinks(standIn(f.list), { write: false });
  assert.equal(dry.written, false);
  assert.throws(() => lstatSync(path.join(f.skills, "lib--release")));
  const r = syncLinks(standIn(f.list));
  assert.ok(
    lstatSync(path.join(f.skills, "api--deploy")).isDirectory(),
    "the clash stays a folder",
  );
  assert.ok(
    lstatSync(path.join(f.skills, "lib--release")).isSymbolicLink(),
    "the rest is linked",
  );
  assert.match(syncLines(r).join("\n"), /clash: api--deploy is not a link/);
  assert.match(syncLines(dry).join("\n"), /would link lib--release/);
});

test("an HQ without a skills folder links nothing and says so", () => {
  const list = { hq: { root: path.join(base, "bare", ".hq") }, repos: [] };
  mkdirSync(list.hq.root, { recursive: true });
  const r = syncLinks(standIn(list));
  assert.equal(r.dir, null);
  assert.deepEqual(syncLines(r), [
    "skills: the HQ has no skills folder (.agents/skills), so nothing is linked",
  ]);
});

test("the fleet file says which of a repository's skills are linked: only these, or all but these, names or globs", () => {
  assert.ok(skillWanted(standIn(null), "deploy"));
  assert.ok(skillWanted(undefined, "deploy"));
  assert.ok(!skillWanted({ only: [] }, "deploy"));
  assert.ok(skillWanted({ only: ["feature-*"] }, "feature-billing"));
  assert.ok(!skillWanted({ only: ["feature-*"] }, "a-feature-billing"));
  assert.ok(!skillWanted({ except: ["dep?oy"] }, "deploy"));
  const f = fleet("filter");
  syncLinks(standIn(f.list));
  const links = () =>
    planLinks(standIn(f.list))
      .keep.map((k) => k.link)
      .sort();
  assert.deepEqual(links(), [
    "api--deploy",
    "api--feature-billing",
    "lib--release",
  ]);
  // A skill the filter newly leaves out loses its link; the skill itself is not touched.
  f.list.repos[0]!.skills = { except: ["feature-*"] };
  const r = syncLinks(standIn(f.list));
  assert.deepEqual(
    r.remove.map((x) => x.link),
    ["api--feature-billing"],
  );
  assert.deepEqual(links(), ["api--deploy", "lib--release"]);
  assert.ok(
    lstatSync(
      path.join(f.root, "api", ".claude", "skills", "feature-billing"),
    ).isDirectory(),
  );
});
