// The ladder `hq status` ends with (src/next.mjs): the first gap of an HQ, and the command that closes it.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  gapsOf,
  hasHost,
  hasStarter,
  nextLines,
  runsWhere,
  stepLines,
  stepOf,
  STEPS,
  stepUp,
} from "../src/next.mjs";
import { suggestion } from "../src/near.mjs";
import { platformOf } from "../src/platforms.mjs";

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
  assert.match(g[0].command, /^hq setup repo .* hq setup fleet --repo /);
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
  const here = nextLines([], l, { step: 2 });
  assert.equal(here.length, 2);
  assert.match(here[1], /your own server: .*: hq setup host --profile <name>$/);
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
  assert.match(lines[0], /^next: bare has no dev-container file/);
  assert.match(lines[1], /^ {2}run: hq init --dir/);
  assert.match(lines[2], /2 more/);
});

test("a missing repository in a cloud sandbox: the platform's own step comes before the clone", () => {
  const l = list([entry("a", path.join(base, "a"), { present: false })]);
  const next = (platform) => nextLines(gapsOf(l), l, { platform }).join("\n");
  assert.match(
    next(platformOf({ CLAUDE_CODE_REMOTE: "true" }, false)),
    /first: add a to this session .*add-repository tool.*\n {2}run: hq fleet clone/,
  );
  assert.match(
    next(platformOf({}, true)),
    /make every repository of the fleet available/,
  );
  assert.doesNotMatch(next(platformOf({}, false)), /first:|refused/);
});

test("a setup that failed in its last run is the next thing, after a missing repository", () => {
  const record = {
    status: "failed",
    log: "/state/runs/a.log",
    repos: [{ name: "a", state: "failed", why: "x" }],
  };
  const here = list([entry("a", repo("failed-a"))]);
  const [first] = gapsOf(here, { record });
  assert.equal(first.id, "setup-failed");
  assert.equal(first.command, "bash .hq/sandbox-setup.sh");
  assert.match(first.why, /failed for a: .*\/state\/runs\/a\.log/);
  const missing = list([entry("a", path.join(base, "a"), { present: false })]);
  assert.deepEqual(
    gapsOf(missing, { record }).map((g) => g.id),
    ["not-cloned", "setup-failed"],
  );
  assert.ok(
    !gapsOf(here, { record: { status: "ok" } }).some(
      (g) => g.id === "setup-failed",
    ),
  );
});

test("only platforms.mjs names a platform's variable: the brief and the doctor read what it declares", () => {
  const src = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "src",
  );
  for (const file of readdirSync(src))
    if (file !== "platforms.mjs")
      assert.doesNotMatch(
        readFileSync(path.join(src, file), "utf8"),
        /\bCLAUDE_CODE_\w+|\bCODEX_\w+/,
        file,
      );
});

/** An HQ folder with the host files given, admitting the team given. */
function hqWith(name, hosts, team) {
  const root = path.join(base, name, ".hq");
  mkdirSync(path.join(root, "hosts"), { recursive: true });
  for (const [f, text] of Object.entries(hosts))
    writeFileSync(path.join(root, "hosts", f), text);
  return { hq: { root }, repos: [], team };
}

test("the step a folder is on is read from its files: none, one repository, an HQ, a server, a team", () => {
  const GATEWAY = "id: h\ngateway:\n  host: hq.example.com\n";
  const one = { orgs: [], users: ["ada"] };
  const two = { orgs: [], users: ["ada", "ben"] };
  assert.equal(stepOf(null), 0);
  assert.equal(stepOf(null, { starter: true }), 1);
  assert.equal(stepOf(hqWith("s2", {}, one)), 2);
  assert.equal(stepOf(hqWith("s3", { "h.yml": "id: h\n" }, two)), 3);
  assert.equal(stepOf(hqWith("s3g", { "h.yml": GATEWAY }, one)), 3);
  assert.equal(stepOf(hqWith("s4", { "h.yml": GATEWAY }, two)), 4);
  assert.equal(
    stepOf(hqWith("s4o", { "h.yml": GATEWAY }, { orgs: ["acme"], users: [] })),
    4,
  );
  // An HQ of an older engine says nothing of the team.
  assert.equal(stepOf(hqWith("old", { "h.yml": GATEWAY }, undefined)), 3);

  assert.deepEqual(stepLines(0), []);
  assert.deepEqual(stepLines(2), ["step: 2 of 4, several repositories"]);
  // The next step is offered with what it gives, what it needs and its command; the last has none.
  assert.deepEqual(stepUp(0), []);
  for (const step of [1, 2, 3]) {
    const [line] = stepUp(step);
    for (const part of ["name", "gives", "needs", "command"])
      assert.ok(line.includes(STEPS[step][part]), `${step}: ${part}`);
  }
  assert.deepEqual(stepUp(4), []);
});

test("the starter is found from inside its repository, and not from outside", () => {
  const dir = repo("starter", [".git/HEAD", ".devcontainer/sandbox-setup.sh"]);
  mkdirSync(path.join(dir, "src", "deep"), { recursive: true });
  assert.equal(hasStarter(path.join(dir, "src", "deep")), true);
  assert.equal(hasStarter(repo("plain", [".git/HEAD"])), false);
});

test("the nearest verb: one change for a short word, two for a longer one, else none", () => {
  const known = ["status", "fleet", "team", "ci"];
  assert.equal(suggestion("statsu", known), "status");
  assert.equal(suggestion("fleets", known), "fleet");
  assert.equal(suggestion("tema", known), "team");
  assert.equal(suggestion("status", known), null);
  assert.equal(suggestion("frobnicate", known), null);
});
