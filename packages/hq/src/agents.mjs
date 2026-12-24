// What every agent tool must find in an HQ, checked: the rules each tool reads, the skills link, the
// hooks, the siblings' skill links, the sandbox script, and the state of each checkout (its branch, how
// far behind the trunk, worktrees made by hand). `hq doctor` prints the findings as its `agents` part,
// `hq status --brief` prints the ones that are not ok and the checkouts' state. Offline: no fetch, no
// network; it reads `fleet list --json`'s report and the disk, and runs git for what git knows. Where
// the sandbox script has run (or a sandbox says so in its environment), it also reads back the record
// of the script's last run (`<state>/last.json`: what failed, what it warned, how long it took) and what
// it left for later: each repository's secrets against the environment, its env file on the disk.
//
// A finding is `{ level, message, brief? }`: `ok`, `warn` (a person may want to act) or `fail` (a rule of the
// HQ is broken, and `hq doctor` exits 1). `brief` is the same finding in one short line, for the session's
// first words (often read on a phone); the doctor prints the whole message.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SANDBOX_SCRIPT_FILE } from "./next.mjs";
import { PLATFORMS, platformOf } from "./platforms.mjs";
import { hqRepoDir, lstat, planLinks, real, skillsDirOf } from "./skills.mjs";

const WORKTREES = ".worktrees";
const SANDBOX_SCRIPT = `.hq/${SANDBOX_SCRIPT_FILE}`;
// What a sandbox says of itself in its environment (the engine's `where` reads the same names), and the
// folder the sandbox script keeps its markers in (its `HQ_SANDBOX_STATE`).
const SANDBOX_MARKERS = [
  ...PLATFORMS.map((p) => p.marker),
  "GITHUB_ACTIONS",
  "CI",
];
const sandboxState = (env) => env.HQ_SANDBOX_STATE || "/var/lib/hq-sandbox";

/** The record the sandbox script wrote of its last full run, or null where there is none. */
export function runRecord(env = process.env) {
  const record = readJson(path.join(sandboxState(env), "last.json"));
  return record?.version === 1 && typeof record.status === "string"
    ? record
    : null;
}

/** Whether the sandbox script has run here. */
export const scriptHasRun = (env = process.env) =>
  existsSync(sandboxState(env));

/** Whether the process that wrote a `running` record is still there. */
function runAlive(record) {
  if (!Number.isInteger(record.pid)) return false;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** The steps a run has behind it, as words. */
const stepsDone = (record) => {
  const done = Object.keys(record.steps ?? {});
  return done.length ? `done: ${done.join(", ")}` : "at its first step";
};

/** What the last run says of itself: that it failed or did not finish, what it warned, that it is slow. */
function recordFindings(record, env, script) {
  if (!record) return [];
  const out = [];
  const add = (level, message) => out.push({ level, message });
  if (record.status === "failed")
    add(
      "fail",
      `sandbox: the last run of ${SANDBOX_SCRIPT} failed (${record.updated}): ${record.error || "the log says why"}; its log is ${record.log}`,
    );
  else if (record.status === "running")
    add(
      "warn",
      runAlive(record)
        ? `sandbox: being set up now (${stepsDone(record)}); --in and --up wait for it; its log is ${record.log}`
        : `sandbox: the last run of ${SANDBOX_SCRIPT} stopped before its end (${stepsDone(record)}): bash ${SANDBOX_SCRIPT}; its log is ${record.log}`,
    );
  // A snapshot holds what the script of its day made: the script the checkout carries now may do more.
  if (record.status !== "running" && record.script && script !== null) {
    const now = createHash("sha256").update(script).digest("hex");
    if (now !== record.script)
      add(
        "warn",
        `sandbox: ${SANDBOX_SCRIPT} has changed since it last ran here: bash ${SANDBOX_SCRIPT}`,
      );
  }
  for (const w of record.warnings ?? [])
    add("warn", `sandbox: the last run warned: ${w}`);
  const window = platformOf(env, true)?.setupWindowSeconds;
  if (window && record.seconds > window)
    add(
      "warn",
      `sandbox: the last run took ${record.seconds} s: this platform keeps the snapshot only when the setup script finishes within ${window} s (the record's \`steps\` say where the time went)`,
    );
  return out;
}

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
};
function git(cwd, args) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 20_000,
    env: GIT_ENV,
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim() };
}
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};
const read = (p) => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

/** Every `$CLAUDE_PROJECT_DIR/<file>` a Claude Code settings file's hook commands name. */
export function hookFiles(settings) {
  const files = new Set();
  const events =
    settings?.hooks && typeof settings.hooks === "object"
      ? Object.values(settings.hooks)
      : [];
  for (const matchers of events)
    for (const m of Array.isArray(matchers) ? matchers : [])
      for (const h of Array.isArray(m?.hooks) ? m.hooks : [])
        for (const found of String(h?.command ?? "").matchAll(
          /\$CLAUDE_PROJECT_DIR\/([^"'\s]+)/g,
        ))
          files.add(found[1]);
  return [...files];
}

/**
 * The state of one checkout: `{ dir, branch, ahead, behind, trunk, dirty, strays }`. `trunk` is
 * `origin/HEAD`'s branch when the remote has told git, else `origin/main`; `ahead`/`behind` are null when
 * there is no such ref (nothing fetched yet). `strays` are this repository's worktrees outside
 * `<root>/.worktrees/` (made by hand, not by `hq worktree`). Null when `dir` is not a git checkout.
 */
export function checkoutState(dir, root) {
  const top = git(dir, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return null;
  const branch = git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const head = git(dir, [
    "symbolic-ref",
    "-q",
    "--short",
    "refs/remotes/origin/HEAD",
  ]);
  const trunk = head.code === 0 && head.out ? head.out : "origin/main";
  const counts = git(dir, [
    "rev-list",
    "--left-right",
    "--count",
    `HEAD...${trunk}`,
  ]);
  const [ahead, behind] =
    counts.code === 0 ? counts.out.split(/\s+/).map(Number) : [null, null];
  const status = git(dir, ["status", "--porcelain"]);
  const dirty =
    status.code === 0 ? status.out.split("\n").filter(Boolean).length : 0;
  const strays = [];
  const list = git(dir, ["worktree", "list", "--porcelain"]);
  const managed =
    real(path.join(root, WORKTREES)) ?? path.join(root, WORKTREES);
  for (const line of list.out.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const at = line.slice("worktree ".length);
    if (real(at) === real(top.out)) continue;
    if ((real(at) ?? at).startsWith(managed + path.sep)) continue;
    strays.push(at);
  }
  return {
    dir,
    branch: branch.code === 0 ? branch.out : "(detached)",
    ahead,
    behind,
    trunk,
    dirty,
    strays,
  };
}

/** One line of a checkout's state, for `hq status --brief`. */
export function stateLine(name, s) {
  if (!s) return `${name}: not a git checkout`;
  const vs =
    s.behind === null
      ? `${s.trunk} not fetched`
      : s.ahead === 0 && s.behind === 0
        ? `at ${s.trunk}`
        : `${s.ahead} ahead, ${s.behind} behind ${s.trunk}`;
  const dirty = s.dirty
    ? `${s.dirty} changed file${s.dirty === 1 ? "" : "s"}`
    : "clean";
  return `${name}: ${s.branch}, ${vs}, ${dirty}${s.strays.length ? `, ${s.strays.length} stray worktree${s.strays.length === 1 ? "" : "s"}` : ""}`;
}

/**
 * What the sandbox script left, read from the environment and the disk, never from a log of its run:
 * nothing where it has not run and no sandbox marker is set (a laptop, a pod); where a sandbox says so
 * and it has not run, that; else, for each checked-out repository the script sets up (an enabled entry that
 * is not the HQ) whose dev-container file names an env file (`fleet list --json`'s `env`), the secrets not
 * set in the environment, or whether the file is written.
 */
function sandboxFindings(list, env) {
  const ran = scriptHasRun(env);
  if (!ran && !SANDBOX_MARKERS.some((m) => env[m])) return [];
  if (!ran)
    return [
      {
        level: "warn",
        message: `sandbox: ${SANDBOX_SCRIPT} has not run here (bash ${SANDBOX_SCRIPT})`,
      },
    ];
  const record = runRecord(env);
  const out = recordFindings(
    record,
    env,
    read(path.join(list.hq.root, SANDBOX_SCRIPT_FILE)),
  );
  const failed = new Map(
    (record?.repos ?? [])
      .filter((r) => r.state === "failed")
      .map((r) => [r.name, r.why]),
  );
  // The script sets up the enabled entries that are not the HQ: the same ones are read back.
  for (const r of list.repos ?? []) {
    if (
      r.hq ||
      r.kind === "disabled" ||
      !r.env ||
      r.present === false ||
      !r.dir
    )
      continue;
    const missing = r.env.secrets.filter((s) => !env[s]);
    if (failed.has(r.name))
      out.push({
        level: "fail",
        message: `${r.name}: its setup failed in the last run${failed.get(r.name) ? `: ${failed.get(r.name)}` : ""} (fix it, then bash ${SANDBOX_SCRIPT})`,
      });
    else if (missing.length)
      out.push({
        level: "warn",
        message: `${r.name}: left for later, these secrets are not set in this environment: ${missing.join(", ")} (set them as the environment's own variables, never in a conversation, then bash ${SANDBOX_SCRIPT})`,
        brief: `${r.name}: left for later until the environment has ${missing.join(", ")} (set there, never in chat; then bash ${SANDBOX_SCRIPT})`,
      });
    else if (!existsSync(path.join(r.dir, r.env.file)))
      out.push({
        level: "warn",
        message: `${r.name}: env file ${r.env.file} not written (bash ${SANDBOX_SCRIPT})`,
      });
    else
      out.push({
        level: "ok",
        message: `${r.name}: env file ${r.env.file} written`,
      });
    // A credential for another host is a token in the env file and the platform's proxy holds the value:
    // the one thing in the sandbox no file or variable can say is whether the platform has it, so it is said.
    if (r.env.swapped.length)
      out.push({
        level: "warn",
        message: `${r.name}: the values behind ${r.env.swapped.map((s) => `${s.name} (${s.hosts.join(", ")}${s.headers.length ? `, header ${s.headers.join(", ")}` : ""})`).join("; ")} are held by the platform's proxy, not here: save each as the environment's network secret for its host (in Claude Code on the web, the credential form), never in a conversation`,
        brief: `${r.name}: ${r.env.swapped.map((s) => s.name).join(", ")} ${r.env.swapped.length === 1 ? "is" : "are"} the platform's to hold; hq doctor names the hosts`,
      });
  }
  return out;
}

/**
 * The checks. `list` is `fleet list --json`'s report; `render`, when given, is `() => { script } | { error }`,
 * a fresh render of the sandbox script by the engine (absent: the script is not judged against one);
 * `env` is the environment the sandbox's markers and the secrets are read from by name. Returns
 * `{ findings, states }`, `states` being `[{ name, state }]` for the HQ and each checked-out sibling.
 */
export function agentChecks(list, { render, env = process.env } = {}) {
  const findings = [];
  const add = (level, message) => findings.push({ level, message });
  const repo = hqRepoDir(list);
  if (
    repo &&
    git(repo, ["rev-parse", "--is-shallow-repository"]).out === "true"
  )
    add(
      "warn",
      "the HQ is shallow: its checks that read the history and the release tags fail (git fetch --unshallow --tags)",
    );
  const at = (...p) => path.join(repo, ...p);

  // The rules each tool reads.
  const hasAgents = existsSync(at("AGENTS.md"));
  const claude = read(at("CLAUDE.md"));
  if (claude !== null && hasAgents) {
    if (/^@AGENTS\.md\s*$/m.test(claude))
      add("ok", "rules: CLAUDE.md imports AGENTS.md");
    else
      add(
        "fail",
        "rules: CLAUDE.md does not import AGENTS.md: put `@AGENTS.md` on a line of its own, so Claude Code reads the same rules",
      );
  } else if (claude === null && hasAgents)
    add("ok", "rules: AGENTS.md (no CLAUDE.md: Claude Code reads AGENTS.md)");
  else if (claude !== null)
    add(
      "warn",
      "rules: CLAUDE.md and no AGENTS.md: Codex and Antigravity read no rules here",
    );
  else
    add(
      "fail",
      "rules: no AGENTS.md and no CLAUDE.md: no agent reads any rules here (hq standard sync --dir .)",
    );
  const gemini = at(".gemini", "settings.json");
  if (existsSync(gemini)) {
    const names = readJson(gemini)?.context?.fileName;
    const list2 = Array.isArray(names)
      ? names
      : typeof names === "string"
        ? [names]
        : [];
    if (list2.includes("AGENTS.md"))
      add("ok", "rules: .gemini/settings.json names AGENTS.md");
    else
      add(
        "fail",
        "rules: .gemini/settings.json does not name AGENTS.md under context.fileName: Antigravity reads other rules than the other tools",
      );
  } else
    add(
      "warn",
      'rules: no .gemini/settings.json: Antigravity reads no rules here (`{ "context": { "fileName": ["AGENTS.md"] } }`)',
    );

  // The skills folder, and the link Claude Code reads it through.
  const skills = skillsDirOf(list);
  const link = at(".claude", "skills");
  const linkSt = lstat(link);
  if (!skills) add("warn", "skills: the HQ has no .agents/skills folder");
  else if (!linkSt)
    add(
      "warn",
      `skills: no .claude/skills: Claude Code sees no skills here (ln -s ${path.relative(path.dirname(link), skills)} .claude/skills)`,
    );
  else if (real(link) === skills)
    add(
      "ok",
      `skills: .claude/skills resolves to ${path.relative(repo, skills)}`,
    );
  else
    add(
      "fail",
      `skills: .claude/skills does not resolve to ${path.relative(repo, skills)}: Claude Code and the other tools read different skills`,
    );

  // The siblings' skills, linked.
  if (skills) {
    const plan = planLinks(list);
    const siblings = new Set(
      [...plan.keep, ...plan.add].map((x) => x.link.split("--")[0]),
    );
    if (plan.clashes.length)
      add(
        "fail",
        `skills: ${plan.clashes.join(", ")} ${plan.clashes.length === 1 ? "is" : "are"} not a link; move it away, then hq skills sync`,
      );
    else if (plan.add.length || plan.remove.length)
      add(
        "fail",
        `skills: the siblings' skill links are not current (${plan.add.length} to make, ${plan.remove.length} to remove): hq skills sync`,
      );
    else
      add(
        "ok",
        `skills: ${plan.keep.length} sibling skill link${plan.keep.length === 1 ? "" : "s"} current${siblings.size ? ` (${[...siblings].sort().join(", ")})` : ""}`,
      );
  }

  // The hooks Claude Code runs.
  const settingsFile = at(".claude", "settings.json");
  if (existsSync(settingsFile)) {
    const settings = readJson(settingsFile);
    if (settings === undefined)
      add("fail", "hooks: .claude/settings.json is not JSON");
    else {
      const files = hookFiles(settings);
      const missing = files.filter((f) => !existsSync(at(f)));
      if (missing.length)
        add(
          "fail",
          `hooks: .claude/settings.json names ${missing.join(", ")}, which ${missing.length === 1 ? "is" : "are"} not there`,
        );
      else
        add(
          "ok",
          `hooks: ${files.length} hook file${files.length === 1 ? "" : "s"} named in .claude/settings.json, every one present`,
        );
    }
  } else
    add(
      "warn",
      "hooks: no .claude/settings.json: Claude Code runs no hook here",
    );

  // The sandbox script: against a fresh render when one is given, and what it left where it runs.
  const script = path.join(list.hq.root, SANDBOX_SCRIPT_FILE);
  // One render serves the script and every platform file.
  let once;
  const rendered = () => (once ??= render?.());
  if (!existsSync(script))
    add(
      "ok",
      `sandbox: no ${SANDBOX_SCRIPT} (hq sandbox setup --out ${SANDBOX_SCRIPT} renders one when a sandbox runs this HQ)`,
    );
  else {
    const fresh = rendered();
    if (fresh?.error)
      add(
        "warn",
        `sandbox: ${SANDBOX_SCRIPT} not checked against a fresh render: ${fresh.error}`,
      );
    else if (fresh && fresh.script === read(script))
      add("ok", `sandbox: ${SANDBOX_SCRIPT} is what the fleet renders to`);
    else if (fresh)
      add(
        "fail",
        `sandbox: ${SANDBOX_SCRIPT} is stale: hq sandbox setup --out ${SANDBOX_SCRIPT}`,
      );
    findings.push(...sandboxFindings(list, env));
  }
  // A platform's own file (Antigravity's environment file) is rendered from the same fleet: a
  // committed one that differs from a fresh render is stale. A render that failed is said above.
  const adapters = existsSync(script) ? rendered()?.adapters : undefined;
  for (const [file, fresh] of Object.entries(adapters ?? {})) {
    const committed = read(path.join(repo, file));
    if (committed === null) continue;
    if (committed === fresh)
      add("ok", `sandbox: ${file} is what the fleet renders to`);
    else
      add(
        "warn",
        `sandbox: ${file} is stale: hq sandbox setup --platform antigravity --out ${file}`,
      );
  }

  // Each checkout: behind the trunk, stray worktrees.
  const root = list.layout?.root ?? path.dirname(repo);
  const states = [];
  const hqName = list.repos?.find((r) => r.hq)?.name ?? path.basename(repo);
  const seen = new Set();
  for (const r of [
    { name: hqName, dir: repo },
    ...(list.repos ?? []).filter((r) => !r.hq && r.present !== false && r.dir),
  ]) {
    if (seen.has(r.dir)) continue;
    seen.add(r.dir);
    const s = checkoutState(r.dir, root);
    states.push({ name: r.name, state: s });
    if (!s) continue;
    if (s.behind)
      add(
        "warn",
        `${r.name}: ${s.branch} is ${s.behind} behind ${s.trunk} (git fetch, then rebase)`,
      );
    for (const w of s.strays)
      add(
        "warn",
        `${r.name}: worktree ${w} was made by hand; hq worktree makes them under ${path.join(root, WORKTREES)}`,
      );
  }
  return { findings, states };
}
