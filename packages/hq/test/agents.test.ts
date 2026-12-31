// What every agent tool must find in an HQ (src/agents/agent-checks.ts): each check passes on a whole HQ, and
// each is broken once and seen to fail (or warn), against real git repositories in a temporary folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { standIn, git, tempDir } from "@clankerlabs/common/testing";
import {
  checkAgentTools,
  checkoutLine,
  hookFiles,
  readCheckouts,
} from "../src/agents/agent-checks.ts";
import { readCheckout } from "../src/fleet/checkout.ts";
import { fleet, runRecord } from "./fleet.ts";
import type { NamedCheckout, Finding } from "../src/agents/agent-checks.ts";
import type { Fleet } from "../src/fleet/fleet.ts";

/** The checks with the checkouts they read, as `hq status --brief` and `hq doctor` run them. */
function agentChecks(
  list: Fleet,
  options: {
    env: { HQ_SANDBOX_STATE: string };
    render?: () => object;
  },
) {
  const checkouts = readCheckouts(list);
  return {
    checkouts,
    findings: checkAgentTools(list, checkouts, standIn(options)),
  };
}

const base = realpathSync(tempDir("hq-agents-"));
// No run of the setup script: this machine may hold the record of its own HQ's.
const NO_RUN = { HQ_SANDBOX_STATE: path.join(base, "no-run") };
process.on("exit", () => rmSync(base, { recursive: true, force: true }));
const commit = (cwd: string, file: string, text: string, message: string) => {
  mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
};
const write = (dir: string, rel: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};

/** A clone of its own bare origin (trunk main), with the files given. */
function checkout(root: string, name: string) {
  const origin = path.join(root, `${name}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const seed = path.join(root, `${name}-seed`);
  git(root, "clone", "-q", origin, seed);
  git(seed, "checkout", "-q", "-b", "main");
  commit(seed, "README.md", name, "chore: seed");
  git(seed, "push", "-q", "origin", "main");
  const dir = path.join(root, name);
  git(root, "clone", "-q", origin, dir);
  return { dir, seed, origin };
}

const SETTINGS = {
  hooks: {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command:
              'node "$CLAUDE_PROJECT_DIR/.claude/hooks/block-pull-request.mjs"',
          },
        ],
      },
    ],
    SessionStart: [
      {
        hooks: [
          {
            type: "command",
            command: "node $CLAUDE_PROJECT_DIR/.claude/hooks/session-start.mjs",
          },
        ],
      },
    ],
  },
};

/** A whole HQ: rules for every tool, the skills link, the hooks, a sandbox script, and a sibling. */
function wholeHq(label: string) {
  const root = path.join(base, label);
  mkdirSync(root);
  const hq = checkout(root, "hq");
  const api = checkout(root, "api");
  write(hq.dir, "AGENTS.md", "# Rules\n");
  write(hq.dir, "CLAUDE.md", "@AGENTS.md\n");
  write(
    hq.dir,
    ".gemini/settings.json",
    JSON.stringify({ context: { fileName: ["AGENTS.md"] } }),
  );
  write(hq.dir, ".claude/settings.json", JSON.stringify(SETTINGS));
  write(hq.dir, ".claude/hooks/block-pull-request.mjs", "");
  write(hq.dir, ".claude/hooks/session-start.mjs", "");
  write(
    hq.dir,
    ".agents/skills/setup/SKILL.md",
    "---\nname: setup\ndescription: x\n---\n",
  );
  symlinkSync(
    path.join("..", ".agents", "skills"),
    path.join(hq.dir, ".claude", "skills"),
  );
  write(hq.dir, ".hq/factory.yml", "version: 1\n");
  write(hq.dir, ".hq/sandbox-setup.sh", "#!/bin/bash\necho rendered\n");
  write(
    api.dir,
    ".claude/skills/deploy/SKILL.md",
    "---\nname: deploy\ndescription: x\n---\n",
  );
  symlinkSync(
    path.join("..", "..", "..", "api", ".claude", "skills", "deploy"),
    path.join(hq.dir, ".agents", "skills", "api--deploy"),
  );
  const list = fleet({
    root: path.join(hq.dir, ".hq"),
    repos: [
      { name: "api", dir: api.dir },
      { name: "hq", dir: hq.dir, hq: true },
    ],
  });
  const render = () => ({
    script: "#!/bin/bash\necho rendered\n",
    adapters: {},
  });
  return { root, hq, api, list, render };
}
const levels = (r: { checkouts: NamedCheckout[]; findings: Finding[] }) =>
  r.findings
    .filter((f) => f.level !== "ok")
    .map((f) => `${f.level} ${f.message}`);
const fails = (r: { checkouts: NamedCheckout[]; findings: Finding[] }) =>
  r.findings.filter((f) => f.level === "fail").map((f) => f.message);

test("a whole HQ passes every check, and each checkout is at the trunk", () => {
  const f = wholeHq("whole");
  const r = agentChecks(f.list, { render: f.render, env: NO_RUN });
  assert.deepEqual(levels(r), []);
  assert.deepEqual(
    r.findings.map((x) => x.message.split(":")[0]),
    ["rules", "rules", "skills", "skills", "hooks", "sandbox"],
  );
  assert.deepEqual(r.checkouts.map(checkoutLine), [
    "hq: main, at origin/main, 6 changed files",
    "api: main, at origin/main, 1 changed file",
  ]);
});

test("each rule broken once fails", () => {
  const f = wholeHq("broken");
  const check = () =>
    fails(agentChecks(f.list, { render: f.render, env: NO_RUN }));
  // CLAUDE.md that does not import AGENTS.md.
  write(f.hq.dir, "CLAUDE.md", "# Other rules\n");
  assert.match(check().join("\n"), /CLAUDE\.md does not import AGENTS\.md/);
  write(f.hq.dir, "CLAUDE.md", ["Some words.", "@AGENTS.md", ""].join("\n"));
  assert.deepEqual(check(), []);
  // .gemini/settings.json that names another file.
  write(
    f.hq.dir,
    ".gemini/settings.json",
    JSON.stringify({ context: { fileName: "GEMINI.md" } }),
  );
  assert.match(
    check().join("\n"),
    /\.gemini\/settings\.json does not name AGENTS\.md/,
  );
  write(
    f.hq.dir,
    ".gemini/settings.json",
    JSON.stringify({ context: { fileName: "AGENTS.md" } }),
  );
  assert.deepEqual(check(), []);
  // .claude/skills that points elsewhere.
  rmSync(path.join(f.hq.dir, ".claude", "skills"));
  symlinkSync(
    path.join("..", "docs"),
    path.join(f.hq.dir, ".claude", "skills"),
  );
  assert.match(
    check().join("\n"),
    /\.claude\/skills does not resolve to \.agents\/skills/,
  );
  rmSync(path.join(f.hq.dir, ".claude", "skills"));
  symlinkSync(
    path.join("..", ".agents", "skills"),
    path.join(f.hq.dir, ".claude", "skills"),
  );
  assert.deepEqual(check(), []);
  // A sibling skill not linked, then a link whose skill is gone.
  write(
    f.api.dir,
    ".claude/skills/release/SKILL.md",
    "---\nname: release\ndescription: x\n---\n",
  );
  assert.match(
    check().join("\n"),
    /skill links are not current \(1 to make, 0 to remove\): hq skills sync/,
  );
  rmSync(path.join(f.api.dir, ".claude", "skills", "release"), {
    recursive: true,
  });
  assert.deepEqual(check(), []);
  mkdirSync(path.join(f.hq.dir, ".agents", "skills", "api--other"));
  assert.match(check().join("\n"), /api--other is not a link/);
  rmSync(path.join(f.hq.dir, ".agents", "skills", "api--other"), {
    recursive: true,
  });
  // A hook file the settings name is missing.
  rmSync(path.join(f.hq.dir, ".claude", "hooks", "session-start.mjs"));
  assert.match(
    check().join("\n"),
    /names \.claude\/hooks\/session-start\.mjs, which is not there/,
  );
  write(f.hq.dir, ".claude/hooks/session-start.mjs", "");
  assert.deepEqual(check(), []);
  // The sandbox script differs from a fresh render; a render that cannot be made is a warning.
  write(f.hq.dir, ".hq/sandbox-setup.sh", "#!/bin/bash\necho stale\n");
  assert.match(
    check().join("\n"),
    /sandbox-setup\.sh is stale: hq sandbox setup --out/,
  );
  const notRendered = agentChecks(f.list, {
    render: () => ({ error: "api is not checked out" }),
    env: NO_RUN,
  });
  assert.deepEqual(fails(notRendered), []);
  assert.match(
    levels(notRendered).join("\n"),
    /warn sandbox: .*not checked against a fresh render: api is not checked out/,
  );
  assert.deepEqual(
    fails(agentChecks(f.list, { env: NO_RUN })),
    [],
    "without a render the script is not judged",
  );
});

test("the absence of a tool's file is a warning, and no rules file at all fails", () => {
  const f = wholeHq("absent");
  rmSync(path.join(f.hq.dir, ".gemini"), { recursive: true });
  rmSync(path.join(f.hq.dir, ".claude", "settings.json"));
  rmSync(path.join(f.hq.dir, ".claude", "skills"));
  const r = agentChecks(f.list, { render: f.render, env: NO_RUN });
  assert.deepEqual(fails(r), []);
  assert.match(levels(r).join("\n"), /warn rules: no \.gemini\/settings\.json/);
  assert.match(levels(r).join("\n"), /warn hooks: no \.claude\/settings\.json/);
  assert.match(
    levels(r).join("\n"),
    /warn skills: no \.claude\/skills.*ln -s \.\.\/\.agents\/skills/,
  );
  rmSync(path.join(f.hq.dir, "CLAUDE.md"));
  assert.match(
    agentChecks(f.list, { env: NO_RUN }).findings[0]!.message,
    /^rules: AGENTS\.md \(no CLAUDE\.md/,
  );
  rmSync(path.join(f.hq.dir, "AGENTS.md"));
  assert.match(
    fails(agentChecks(f.list, { env: NO_RUN })).join("\n"),
    /no AGENTS\.md and no CLAUDE\.md/,
  );
});

test("a checkout behind its trunk, and a worktree made by hand, are warnings with the state to match", () => {
  const f = wholeHq("git");
  commit(f.api.seed, "x.txt", "x", "feat: more");
  git(f.api.seed, "push", "-q", "origin", "main");
  git(f.api.dir, "fetch", "-q", "origin");
  git(
    f.api.dir,
    "worktree",
    "add",
    "-q",
    path.join(f.root, "by-hand"),
    "-b",
    "by-hand",
  );
  mkdirSync(path.join(f.root, ".worktrees", "fix"), { recursive: true });
  git(
    f.api.dir,
    "worktree",
    "add",
    "-q",
    path.join(f.root, ".worktrees", "fix", "api"),
    "-b",
    "agent/fix",
  );
  const r = agentChecks(f.list, { render: f.render, env: NO_RUN });
  assert.deepEqual(fails(r), []);
  const warns = levels(r);
  assert.match(
    warns.join("\n"),
    /warn api: main is 1 behind origin\/main \(git fetch, then rebase\)/,
  );
  assert.match(
    warns.join("\n"),
    new RegExp(
      `warn api: worktree ${path.join(f.root, "by-hand").replaceAll("/", "\\/")} was made by hand; hq worktree makes them under`,
    ),
  );
  assert.ok(
    !warns.some((w) => w.includes(".worktrees/fix")),
    "the managed worktree is not a stray",
  );
  assert.equal(
    checkoutLine(r.checkouts.find((c) => c.name === "api")!),
    "api: main, 0 ahead, 1 behind origin/main, 1 changed file",
  );
  assert.equal(
    checkoutLine(standIn({ name: "x", checkout: null })),
    "x: not a git checkout",
  );
  assert.equal(readCheckout(path.join(f.root, "nowhere")), null);
  // No remote-tracking ref at all: the distance is unknown, not zero.
  const lone = path.join(f.root, "lone");
  git(f.root, "init", "-q", "-b", "main", lone);
  commit(lone, "a", "a", "chore: a");
  assert.equal(
    checkoutLine(standIn({ name: "lone", checkout: readCheckout(lone) })),
    "lone: main, its trunk not fetched, clean",
  );
});

test("the hook files a settings file names", () => {
  assert.deepEqual(hookFiles(SETTINGS), [
    ".claude/hooks/block-pull-request.mjs",
    ".claude/hooks/session-start.mjs",
  ]);
  assert.deepEqual(hookFiles({}), []);
  assert.deepEqual(
    hookFiles({ hooks: { X: [{ hooks: [{ command: "echo hi" }] }] } }),
    [],
  );
});

test("reads back what the sandbox script left: nothing on a laptop, that it has not run in a sandbox, else each repository's secrets and env file", () => {
  const f = wholeHq("setup");
  f.list.repos[0]!.env = {
    file: ".env.local",
    secrets: ["API_TOKEN"],
    minted: [],
    swapped: [],
  };
  const said = (env: {
    HQ_SANDBOX_STATE: string;
    CLAUDE_CODE_REMOTE?: string;
    API_TOKEN?: string;
  }) =>
    agentChecks(f.list, { env })
      .findings.filter(
        (x) =>
          /^(api|sandbox): /.test(x.message) &&
          !/renders|fresh render/.test(x.message),
      )
      .map((x) => `${x.level} ${x.message}`);
  const state = path.join(f.root, "sandbox-state");
  // No marker and no run: a laptop or a pod, and nothing is said.
  assert.deepEqual(said({ HQ_SANDBOX_STATE: state }), []);
  // A sandbox says so, and the script has not run.
  assert.deepEqual(
    said({ HQ_SANDBOX_STATE: state, CLAUDE_CODE_REMOTE: "true" }),
    [
      "warn sandbox: .hq/sandbox-setup.sh has not run here (bash .hq/sandbox-setup.sh)",
    ],
  );
  // It ran: each repository's secrets against the environment, then its env file on the disk.
  mkdirSync(state);
  assert.deepEqual(said({ HQ_SANDBOX_STATE: state }), [
    "warn api: left for later, these secrets are not set in this environment: API_TOKEN (set them as the environment's own variables, never in a conversation, then bash .hq/sandbox-setup.sh)",
  ]);
  assert.deepEqual(said({ HQ_SANDBOX_STATE: state, API_TOKEN: "x" }), [
    "warn api: env file .env.local not written (bash .hq/sandbox-setup.sh)",
  ]);
  write(f.api.dir, ".env.local", "");
  assert.deepEqual(said({ HQ_SANDBOX_STATE: state, API_TOKEN: "x" }), [
    "ok api: env file .env.local written",
  ]);
  // A credential for another host is no variable the sandbox has to hold: the platform's proxy holds the
  // value, and the brief says which hosts and headers (the one thing no file can say is whether it has).
  f.list.repos[0]!.env = {
    file: ".env.local",
    secrets: [],
    minted: ["HMAC_KEY"],
    swapped: [
      { name: "HOST_KEY", hosts: ["api.example.com"], headers: ["x-api-key"] },
      {
        name: "OTHER_KEY",
        hosts: ["a.example.com", "b.example.com"],
        headers: [],
      },
    ],
  };
  assert.deepEqual(said({ HQ_SANDBOX_STATE: state }), [
    "ok api: env file .env.local written",
    "warn api: the values behind HOST_KEY (api.example.com, header x-api-key); OTHER_KEY (a.example.com, b.example.com) are held by the platform's proxy, not here: save each as the environment's network secret for its host (in Claude Code on the web, the credential form), never in a conversation",
  ]);
  // The session's first words carry it in one line that names no host: the doctor does.
  const brief = agentChecks(f.list, {
    env: { HQ_SANDBOX_STATE: state },
  }).findings.find((x) => x.brief)?.brief;
  assert.equal(
    brief,
    "api: HOST_KEY, OTHER_KEY are the platform's to hold; hq doctor names the hosts",
  );
  // The HQ is not set up by the script, so it is not read back; a repository without an env file has nothing to.
  f.list.repos[1]!.env = {
    file: ".env.local",
    secrets: ["HQ_TOKEN"],
    minted: [],
    swapped: [],
  };
  f.list.repos[0]!.env = null;
  assert.deepEqual(said({ HQ_SANDBOX_STATE: state }), []);
  assert.ok(
    !agentChecks(f.list, { env: { HQ_SANDBOX_STATE: state } }).findings.some(
      (x) => x.message.startsWith("hq:"),
    ),
  );
});

test("reads the record of the script's last run: what failed fails the doctor, a warning and a slow run are said", () => {
  const f = wholeHq("record");
  f.list.repos[0]!.env = {
    file: ".env.local",
    secrets: [],
    minted: [],
    swapped: [],
  };
  write(f.api.dir, ".env.local", "");
  const state = path.join(f.root, "sandbox-state");
  const sum = (text: string) => createHash("sha256").update(text).digest("hex");
  const record = (over: Record<string, unknown>) =>
    write(
      state,
      "last.json",
      JSON.stringify(
        runRecord({
          script: sum("#!/bin/bash\necho rendered\n"),
          repos: [{ name: "api", state: "ok", why: "" }],
          ...over,
        }),
      ),
    );
  const said = (env = {}) =>
    agentChecks(f.list, { env: { HQ_SANDBOX_STATE: state, ...env } })
      .findings.filter((x) => /^(api|sandbox): /.test(x.message))
      .map((x) => `${x.level} ${x.message}`);
  record({});
  assert.deepEqual(said(), ["ok api: env file .env.local written"]);
  // A failed run: the doctor fails, and the env file it left behind is not reported as written.
  record({
    status: "failed",
    error: "not set up: api",
    repos: [{ name: "api", state: "failed", why: "the hook 'migrate' failed" }],
  });
  assert.deepEqual(said(), [
    "fail sandbox: the last run of .hq/sandbox-setup.sh failed (2026-01-02T03:04:05Z): not set up: api; its log is /state/runs/a.log",
    "fail api: its setup failed in the last run: the hook 'migrate' failed (fix it, then bash .hq/sandbox-setup.sh)",
  ]);
  // A run that goes on (this process) is told from one that stopped before its end.
  record({ status: "running", pid: process.pid, steps: { hq: 9 } });
  assert.match(said()[0]!, /^warn sandbox: being set up now \(done: hq\); /);
  const ended = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const pid of [ended, undefined]) {
    record({ status: "running", pid, steps: {} });
    assert.match(
      said()[0]!,
      /^warn sandbox: the last run of .* stopped before/,
    );
  }
  // The script a snapshot ran, against the one the checkout holds.
  record({});
  assert.deepEqual(said(), ["ok api: env file .env.local written"]);
  record({ script: sum("an older script") });
  assert.match(said()[0]!, /^warn sandbox: .* has changed since it last ran/);
  record({ warnings: ["the store was not started"], seconds: 400 });
  assert.deepEqual(said(), [
    "warn sandbox: the last run warned: the store was not started",
    "ok api: env file .env.local written",
  ]);
  // Only Claude Code on the web keeps a snapshot by that window.
  assert.match(
    said({ CLAUDE_CODE_REMOTE: "true" }).join("\n"),
    /took 400 s: .* within 300 s/,
  );
});

test("a shallow HQ is a warning with the command that deepens it", () => {
  const f = wholeHq("shallow");
  commit(f.hq.seed, "second.md", "x", "chore: second");
  git(f.hq.seed, "push", "-q", "origin", "main");
  const dir = path.join(f.root, "hq-shallow");
  git(f.root, "clone", "-q", "--depth", "1", `file://${f.hq.origin}`, dir);
  const list = fleet({ root: path.join(dir, ".hq") });
  mkdirSync(path.join(dir, ".hq"), { recursive: true });
  assert.ok(
    agentChecks(list, { env: NO_RUN }).findings.some(
      (x) =>
        x.level === "warn" &&
        /the HQ is shallow: .*git fetch --unshallow --tags/.test(x.message),
    ),
  );
});

test("a platform's own file that differs from a fresh render is stale", () => {
  const f = wholeHq("adapters");
  const adapter = ".agents/environment.json";
  const render = () => ({ ...f.render(), adapters: { [adapter]: "{}\n" } });
  const said = () =>
    agentChecks(f.list, { render, env: NO_RUN })
      .findings.filter((x) => x.message.includes(adapter))
      .map((x) => x.level);
  // None committed: nothing to say.
  assert.deepEqual(said(), []);
  write(f.hq.dir, adapter, "{}\n");
  assert.deepEqual(said(), ["ok"]);
  write(f.hq.dir, adapter, '{"install":"old"}\n');
  assert.deepEqual(said(), ["warn"]);
});

test("the worker a lead agent starts in each repository is the same in every tool's own file", () => {
  const top = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../..",
  );
  const read = (f: string) => readFileSync(path.join(top, f), "utf8");
  const claude = read(".claude/agents/repo-worker.md");
  assert.equal(read(".agents/agents/repo-worker.md"), claude);
  const [, description, body = ""] =
    /^---\nname: repo-worker\ndescription: (.*)\n---\n\n([^]*)$/.exec(claude)!;
  assert.equal(
    read(".codex/agents/repo-worker.toml"),
    `name = "repo-worker"\ndescription = "${description}"\ndeveloper_instructions = """\n${body}"""\n`,
  );
  assert.match(body, /\.agents\/worker\.md/);
});
