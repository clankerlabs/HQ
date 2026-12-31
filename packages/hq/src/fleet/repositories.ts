// Whether each repository of the fleet can be worked in, and the step that makes it so. This is the judgement, from the
// fleet's report, the sandbox script's record and the disk; it changes nothing (src/commands/ready.ts does the work first).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { enabled, hqFolder, type Fleet, type Repository } from "./fleet.ts";
import type { Platform } from "../agents/platforms.ts";
import type { Env } from "../launch/programs.ts";
import {
  isRunning,
  SANDBOX_SCRIPT_FILE,
  type RunRecord,
} from "../launch/sandbox-run.ts";
import { inHq } from "../shared/text.ts";

type RepositoryState =
  /** Checked out and, in a sandbox, set up. */
  | "ready"
  /** The sandbox script is at it now. */
  | "setting-up"
  /** The fleet lists it and it is not here. */
  | "not-checked-out"
  /** In a sandbox: its env file needs values this environment does not hold (names only). */
  | "missing-secret"
  /** In a sandbox: checked out, and the script has not set it up yet. */
  | "not-set-up"
  /** The script's last run failed for it. */
  | "failed";

export interface RepositoryReport {
  name: string;
  dir: string;
  state: RepositoryState;
  /** Both null when it is ready. */
  why: string | null;
  next: string | null;
}

interface Session {
  env: Env;
  /** The sandbox this is, or null: outside one a checkout is all there is to be ready. */
  platform: Platform | null;
  record: RunRecord | null;
}

/** One report per repository of the fleet (a disabled entry is no part of a session). */
export const reportRepositories = (
  fleet: Fleet,
  session: Session,
): RepositoryReport[] =>
  enabled(fleet).map((r) => {
    const [state, why = null, next = null] = judge(r, hqFolder(fleet), session);
    return { name: r.name, dir: r.dir, state, why, next };
  });

type Judgement = [state: RepositoryState, why?: string, next?: string];

function judge(
  r: Repository,
  root: string,
  { env, platform, record }: Session,
): Judgement {
  const setup = inHq(root, `bash .hq/${SANDBOX_SCRIPT_FILE}`);
  const scripted =
    platform && existsSync(path.join(root, ".hq", SANDBOX_SCRIPT_FILE));
  const running = isRunning(record);
  if (!r.present) {
    if (running) return ["setting-up", "the sandbox script is running"];
    // Where the script runs, `hq ready` clones what git can reach by then, and sets it up.
    const clone = inHq(
      root,
      scripted ? "pnpm hq ready" : "pnpm hq fleet clone",
    );
    return [
      "not-checked-out",
      `${r.slug} is in the fleet file and not checked out`,
      platform ? `${platform.beforeClone.step(r.slug)}, then: ${clone}` : clone,
    ];
  }
  // The HQ is ready when this command runs; outside a sandbox no script sets a repository up.
  if (r.hq || !scripted) return ["ready"];
  const last = record?.repos.find((x) => x.name === r.name);
  if (running && last?.state !== "ok" && last?.state !== "cloned")
    return ["setting-up", "the sandbox script is running"];
  if (last?.state === "failed")
    return [
      "failed",
      `${last.why || "its setup failed"} (log: ${record?.log})`,
      `fix what the log names, then: ${setup}`,
    ];
  const missing = r.env?.secrets.filter((s) => !env[s]) ?? [];
  if (missing.length)
    return [
      "missing-secret",
      `not set in this environment: ${missing.join(", ")}`,
      `ask the person to set ${missing.length === 1 ? "it" : "them"} in the environment's settings, never in the conversation, then: ${setup}`,
    ];
  if (
    !last ||
    last.state === "left" ||
    (r.env && !existsSync(path.join(r.dir, r.env.file)))
  )
    return ["not-set-up", "the sandbox script has not set it up", setup];
  return ["ready"];
}

/** Whether git reaches a repository from here, without asking anybody for anything. */
const isReachable = (url: string, env: Env) =>
  new Promise<boolean>((resolve) => {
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
export async function canCloneOne(fleet: Fleet, env: Env): Promise<boolean> {
  const missing = enabled(fleet).filter((r) => !r.present);
  const reached = await Promise.all(
    missing.map((r) => isReachable(r.url, env)),
  );
  return reached.includes(true);
}
