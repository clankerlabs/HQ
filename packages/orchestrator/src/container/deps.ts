import { randomBytes } from "node:crypto";
import { defaultDeps, type HostEngineDeps } from "../host/engine.js";

/**
 * The CONTAINER ENGINE's external seams. Everything the host engine already
 * injects (the stack opener, the infrastructure program's runner, HTTP, SSH, the
 * clock, the checkout root) plus the two edges a provision has and a host
 * operation does not: a sleep for the verify probes' retry windows, and a
 * runner-side subprocess for `env.computed` scripts. Tests inject fakes for
 * all of them (`test/container/helpers.ts`); `defaultContainerDeps()` binds
 * the real ones for the CLI.
 */
export interface ContainerDeps extends HostEngineDeps {
  sleep: (ms: number) => Promise<void>;
  /**
   * Run one `env.computed[].script` ON THE RUNNER (never on the host, never in
   * the container) and resolve its stdout. `cwd` is the manifest's directory —
   * the script path is relative to the adopting repo.
   */
  runLocal: (
    script: string,
    opts: { cwd: string; env: NodeJS.ProcessEnv },
  ) => Promise<string>;
  /** A fresh per-provision secret (the `services.redis` REST token, the `services.s3` secret key); `crypto.randomBytes` by default. */
  mintToken: () => string;
}

export function defaultContainerDeps(
  env: NodeJS.ProcessEnv = process.env,
): ContainerDeps {
  return {
    ...defaultDeps(env),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    runLocal: defaultRunLocal,
    mintToken: () => randomBytes(24).toString("base64url"),
  };
}

async function defaultRunLocal(
  script: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<string> {
  const { execFile } = await import("node:child_process");
  const path = await import("node:path");
  return new Promise((resolve, reject) => {
    execFile(
      path.resolve(opts.cwd, script),
      [],
      { cwd: opts.cwd, env: opts.env, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        if (err)
          reject(
            new Error(
              `env.computed script ${script} failed: ${stderr || err.message}`,
            ),
          );
        else resolve(stdout);
      },
    );
  });
}
