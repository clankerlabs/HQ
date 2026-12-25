// Bringing a sandbox up from the HQ's setup script (`.hq/sandbox-setup.sh`): whether it has to run in full
// here, and the run itself, apart from whoever asked for it. Two callers share it: `hq ready`, which every
// agent runs first on every platform, and Claude Code's SessionStart hook, which gets there earlier where
// a platform runs hooks at all.
//
//   the script has run, and it is this text   its services are started (`--start`, a few seconds)
//   it never ran, stopped, or has changed     it runs in full, in a session of its own, so it goes on when
//                                             the caller has waited long enough
//   a run of it failed, and it is this text   nothing is run again: the record says what failed
//
// Plain Node, no dependency: it runs before anything is installed.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** The folder the script keeps its record and its markers in. */
export const stateDir = (env = process.env) =>
  env.HQ_SANDBOX_STATE || "/var/lib/hq-sandbox";

/** Whether the process of a `running` record is still there. */
export function runAlive(record) {
  if (!Number.isInteger(record?.pid)) return false;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Why the script has to run in full here, or null. A failed run of the same text is a person's to look at. */
export function staleBecause(record, script) {
  if (!record) return "it had not run here";
  if (record.status === "running")
    return runAlive(record) ? null : "its last run stopped before its end";
  const now = createHash("sha256").update(readFileSync(script)).digest("hex");
  return record.script === now ? null : "it has changed since it last ran here";
}

/** Run the script in full, apart from the caller, and wait at most `waitS` seconds. `{ ended, seconds }`. */
export async function runInFull(script, { cwd, env = process.env, waitS }) {
  const child = spawn("bash", [script], {
    cwd,
    env,
    detached: true,
    stdio: "ignore",
  });
  const began = Date.now();
  let timer;
  const ended = await Promise.race([
    new Promise((resolve) => {
      child.once("exit", () => resolve(true));
      child.once("error", () => resolve(true));
    }),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), waitS * 1000);
    }),
  ]);
  clearTimeout(timer);
  child.unref();
  return { ended, seconds: Math.round((Date.now() - began) / 1000) };
}

/** Start the services again (`--start`): null, or the last line of what went wrong. */
export function startServices(script, { cwd, env = process.env }) {
  const r = spawnSync("bash", [script, "--start"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 45_000,
  });
  return r.status === 0
    ? null
    : ((r.stderr || r.error?.message || "").trim().split("\n").at(-1) ??
        `exit ${r.status}`);
}
