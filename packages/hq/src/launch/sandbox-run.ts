// The HQ's setup script in a sandbox (`.hq/sandbox-setup.sh`): the record it keeps of its last run, whether it has to
// run in full here, and the run itself. Two callers share it: `hq ready`, which every agent runs first on every platform,
// and Claude Code's SessionStart hook, which gets there earlier where a platform runs hooks at all.
//
//   the script has run, and it is this text   its services are started (`--start`, a few seconds)
//   it never ran, stopped, or has changed     it runs in full, in a session of its own, so it goes on when
//                                             the caller has waited long enough
//   a run of it failed, and it is this text   nothing is run again: the record says what failed
//
// It imports nothing but Node, because it runs before anything is installed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** The script's file name inside the HQ's `.hq/` folder. */
export const SANDBOX_SCRIPT_FILE = "sandbox-setup.sh";

/** What a run did with one repository. `left`: not set up, and `why` says what it waits for. */
interface RepositoryRun {
  name: string;
  state: "ok" | "cloned" | "left" | "failed";
  why: string;
}

/** `<state>/last.json`, written by the script (packages/orchestrator/src/runtime/in-place/parts.ts). */
export interface RunRecord {
  version: 1;
  status: "running" | "ok" | "failed";
  /** The SHA-256 of the script's text. */
  script: string;
  pid: number;
  error: string;
  updated: string;
  seconds: number;
  /** The steps that ended, with the seconds each took. */
  steps: Record<string, number>;
  log: string;
  repos: RepositoryRun[];
  warnings: string[];
}

type Env = NodeJS.ProcessEnv;

/** The folder the script keeps its record and its markers in. */
const stateDir = (env: Env) => env.HQ_SANDBOX_STATE || "/var/lib/hq-sandbox";

/** Whether the script has run here. */
export const scriptHasRun = (env: Env) => existsSync(stateDir(env));

/** The record of the last full run, or null where there is none. */
export function runRecord(env: Env): RunRecord | null {
  try {
    const record: RunRecord = JSON.parse(
      readFileSync(path.join(stateDir(env), "last.json"), "utf8"),
    );
    return record.version === 1 ? record : null;
  } catch {
    return null;
  }
}

/** Whether a run is at it now: a record says `running` too when its process was stopped. */
export function isRunning(record: RunRecord | null): boolean {
  if (record?.status !== "running") return false;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (e) {
    return e instanceof Error && "code" in e && e.code === "EPERM";
  }
}

export const hashOf = (script: string | Buffer) =>
  createHash("sha256").update(script).digest("hex");

/** Why the script has to run in full here, or null. A failed run of the same text is a person's to look at. */
export function staleBecause(
  record: RunRecord | null,
  script: string,
): string | null {
  if (!record) return "it had not run here";
  if (record.status === "running")
    return isRunning(record) ? null : "its last run stopped before its end";
  return record.script === hashOf(readFileSync(script))
    ? null
    : "it has changed since it last ran here";
}

/** Runs the script in full, apart from the caller, and waits at most `waitS` seconds. */
export async function runInFull(
  script: string,
  { cwd, env, waitS }: { cwd: string; env: Env; waitS: number },
): Promise<{ ended: boolean; seconds: number }> {
  const child = spawn("bash", [script], {
    cwd,
    env,
    detached: true,
    stdio: "ignore",
  });
  const began = Date.now();
  const ended = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), waitS * 1000);
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", done);
    child.once("error", done);
  });
  child.unref();
  return { ended, seconds: Math.round((Date.now() - began) / 1000) };
}

/** Starts the services again (`--start`). -> null, or the last line of what went wrong. */
export function startServices(
  script: string,
  { cwd, env }: { cwd: string; env: Env },
): string | null {
  const r = spawnSync("bash", [script, "--start"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 45_000,
  });
  if (r.status === 0) return null;
  return (
    r.error?.message ??
    (r.stderr.trim().split("\n").at(-1) || `exit ${r.status}`)
  );
}
