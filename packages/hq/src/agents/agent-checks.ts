// What every agent tool must find in an HQ, checked: the rules each tool reads, the skills link, the hooks, the siblings'
// skill links, the sandbox script, and the state of each checkout. `hq doctor` prints the findings as its `agents` part,
// `hq status --brief` prints the ones that are not ok. Offline: it reads the fleet's report, the disk and what git knows.
// Where the sandbox script has run, it also reads back the record of the last run and what it left for later: each
// repository's secrets against the environment, its env file on the disk.
import { existsSync } from "node:fs";
import path from "node:path";
import { isObject } from "../../../coordinator/src/client/wire.ts";
import { git, readCheckout, type Checkout } from "../fleet/checkout.ts";
import { hqFolder, type Fleet, type Repository } from "../fleet/fleet.ts";
import { platformOf, saysSandbox } from "./platforms.ts";
import type { Env } from "../launch/programs.ts";
import {
  hashOf,
  isRunning,
  runRecord,
  SANDBOX_SCRIPT_FILE,
  scriptHasRun,
  type RunRecord,
} from "../launch/sandbox-run.ts";
import { lstat, planLinks, real, skillsDirOf } from "./skills.ts";
import { parseJson, plural, readText } from "../shared/text.ts";

const WORKTREES = ".worktrees";
const SANDBOX_SCRIPT = `.hq/${SANDBOX_SCRIPT_FILE}`;

export interface Finding {
  /** `warn`: a person may want to act. `fail`: a rule of the HQ is broken, and `hq doctor` exits 1. */
  level: "ok" | "warn" | "fail";
  message: string;
  /** The same in one short line, for a session's first words (often read on a phone). */
  brief?: string;
}
const ok = (message: string): Finding => ({ level: "ok", message });
const warn = (message: string, brief?: string): Finding => ({
  level: "warn",
  message,
  ...(brief ? { brief } : {}),
});
const fail = (message: string): Finding => ({ level: "fail", message });

/** A fresh render by the engine (`sandbox setup --json`): the script, and each platform's own file by its path. */
export type SandboxRender =
  | { script: string; adapters: Record<string, string> }
  | { error: string };

export interface NamedCheckout {
  name: string;
  dir: string;
  checkout: Checkout | null;
}

/** The HQ's checkout and each sibling's that is here. */
export function readCheckouts(fleet: Fleet): NamedCheckout[] {
  const root = hqFolder(fleet);
  const hq = fleet.repos.find((r) => r.hq)?.name ?? path.basename(root);
  return [
    { name: hq, dir: root },
    ...fleet.repos.filter((r) => !r.hq && r.present),
  ].map(({ name, dir }) => ({ name, dir, checkout: readCheckout(dir) }));
}

/** The checks. `render`: when given, the committed sandbox script is judged against a fresh one. */
export function checkAgentTools(
  fleet: Fleet,
  checkouts: readonly NamedCheckout[],
  { render, env }: { render?: () => SandboxRender; env: Env },
): Finding[] {
  const root = hqFolder(fleet);
  return [
    ...checkHistory(root),
    ...checkRules(root),
    ...checkSkills(fleet, root),
    checkHooks(root),
    ...checkSandboxScript(fleet, root, render),
    ...(existsSync(path.join(fleet.hq.root, SANDBOX_SCRIPT_FILE))
      ? checkSandbox(fleet, env)
      : []),
    ...checkCheckouts(fleet, checkouts),
  ];
}

const checkHistory = (root: string): Finding[] =>
  git(root, "rev-parse", "--is-shallow-repository") === "true"
    ? [
        warn(
          "the HQ is shallow: its checks that read the history and the release tags fail (git fetch --unshallow --tags)",
        ),
      ]
    : [];

/** The rules each tool reads. */
function checkRules(root: string): Finding[] {
  const hasAgents = existsSync(path.join(root, "AGENTS.md"));
  return [
    checkClaudeRules(readText(path.join(root, "CLAUDE.md")), hasAgents),
    checkGeminiRules(readText(path.join(root, ".gemini", "settings.json"))),
  ];
}

function checkClaudeRules(claude: string | null, hasAgents: boolean): Finding {
  if (claude === null)
    return hasAgents
      ? ok("rules: AGENTS.md (no CLAUDE.md: Claude Code reads AGENTS.md)")
      : fail(
          "rules: no AGENTS.md and no CLAUDE.md: no agent reads any rules here (hq standard sync --dir .)",
        );
  if (!hasAgents)
    return warn(
      "rules: CLAUDE.md and no AGENTS.md: Codex and Antigravity read no rules here",
    );
  return /^@AGENTS\.md\s*$/m.test(claude)
    ? ok("rules: CLAUDE.md imports AGENTS.md")
    : fail(
        "rules: CLAUDE.md does not import AGENTS.md: put `@AGENTS.md` on a line of its own, so Claude Code reads the same rules",
      );
}

function checkGeminiRules(settings: string | null): Finding {
  if (settings === null)
    return warn(
      'rules: no .gemini/settings.json: Antigravity reads no rules here (`{ "context": { "fileName": ["AGENTS.md"] } }`)',
    );
  const parsed = parseJson(settings);
  const context = isObject(parsed) ? parsed.context : undefined;
  const names = isObject(context) ? [context.fileName].flat() : [];
  return names.includes("AGENTS.md")
    ? ok("rules: .gemini/settings.json names AGENTS.md")
    : fail(
        "rules: .gemini/settings.json does not name AGENTS.md under context.fileName: Antigravity reads other rules than the other tools",
      );
}

/** The skills folder, the link Claude Code reads it through, and the siblings' skills linked in it. */
function checkSkills(fleet: Fleet, root: string): Finding[] {
  const skills = skillsDirOf(fleet);
  if (!skills) return [warn("skills: the HQ has no .agents/skills folder")];
  const link = path.join(root, ".claude", "skills");
  const shown = path.relative(root, skills);
  return [
    !lstat(link)
      ? warn(
          `skills: no .claude/skills: Claude Code sees no skills here (ln -s ${path.relative(path.dirname(link), skills)} .claude/skills)`,
        )
      : real(link) === skills
        ? ok(`skills: .claude/skills resolves to ${shown}`)
        : fail(
            `skills: .claude/skills does not resolve to ${shown}: Claude Code and the other tools read different skills`,
          ),
    checkSkillLinks(fleet),
  ];
}

function checkSkillLinks(fleet: Fleet): Finding {
  const { clashes, add, remove, keep } = planLinks(fleet);
  if (clashes.length)
    return fail(
      `skills: ${clashes.join(", ")} ${plural(clashes.length, "is", "are")} not a link; move it away, then hq skills sync`,
    );
  if (add.length || remove.length)
    return fail(
      `skills: the siblings' skill links are not current (${add.length} to make, ${remove.length} to remove): hq skills sync`,
    );
  const siblings = [...new Set(keep.map((x) => x.link.split("--")[0]))].sort();
  return ok(
    `skills: ${keep.length} sibling skill ${plural(keep.length, "link")} current${siblings.length ? ` (${siblings.join(", ")})` : ""}`,
  );
}

/** Every `$CLAUDE_PROJECT_DIR/<file>` that a hook command of a Claude Code settings file names. */
export function hookFiles(settings: unknown): string[] {
  const hooks =
    isObject(settings) && isObject(settings.hooks) ? settings.hooks : {};
  const commands = Object.values(hooks)
    .flat()
    .flatMap((matcher) => (isObject(matcher) ? [matcher.hooks].flat() : []))
    .map((hook) => (isObject(hook) ? String(hook.command) : ""));
  const named = commands.flatMap((command) =>
    [...command.matchAll(/\$CLAUDE_PROJECT_DIR\/([^"'\s]+)/g)].map(
      ([, file = ""]) => file,
    ),
  );
  return [...new Set(named)];
}

/** The hooks Claude Code runs. */
function checkHooks(root: string): Finding {
  const text = readText(path.join(root, ".claude", "settings.json"));
  if (text === null)
    return warn(
      "hooks: no .claude/settings.json: Claude Code runs no hook here",
    );
  const settings = parseJson(text);
  if (settings === undefined)
    return fail("hooks: .claude/settings.json is not JSON");
  const files = hookFiles(settings);
  const missing = files.filter((f) => !existsSync(path.join(root, f)));
  return missing.length
    ? fail(
        `hooks: .claude/settings.json names ${missing.join(", ")}, which ${plural(missing.length, "is", "are")} not there`,
      )
    : ok(
        `hooks: ${files.length} hook ${plural(files.length, "file")} named in .claude/settings.json, every one present`,
      );
}

/** The committed sandbox script and the platforms' own files, against a fresh render when one is given. */
function checkSandboxScript(
  fleet: Fleet,
  root: string,
  render?: () => SandboxRender,
): Finding[] {
  const script = readText(path.join(fleet.hq.root, SANDBOX_SCRIPT_FILE));
  if (script === null)
    return [
      ok(
        `sandbox: no ${SANDBOX_SCRIPT} (hq sandbox setup --out ${SANDBOX_SCRIPT} renders one when a sandbox runs this HQ)`,
      ),
    ];
  if (!render) return [];
  const fresh = render();
  if ("error" in fresh)
    return [
      warn(
        `sandbox: ${SANDBOX_SCRIPT} not checked against a fresh render: ${fresh.error}`,
      ),
    ];
  return [
    fresh.script === script
      ? ok(`sandbox: ${SANDBOX_SCRIPT} is what the fleet renders to`)
      : fail(
          `sandbox: ${SANDBOX_SCRIPT} is stale: hq sandbox setup --out ${SANDBOX_SCRIPT}`,
        ),
    ...Object.entries(fresh.adapters).flatMap(([file, text]) => {
      const committed = readText(path.join(root, file));
      if (committed === null) return [];
      return committed === text
        ? ok(`sandbox: ${file} is what the fleet renders to`)
        : warn(
            `sandbox: ${file} is stale: hq sandbox setup --platform antigravity --out ${file}`,
          );
    }),
  ];
}

/**
 * What the sandbox script left, read from the environment and the disk, never from a log of its run. Nothing
 * where it has not run and the environment says no sandbox (a laptop, a pod).
 */
function checkSandbox(fleet: Fleet, env: Env): Finding[] {
  if (!scriptHasRun(env))
    return saysSandbox(env)
      ? [
          warn(
            `sandbox: ${SANDBOX_SCRIPT} has not run here (bash ${SANDBOX_SCRIPT})`,
          ),
        ]
      : [];
  const record = runRecord(env);
  return [
    ...(record ? checkLastRun(fleet, record, env) : []),
    ...fleet.repos
      .filter((r) => !r.hq && r.kind !== "disabled" && r.present)
      .flatMap((r) => checkSetUp(r, record, env)),
  ];
}

/** What the last run says of itself: that it failed or did not finish, what it warned, that it is slow. */
function checkLastRun(fleet: Fleet, record: RunRecord, env: Env): Finding[] {
  const out: Finding[] = [];
  const steps = Object.keys(record.steps);
  const done = steps.length ? `done: ${steps.join(", ")}` : "at its first step";
  if (record.status === "failed")
    out.push(
      fail(
        `sandbox: the last run of ${SANDBOX_SCRIPT} failed (${record.updated}): ${record.error || "the log says why"}; its log is ${record.log}`,
      ),
    );
  if (record.status === "running")
    out.push(
      warn(
        isRunning(record)
          ? `sandbox: being set up now (${done}); --in and --up wait for it; its log is ${record.log}`
          : `sandbox: the last run of ${SANDBOX_SCRIPT} stopped before its end (${done}): bash ${SANDBOX_SCRIPT}; its log is ${record.log}`,
      ),
    );
  // A snapshot holds what the script of its day made: the script the checkout carries now may do more.
  const script = readText(path.join(fleet.hq.root, SANDBOX_SCRIPT_FILE));
  if (
    record.status !== "running" &&
    script !== null &&
    hashOf(script) !== record.script
  )
    out.push(
      warn(
        `sandbox: ${SANDBOX_SCRIPT} has changed since it last ran here: bash ${SANDBOX_SCRIPT}`,
      ),
    );
  for (const w of record.warnings)
    out.push(warn(`sandbox: the last run warned: ${w}`));
  const window = platformOf(env)?.setupWindowSeconds;
  if (window && record.seconds > window)
    out.push(
      warn(
        `sandbox: the last run took ${record.seconds} s: this platform keeps the snapshot only when the setup script finishes within ${window} s (the record's \`steps\` say where the time went)`,
      ),
    );
  return out;
}

/** Whether the script set one repository up. Only what its dev-container file names an env file for is read back. */
function checkSetUp(
  { name, dir, env: declared }: Repository,
  record: RunRecord | null,
  env: Env,
): Finding[] {
  if (!declared) return [];
  const { file, secrets, swapped } = declared;
  const missing = secrets.filter((s) => !env[s]);
  const failed = record?.repos.find(
    (r) => r.name === name && r.state === "failed",
  );
  const out = [
    failed
      ? fail(
          `${name}: its setup failed in the last run${failed.why ? `: ${failed.why}` : ""} (fix it, then bash ${SANDBOX_SCRIPT})`,
        )
      : missing.length
        ? warn(
            `${name}: left for later, these secrets are not set in this environment: ${missing.join(", ")} (set them as the environment's own variables, never in a conversation, then bash ${SANDBOX_SCRIPT})`,
            `${name}: left for later until the environment has ${missing.join(", ")} (set there, never in chat; then bash ${SANDBOX_SCRIPT})`,
          )
        : existsSync(path.join(dir, file))
          ? ok(`${name}: env file ${file} written`)
          : warn(
              `${name}: env file ${file} not written (bash ${SANDBOX_SCRIPT})`,
            ),
  ];
  // A credential for another host is a token in the env file and the platform's proxy holds the value:
  // the one thing in the sandbox no file or variable can say is whether the platform has it, so it is said.
  if (swapped.length) {
    const held = swapped.map(
      (s) =>
        `${s.name} (${s.hosts.join(", ")}${s.headers.length ? `, header ${s.headers.join(", ")}` : ""})`,
    );
    out.push(
      warn(
        `${name}: the values behind ${held.join("; ")} are held by the platform's proxy, not here: save each as the environment's network secret for its host (in Claude Code on the web, the credential form), never in a conversation`,
        `${name}: ${swapped.map((s) => s.name).join(", ")} ${plural(swapped.length, "is", "are")} the platform's to hold; hq doctor names the hosts`,
      ),
    );
  }
  return out;
}

/** The worktrees of a checkout that `hq worktree` did not make: the ones outside `<layout>/.worktrees/`. */
function strayWorktrees(dir: string, layoutRoot: string): string[] {
  const managed = path.join(real(layoutRoot) ?? layoutRoot, WORKTREES);
  return (git(dir, "worktree", "list", "--porcelain") ?? "")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .filter((at) => {
      const place = real(at) ?? at;
      return place !== real(dir) && !place.startsWith(managed + path.sep);
    });
}

/** Each checkout: behind the trunk, stray worktrees. */
const checkCheckouts = (
  fleet: Fleet,
  checkouts: readonly NamedCheckout[],
): Finding[] =>
  checkouts.flatMap(({ name, dir, checkout }) =>
    checkout
      ? [
          ...(checkout.behind
            ? [
                warn(
                  `${name}: ${checkout.branch ?? "(detached)"} is ${checkout.behind} behind ${checkout.trunk} (git fetch, then rebase)`,
                ),
              ]
            : []),
          ...strayWorktrees(dir, fleet.layout.root).map((w) =>
            warn(
              `${name}: worktree ${w} was made by hand; hq worktree makes them under ${path.join(fleet.layout.root, WORKTREES)}`,
            ),
          ),
        ]
      : [],
  );

/** One line of a checkout's state, for `hq status --brief`. */
export function checkoutLine({ name, checkout: c }: NamedCheckout): string {
  if (!c) return `${name}: not a git checkout`;
  const distance =
    c.trunk === null
      ? "its trunk not fetched"
      : c.ahead || c.behind
        ? `${c.ahead} ahead, ${c.behind} behind ${c.trunk}`
        : `at ${c.trunk}`;
  const edits = c.uncommitted
    ? `${c.uncommitted} changed ${plural(c.uncommitted, "file")}`
    : "clean";
  return `${name}: ${c.branch ?? "(detached)"}, ${distance}, ${edits}`;
}
