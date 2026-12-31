import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { sha256 } from "../shared/values.ts";
import { fillWorkerSlots } from "../schema/safe.ts";
import { HQ_ENV, missingNote, resultCell } from "./exec.ts";
import { FLEET_DIR } from "./fleet-file.ts";
import { hqRelative } from "./hq.ts";
import {
  renderTable,
  selectTargets,
  type FleetTarget,
  type HqFleet,
} from "./list.ts";
import { runAll, type RunOne } from "./runner.ts";

/**
 * `orchestrator fleet run --task <file>`: the fan-out, decided by files. For
 * every selected sibling it composes ONE prompt (the HQ's worker
 * rules, then a skill when one is named, then the task), writes it to a file
 * and starts that repository's worker in the repository's own checkout. Who
 * is started, where, with which command and which rules all come from the
 * fleet file and files of the HQ, so the same file and task give
 * the same commands every time; `--dry-run` prints them and starts nothing.
 *
 * A worker is whatever argument list the fleet file's `agents.workers` says:
 * this file knows none by name. It fills the list's two slots and runs it
 * with the runner `fleet exec` uses.
 */

/** Where the HQ keeps its skills: one folder per skill, each with a `SKILL.md`. */
const SKILLS_DIR = ".agents/skills";
/** Where a run keeps each repository's prompt and log, under the HQ; ignored by git. */
const RUNS_DIR = ".orchestrator/agents";

export interface PromptPart {
  /** Which part: the worker rules, the skill, or the task. */
  part: "rules" | "skill" | "task";
  /** The heading the part goes under in the prompt. */
  heading: string;
  /** The file it was read from, relative to the HQ. */
  source: string;
  text: string;
}

export class FleetRunError extends Error {
  readonly exit: 1 | 2;
  readonly usage: boolean;

  constructor(
    message: string,
    /** 2: the command was wrong; 1: it was right and a file it needs is not there. */
    exit: 1 | 2,
    /** The message is followed by the verb's usage line (a wrong flag); without it, the message is the one line printed. */
    usage = false,
  ) {
    super(message);
    this.exit = exit;
    this.usage = usage;
  }
}

/** A `SKILL.md` without its leading `---` block: the body is what a worker is told. */
export function skillBody(text: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

/**
 * The folder an agent file of the HQ is in: the HQ folder, or, for a `.hq/` that does not hold it, the
 * repository around it. An HQ that is a copy of the `hq` repository keeps its rules and skills at its root.
 */
function agentFilesRoot(root: string, file: string): string {
  const around = path.dirname(root);
  return path.basename(root) === FLEET_DIR &&
    !fs.existsSync(path.join(root, file)) &&
    fs.existsSync(path.join(around, file))
    ? around
    : root;
}

/** The skills the HQ has, by folder name, sorted. */
function listSkills(root: string): string[] {
  const dir = path.join(root, SKILLS_DIR);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => fs.existsSync(path.join(dir, n, "SKILL.md")))
    .sort();
}

/** The parts of the prompt, read from the HQ and the task file. */
function readPromptParts(
  loaded: HqFleet,
  opts: { task: string; skill?: string | undefined },
): PromptPart[] {
  const root = loaded.hq.root;
  const agents = loaded.fleet.agents!;
  const rulesPath = path.join(agentFilesRoot(root, agents.rules), agents.rules);
  const read = (p: string): string | null => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  const rules = read(rulesPath);
  if (rules === null)
    throw new FleetRunError(
      `the worker rules file ${agents.rules} is not in the HQ: every worker's prompt starts with it (\`agents.rules\` in the fleet file names it)`,
      1,
    );
  const parts: PromptPart[] = [
    { part: "rules", heading: "Rules", source: agents.rules, text: rules },
  ];
  if (opts.skill !== undefined) {
    const skillsRoot = agentFilesRoot(root, SKILLS_DIR);
    const skills = listSkills(skillsRoot);
    if (!skills.includes(opts.skill))
      throw new FleetRunError(
        `no skill \`${opts.skill}\` in ${SKILLS_DIR}: ${skills.length ? `the skills there are ${skills.join(", ")}` : "the folder holds no skill"}`,
        1,
      );
    const source = `${SKILLS_DIR}/${opts.skill}/SKILL.md`;
    parts.push({
      part: "skill",
      heading: `Skill: ${opts.skill}`,
      source,
      text: skillBody(read(path.join(skillsRoot, source)) ?? ""),
    });
  }
  const taskPath = path.resolve(opts.task);
  const task = read(taskPath);
  if (task === null)
    throw new FleetRunError(`cannot read the task file ${opts.task}`, 1);
  parts.push({
    part: "task",
    heading: "Task",
    source: hqRelative(root, taskPath),
    text: task,
  });
  return parts;
}

/** The prompt: each part under its fixed heading, in order, a blank line between. */
export function composePrompt(parts: readonly PromptPart[]): string {
  return `${parts.map((p) => `# ${p.heading}\n\n${p.text.trim()}`).join("\n\n")}\n`;
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

interface RunPlanRepo {
  name: string;
  /** The worker's directory, relative to the HQ. */
  cwd: string;
  present: boolean;
  /** The worker's name in `agents.workers`. */
  worker: string;
  /** The worker's argument list as the fleet file writes it (slots unfilled). */
  template: readonly string[];
}

export interface RunPlan {
  prompt: {
    text: string;
    bytes: number;
    sha256: string;
    parts: { part: string; source: string; bytes: number; sha256: string }[];
  };
  repos: (RunPlanRepo & { dir: string })[];
}

export interface RunOptions {
  task: string;
  skill?: string | undefined;
  repos?: readonly string[] | undefined;
  /** `--agent`: one worker for every repository, over the fleet file's choice. */
  agent?: string | undefined;
  includeHq: boolean;
}

/** Everything a run needs, decided before anything is written or started. Throws `FleetRunError`. */
export function planRun(loaded: HqFleet, opts: RunOptions): RunPlan {
  const agents = loaded.fleet.agents;
  if (!agents)
    throw new FleetRunError(
      'the fleet file has no `agents:` block, so there is no worker to start. Add one, for example `agents: { default: <name>, workers: { <name>: ["<command>", "{prompt}"] } }` (docs/fleet.md, "agents")',
      2,
    );
  const names = Object.keys(agents.workers);
  if (opts.agent !== undefined && !names.includes(opts.agent))
    throw new FleetRunError(
      `--agent ${opts.agent} is not one of the fleet file's \`agents.workers\` (${names.join(", ")})`,
      2,
      true,
    );
  const { targets, unknown, known } = selectTargets(loaded, {
    repos: opts.repos,
    includeHq: opts.includeHq,
  });
  if (unknown.length)
    throw new FleetRunError(unknownRepos(unknown, known), 2, true);
  const parts = readPromptParts(loaded, opts);
  const text = composePrompt(parts);
  return {
    prompt: {
      text,
      bytes: bytes(text),
      sha256: sha256(text),
      parts: parts.map((p) => ({
        part: p.part,
        source: p.source,
        bytes: bytes(p.text),
        sha256: sha256(p.text),
      })),
    },
    repos: targets.map((t: FleetTarget) => {
      const worker = opts.agent ?? t.agent ?? agents.default;
      return {
        name: t.name,
        cwd: t.path,
        dir: t.dir,
        present: t.present,
        worker,
        template: agents.workers[worker]!,
      };
    }),
  };
}

export function unknownRepos(
  unknown: readonly string[],
  known: readonly string[],
): string {
  return `--repos names ${unknown.map((u) => `\`${u}\``).join(", ")}, which the fleet file does not list (it lists ${known.join(", ")})`;
}

/** The plan as `--dry-run` shows it: no path that depends on where the HQ is, no time, no run id. */
export interface DryRun {
  dryRun: true;
  prompt: {
    bytes: number;
    sha256: string;
    parts: RunPlan["prompt"]["parts"];
  };
  repos: {
    name: string;
    cwd: string;
    present: boolean;
    worker: string;
    argv: string[];
    promptFile: string;
  }[];
}

export function dryRun(plan: RunPlan): DryRun {
  const shown = `<prompt: ${plan.prompt.bytes} bytes, sha256 ${plan.prompt.sha256}>`;
  return {
    dryRun: true,
    prompt: {
      bytes: plan.prompt.bytes,
      sha256: plan.prompt.sha256,
      parts: plan.prompt.parts,
    },
    repos: plan.repos.map((r) => {
      const promptFile = `${RUNS_DIR}/<run id>/${r.name}.prompt.md`;
      return {
        name: r.name,
        cwd: r.cwd,
        present: r.present,
        worker: r.worker,
        argv: [
          r.template[0]!,
          ...r.template.slice(1).map((a) =>
            fillWorkerSlots(a, {
              prompt: shown,
              promptFile: `<hq>/${promptFile}`,
            }),
          ),
        ],
        promptFile,
      };
    }),
  };
}

export function renderDryRun(d: DryRun): string {
  const lines = [
    "dry run: nothing is written and nothing is started",
    `prompt: ${d.prompt.bytes} bytes, sha256 ${d.prompt.sha256}`,
    ...d.prompt.parts.map(
      (p) =>
        `  ${p.part.padEnd(5)}  ${p.source} (${p.bytes} bytes, sha256 ${p.sha256})`,
    ),
  ];
  for (const r of d.repos) {
    lines.push(r.present ? r.name : `${r.name} (not checked out)`);
    lines.push(`  cwd:    ${r.cwd}`);
    lines.push(`  worker: ${r.worker}`);
    lines.push(`  argv:   ${JSON.stringify(r.argv)}`);
    lines.push(`  prompt: ${r.promptFile}`);
  }
  if (d.repos.length === 0) lines.push("no repository selected");
  lines.push(
    ...missingNote(
      d.repos.map((r) => ({
        name: r.name,
        path: r.cwd,
        status: r.present ? "ok" : "missing",
      })),
    ),
  );
  return lines.join("\n");
}

interface RunRow {
  name: string;
  cwd: string;
  worker: string;
  status: "ok" | "failed" | "missing";
  code: number | null;
  /** The worker's output, relative to the HQ; `null` for a repository that was not started. */
  log: string | null;
  error?: string | undefined;
}

export interface RunReport {
  dryRun: false;
  /** This run's id: the name of its folder. */
  run: string;
  /** Where the prompts and logs are, relative to the HQ. */
  dir: string;
  repos: RunRow[];
}

/** `20261127T101502Z-1a2b`: sorts by time, and two runs in one second do not collide. */
function runId(now: Date): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export async function executeRun(
  loaded: HqFleet,
  plan: RunPlan,
  opts: { max: number; env: NodeJS.ProcessEnv; now: Date; run?: RunOne },
): Promise<RunReport> {
  const root = loaded.hq.root;
  const id = runId(opts.now);
  const rel = `${RUNS_DIR}/${id}`;
  const dir = path.join(root, rel);
  fs.mkdirSync(dir, { recursive: true });
  // The folder ignores itself, so an HQ whose own `.gitignore`
  // does not know it still never commits a prompt or a log.
  const ignore = path.join(root, RUNS_DIR.split("/")[0]!, ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");

  const started = plan.repos.filter((r) => r.present);
  const results = await runAll(
    started.map((r) => {
      const promptFile = path.join(dir, `${r.name}.prompt.md`);
      fs.writeFileSync(promptFile, plan.prompt.text);
      return {
        name: r.name,
        argv: [
          r.template[0]!,
          ...r.template
            .slice(1)
            .map((a) =>
              fillWorkerSlots(a, { prompt: plan.prompt.text, promptFile }),
            ),
        ],
        cwd: r.dir,
        env: { ...opts.env, [HQ_ENV]: root },
        logFile: path.join(dir, `${r.name}.log`),
      };
    }),
    opts.max,
    opts.run,
  );
  const byName = new Map(results.map((r) => [r.name, r]));
  return {
    dryRun: false,
    run: id,
    dir: rel,
    repos: plan.repos.map((r) => {
      const res = byName.get(r.name);
      const base = { name: r.name, cwd: r.cwd, worker: r.worker };
      if (!res)
        return { ...base, status: "missing" as const, code: null, log: null };
      return {
        ...base,
        status: res.ok ? ("ok" as const) : ("failed" as const),
        code: res.code,
        log: `${rel}/${r.name}.log`,
        ...(res.error ? { error: res.error } : {}),
      };
    }),
  };
}

export function renderRun(report: RunReport): string {
  if (report.repos.length === 0) return "no repository selected";
  return [
    renderTable(
      ["NAME", "WORKER", "RESULT", "LOG"],
      report.repos.map((r) => [r.name, r.worker, resultCell(r), r.log ?? "-"]),
    ),
    `prompts and logs: ${report.dir}/`,
    ...missingNote(
      report.repos.map((r) => ({
        name: r.name,
        path: r.cwd,
        status: r.status,
      })),
    ),
  ].join("\n");
}
