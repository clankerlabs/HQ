// `hq ready`: the first command of a session, on every platform and in every layout. A platform may run the
// HQ's hooks or not, may start the session in the HQ, above it or in a repository next to it, and may bring
// back an old snapshot; this one command gets each of them to the same place and says, repository by
// repository, what is ready and what is not, with the step that changes it. Nothing it does depends on a
// hook, and a hook that ran before it only leaves it less to do.
//
// This file is the judgement, from the fleet's report, the script's record and the disk; it runs nothing.
// `hq.mjs` does the work first (the HQ's dependencies, the sandbox script).
//
// The states of a repository:
//   ready              checked out and, in a sandbox, set up
//   setting-up         the sandbox script is at it now
//   not-checked-out    the fleet lists it and it is not here
//   missing-secret     in a sandbox: its env file needs values this environment does not hold (names only)
//   not-set-up         in a sandbox: checked out, and the script has not set it up yet
//   failed             the script's last run failed for it
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { SANDBOX_SCRIPT_FILE } from "./next.mjs";
import { runAlive } from "./sandbox-run.mjs";

const quote = (p) =>
  /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replaceAll("'", "'\\''")}'`;
/** A command line of the HQ, to paste from any folder. */
export const inHq = (root, command) => `cd ${quote(root)} && ${command}`;

/**
 * One result per repository of the fleet (a disabled entry is no part of a session): `{ name, dir, state,
 * why, next }`, `why` and `next` null when it is ready. `platform` is the sandbox this is, or null: outside
 * one a checkout is all there is to be ready. `record` is the script's last run.
 */
export function repoStates(list, { root, env, platform, record }) {
  const setup = inHq(root, `bash .hq/${SANDBOX_SCRIPT_FILE}`);
  const scripted =
    platform && existsSync(path.join(root, ".hq", SANDBOX_SCRIPT_FILE));
  const running = record?.status === "running" && runAlive(record);
  const ran = new Map((record?.repos ?? []).map((r) => [r.name, r]));
  const out = [];
  for (const r of list.repos ?? []) {
    if (r.kind === "disabled") continue;
    const say = (state, why = null, next = null) =>
      out.push({ name: r.name, dir: r.dir ?? null, state, why, next });
    if (r.present === false) {
      if (running) say("setting-up", "the sandbox script is running");
      else
        say(
          "not-checked-out",
          `${r.slug ?? r.name} is in the fleet file and not checked out`,
          // Where the script runs, this command clones what git can reach by then, and sets it up.
          `${platform ? `${platform.beforeClone(r.slug ?? r.name).replace(/^(first|if the clone is refused): /, "")}, then: ` : ""}${inHq(root, scripted ? "pnpm hq ready" : "pnpm hq fleet clone")}`,
        );
      continue;
    }
    // The HQ is ready when this command runs; outside a sandbox no script sets a repository up.
    if (r.hq || !scripted) {
      say("ready");
      continue;
    }
    const missing = (r.env?.secrets ?? []).filter((s) => !env[s]);
    const last = ran.get(r.name);
    if (running && !["ok", "cloned"].includes(last?.state))
      say("setting-up", "the sandbox script is running");
    else if (last?.state === "failed")
      say(
        "failed",
        `${last.why || "its setup failed"}${record.log ? ` (log: ${record.log})` : ""}`,
        `fix what the log names, then: ${setup}`,
      );
    else if (missing.length)
      say(
        "missing-secret",
        `not set in this environment: ${missing.join(", ")}`,
        `ask the person to set ${missing.length === 1 ? "it" : "them"} in the environment's settings, never in the conversation, then: ${setup}`,
      );
    else if (
      !last ||
      last.state === "left" ||
      (r.env && r.dir && !existsSync(path.join(r.dir, r.env.file)))
    )
      say("not-set-up", "the sandbox script has not set it up", setup);
    else say("ready");
  }
  return out;
}

/** Whether a repository only waits for the script: what a run now would change, so `hq ready` runs it. */
export const waitsForScript = (states) =>
  states.some((s) => s.state === "not-set-up");

/** Whether git reaches a repository from here, without asking anybody for anything. */
const reaches = (url, env) =>
  new Promise((resolve) => {
    const child = spawn("git", ["ls-remote", "--", url, "HEAD"], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      stdio: "ignore",
      timeout: 15_000,
    });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });

/**
 * Whether a repository that is not checked out can be cloned now: a platform gives a session its repositories
 * while it runs, and nothing on the disk says so. The script clones it, so `hq ready` runs it then.
 */
export async function canBeCloned(list, env) {
  const missing = (list.repos ?? []).filter(
    (r) => r.kind !== "disabled" && r.present === false && r.url,
  );
  const reached = await Promise.all(missing.map((r) => reaches(r.url, env)));
  return reached.includes(true);
}

/** The report as lines: the HQ, one line per repository with its next step under it, and the last word. */
export function readyLines(report) {
  if (!report.hq)
    return [
      `not ready: ${report.why}`,
      ...(report.next ? [`  next: ${report.next}`] : []),
    ];
  const lines = [
    `hq: ${report.hq.repository ?? "(no repository)"} at ${report.hq.root}`,
  ];
  if (report.why) lines.push(`not ready: ${report.why}`);
  if (report.next) lines.push(`  next: ${report.next}`);
  for (const n of report.notes) lines.push(`note: ${n}`);
  const w = Math.max(0, ...report.repos.map((r) => r.name.length));
  for (const r of report.repos) {
    lines.push(`${r.name.padEnd(w)}  ${r.state}${r.why ? `: ${r.why}` : ""}`);
    if (r.next) lines.push(`${" ".repeat(w)}  next: ${r.next}`);
  }
  const n = report.repos.filter((r) => r.state === "ready").length;
  if (!report.why)
    lines.push(
      report.ready
        ? "ready: every repository"
        : `ready: ${n} of ${report.repos.length} repositories; the others say what they need`,
    );
  lines.push(
    `rules: read ${path.join(report.hq.root, "AGENTS.md")}, and a repository's own AGENTS.md before changing it`,
  );
  return lines;
}
