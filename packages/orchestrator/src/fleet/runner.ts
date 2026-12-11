import { spawn } from "node:child_process";
import * as fs from "node:fs";

/**
 * The ONE way the fleet verbs start a program in a checkout: an argument
 * list handed to the operating system as it is (never a shell, so no item is
 * ever read as syntax), in that checkout's directory, with nothing on
 * standard input (a program that waits for a person would wait for ever).
 * `fleet exec` runs the caller's command through it, `fleet run` a worker,
 * `fleet clone` git; a few at a time, the results in the order asked.
 */

export interface RunJob {
  /** What the result is named by: the repository's member name. */
  name: string;
  /** The program and its arguments. */
  argv: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Where both output streams go, as one: the file at this path. Absent: kept in memory (`output`). */
  logFile?: string | undefined;
}

export interface RunResult {
  name: string;
  /** The exit code; `null` when the program was ended by a signal or never started. */
  code: number | null;
  ok: boolean;
  /** Why it never ran (the program was not found, the directory is gone); absent when it ran. */
  error?: string | undefined;
  /** Both output streams, in the order they were written; `""` with a `logFile`. */
  output: string;
}

export type RunOne = (job: RunJob) => Promise<RunResult>;

/** Runs one job to its end. Never throws: a program that cannot start is a failed result that says why. */
export const runOne: RunOne = (job) =>
  new Promise((resolve) => {
    const [command, ...args] = job.argv;
    let fd: number | undefined;
    const chunks: Buffer[] = [];
    const finish = (r: Omit<RunResult, "name" | "output">) => {
      if (fd !== undefined) {
        if (r.error) fs.writeSync(fd, `${r.error}\n`);
        fs.closeSync(fd);
        fd = undefined;
      }
      resolve({
        name: job.name,
        ...r,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    };
    if (command === undefined) {
      finish({ code: null, ok: false, error: "no command" });
      return;
    }
    let done = false;
    const once = (r: Omit<RunResult, "name" | "output">) => {
      if (done) return;
      done = true;
      finish(r);
    };
    try {
      if (job.logFile !== undefined) fd = fs.openSync(job.logFile, "a");
      const child = spawn(command, args, {
        cwd: job.cwd,
        env: job.env,
        shell: false,
        stdio:
          fd !== undefined ? ["ignore", fd, fd] : ["ignore", "pipe", "pipe"],
      });
      child.stdout?.on("data", (c: Buffer) => chunks.push(c));
      child.stderr?.on("data", (c: Buffer) => chunks.push(c));
      child.on("error", (e) =>
        once({
          code: null,
          ok: false,
          error: `cannot run \`${command}\`: ${e.message}`,
        }),
      );
      child.on("close", (code, signal) =>
        once({
          code,
          ok: code === 0,
          ...(code === null && signal
            ? { error: `ended by signal ${signal}` }
            : {}),
        }),
      );
    } catch (e) {
      once({
        code: null,
        ok: false,
        error: `cannot run \`${command}\`: ${(e as Error).message}`,
      });
    }
  });

/** Runs every job, at most `max` at a time; the results come back in the jobs' own order. */
export async function runAll(
  jobs: readonly RunJob[],
  max: number,
  run: RunOne = runOne,
): Promise<RunResult[]> {
  const results = new Array<RunResult>(jobs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= jobs.length) return;
      results[i] = await run(jobs[i]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(max, jobs.length)) }, worker),
  );
  return results;
}

/** `--max`: a whole number of at least 1; `null` for anything else. */
export function parseMax(
  value: string | undefined,
  fallback = 4,
): number | null {
  if (value === undefined) return fallback;
  return /^[1-9][0-9]{0,3}$/.test(value) ? Number(value) : null;
}
