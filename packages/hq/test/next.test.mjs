// The ladder `hq status` ends with (src/next.mjs): the first gap of an HQ, and the command that closes it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gapsOf, hasHost, nextLines, runsWhere } from "../src/next.mjs";

const base = mkdtempSync(path.join(tmpdir(), "hq-next-"));
process.on("exit", () => rmSync(base, { recursive: true, force: true }));

/** A repository folder with the named files. */
function repo(name, files = []) {
  const dir = path.join(base, name);
  for (const f of files) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), "");
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}
const entry = (name, dir, over = {}) => ({
  name,
  kind: "container",
  path: `../${name}`,
  dir,
  present: true,
  rules: ["AGENTS.md"],
  ...over,
});
const list = (repos, root = path.join(base, "hq", ".hq")) => ({
  hq: { root },
  repos,
});

test("no HQ: the first step makes one", () => {
  const g = gapsOf(null);
  assert.deepEqual(
    g.map((x) => x.id),
    ["no-hq"],
  );
  assert.match(g[0].command, /^hq init fleet /);
});

test("a repository of the fleet that is not checked out is the first gap, with one command", () => {
  const g = gapsOf(
    list([
      entry("a", path.join(base, "a"), { present: false }),
      entry("b", path.join(base, "b"), { present: false }),
    ]),
  );
  assert.deepEqual(
    g.map((x) => [x.id, x.repo, x.command]),
    [["not-cloned", "a, b", "hq fleet clone"]],
  );
});

test("a container repository without a dev-container file, the standard or rules is guided to each", () => {
  const bare = repo("bare");
  const g = gapsOf(list([entry("bare", bare, { rules: [] })]));
  assert.deepEqual(
    g.map((x) => x.id),
    ["no-devcontainer", "no-standard", "no-rules"],
  );
  assert.match(g[0].command, /^hq init --dir \.\.\/bare$/);
  assert.match(g[1].command, /^hq standard adopt --dir \.\.\/bare/);
  assert.match(g[2].command, /^hq standard sync --dir \.\.\/bare/);
});

test("a repository that is not a container needs no dev-container file or standard, only rules", () => {
  const docs = repo("docs");
  assert.deepEqual(
    gapsOf(list([entry("docs", docs, { kind: "workspace" })])),
    [],
  );
  assert.deepEqual(
    gapsOf(list([entry("docs", docs, { kind: "workspace", rules: [] })])).map(
      (x) => x.id,
    ),
    ["no-rules"],
  );
});

test("a repository that has everything leaves no gap, and the last line says what is possible", () => {
  const ok = repo("ok", [
    ".devcontainer/devcontainer.json",
    "orchestrator.config.ts",
  ]);
  const l = list([entry("ok", ok)]);
  assert.deepEqual(gapsOf(l), []);
  const lines = nextLines([], l);
  assert.match(lines[0], /^next: nothing is missing here/);
  // Neither a host spec nor a sandbox script: the person has not said where, so the agent is told to ask.
  assert.equal(runsWhere(l), "none");
  assert.match(lines[1], /^ask: this HQ does not run anywhere yet/);
  // The question is asked with a gap too: the answer decides which steps apply.
  const gap = [{ why: "a gap", command: "fix it" }];
  assert.match(nextLines(gap, l).join("\n"), /^ask: /m);
  // A committed sandbox script is an answer ("here"): no question, only the way to go further.
  mkdirSync(path.join(base, "hq", ".hq"), { recursive: true });
  writeFileSync(path.join(base, "hq", ".hq", "sandbox-setup.sh"), "");
  assert.equal(runsWhere(l), "sandbox");
  const here = nextLines([], l);
  assert.equal(here.length, 2);
  assert.match(here[1], /on a cloud you control as well/);
  // A host spec is an answer too: nothing more is said.
  mkdirSync(path.join(base, "hq", ".hq", "hosts"), { recursive: true });
  writeFileSync(path.join(base, "hq", ".hq", "hosts", "h.yml"), "");
  assert.equal(hasHost(l), true);
  assert.equal(nextLines([], l).length, 1);
});

test("with several gaps the first is named and the rest are counted", () => {
  const lines = nextLines(
    gapsOf(list([entry("bare", repo("bare2"), { rules: [] })])),
    null,
  );
  assert.match(lines[0], /^next: bare has no \.devcontainer/);
  assert.match(lines[1], /^ {2}run: hq init --dir/);
  assert.match(lines[2], /2 more/);
});
