import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as yaml from "yaml";
import { tempDir } from "@clankerlabs/common/testing";

const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** One step of a workflow job or of a composite action, as the YAML holds it. */
type ActionStep = {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  shell?: string;
  "working-directory"?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  /** Set by {@link loadAction}: the folder of the action this step belongs to (`GITHUB_ACTION_PATH`). */
  actionPath?: string;
};

/**
 * A composite action of this repository (`.github/actions/<name>/action.yml`): its parsed
 * document and its steps, each carrying the folder it runs from, so
 * {@link runWorkflowStep} can execute one of them with `GITHUB_ACTION_PATH` set the way
 * the runner sets it.
 */
export function loadAction(name: string) {
  const dir = path.join(ROOT, ".github", "actions", name);
  const file = path.join(dir, "action.yml");
  const raw = fs.readFileSync(file, "utf8");
  const doc = yaml.parse(raw) as {
    inputs: Record<string, { required?: boolean; default?: string }>;
    outputs?: Record<string, { value: string }>;
    runs: { using: string; steps: ActionStep[] };
  };
  const steps = doc.runs.steps.map((s) => ({ ...s, actionPath: dir }));
  const named = (prefix: string) => {
    const i = steps.findIndex((s) => (s.name ?? "").startsWith(prefix));
    if (i < 0) throw new Error(`no step named ${prefix} in ${name}`);
    return { i, step: steps[i]! };
  };
  return { dir, file, raw, doc, steps, named };
}

/**
 * Executes the `run:` body of ONE workflow step (or one step of a composite action,
 * from {@link loadAction}) under bash, the way the runner
 * does (`GITHUB_OUTPUT` and `GITHUB_ENV` are files, the step's own `env:` is the
 * `env` argument, `GITHUB_ACTION_PATH` is the action's folder), and returns what it
 * exited with, printed and wrote.
 *
 * A guard test for a workflow step uses this to RUN the step, not to match its
 * text: a regex over the YAML cannot show that a failing call fails the job.
 * Put stand-in binaries on `PATH` through `env.PATH` for the step's tools.
 */
export function runWorkflowStep(
  step: { run?: string; actionPath?: string },
  env: Record<string, string>,
) {
  const dir = tempDir("workflow-step-");
  const files = {
    GITHUB_OUTPUT: path.join(dir, "output"),
    GITHUB_ENV: path.join(dir, "env"),
    RUNNER_TEMP: dir,
  };
  for (const f of [files.GITHUB_OUTPUT, files.GITHUB_ENV])
    fs.writeFileSync(f, "");
  const r = spawnSync("bash", ["-c", step.run!], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      ...files,
      ...(step.actionPath ? { GITHUB_ACTION_PATH: step.actionPath } : {}),
      ...env,
    },
  });
  return {
    status: r.status,
    out: r.stdout + r.stderr,
    output: fs.readFileSync(files.GITHUB_OUTPUT, "utf8"),
    envFile: fs.readFileSync(files.GITHUB_ENV, "utf8"),
    dir,
  };
}
