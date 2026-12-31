// The programs hq runs: the coordinator and the engine, each beside this package. That is packages/<name> in a checkout,
// /opt/<name> in a pod's image, and dist/<name> in the published package, which holds the coordinator and no engine.
// HQ_COORDINATOR and HQ_ORCHESTRATOR name another entry file (the tests point them at fakes).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codeOf } from "../shared/errors.ts";
import { firstLine, lastLine } from "../shared/text.ts";

export type Env = NodeJS.ProcessEnv;

export const PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const beside = (...parts: string[]) => path.join(PACKAGE_DIR, "..", ...parts);
const manifest: { version: string; installed?: boolean } = JSON.parse(
  readFileSync(path.join(PACKAGE_DIR, "package.json"), "utf8"),
);
export const VERSION = manifest.version;
/** The checkout this package is in, where it is in one. */
export const CHECKOUT = path.resolve(PACKAGE_DIR, "..", "..");

/** An hq that a person installed: from the registry (its manifest says so), or a release by the installer. */
export const isInstalled = (env: Env) =>
  manifest.installed === true || env.HQ_INSTALLED === "1";

export const coordinatorBin = (env: Env) =>
  env.HQ_COORDINATOR || beside("coordinator", "bin", "coordinator.mjs");

/** The engine's entry file, or null where there is no engine (a pod, the published package). */
export function engineBin(env: Env): string | null {
  const file =
    env.HQ_ORCHESTRATOR || beside("orchestrator", "bin", "orchestrator.js");
  return existsSync(file) ? file : null;
}

// A terminal sends Ctrl-C and Ctrl-\ to the whole foreground group, the program included: hq ignores them and lets the
// program decide. What is sent to hq alone (a supervisor's SIGTERM, a status resend's SIGUSR2) is passed on.
const FROM_TERMINAL: readonly NodeJS.Signals[] = ["SIGINT", "SIGQUIT"];
const FORWARDED: readonly NodeJS.Signals[] =
  process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP", "SIGUSR2"];

/** Runs `node <bin> ...args` in the foreground. -> its exit code (128 + n for a signal). */
export function run(
  bin: string,
  args: readonly string[],
  env: Env = process.env,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      stdio: "inherit",
      env,
    });
    const handlers: [NodeJS.Signals, () => void][] = [
      ...FROM_TERMINAL.map((s): [NodeJS.Signals, () => void] => [s, () => {}]),
      ...FORWARDED.map((s): [NodeJS.Signals, () => void] => [
        s,
        () => void child.kill(s),
      ]),
    ];
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const done = (code: number) => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
      resolve(code);
    };
    child.on("error", (e) => {
      process.stderr.write(`error: ${e.message}\n`);
      done(1);
    });
    child.on("exit", (code, signal) =>
      done(signal ? 128 + constants.signals[signal] : (code ?? 1)),
    );
  });
}

export interface Captured {
  code: number;
  out: string;
  err: string;
}

/** Runs `node <bin> ...args` with its output captured. `cwd`: another folder than this one. */
export function capture(
  bin: string,
  args: readonly string[],
  env: Env,
  cwd?: string,
): Captured {
  const r = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf8",
    env,
    cwd,
  });
  if (r.error) return { code: 1, out: "", err: r.error.message };
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

/** Why a captured program failed, in one line. */
export const reasonOf = (r: Captured, what: string) =>
  firstLine(r.err || r.out) || `${what} exited ${r.code}`;

/**
 * The folder whose packages this engine lacks: a fresh copy of the HQ, cloned and never installed, where the engine dies
 * on its first package. Null when they are here, or when HQ_ORCHESTRATOR names another engine.
 */
export function bareCheckout(env: Env, bin: string): string | null {
  if (env.HQ_ORCHESTRATOR || !existsSync(path.join(CHECKOUT, "pnpm-lock.yaml")))
    return null;
  try {
    createRequire(bin).resolve("yaml");
    return null;
  } catch {
    return CHECKOUT;
  }
}

/** Installs the HQ's own packages from its lockfile. -> null, or why they are not installed. */
export function installPackages(root: string, env: Env): string | null {
  const r = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
  });
  if (r.status === 0) return null;
  if (codeOf(r.error) === "ENOENT")
    return "pnpm is not installed (corepack enable pnpm)";
  return `pnpm install failed: ${r.error?.message ?? (lastLine(`${r.stdout}\n${r.stderr}`) || `exit ${r.status}`)}`;
}
