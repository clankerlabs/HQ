import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sha256 } from "../shared/values.ts";
import { lineBuffer } from "../shared/lines.ts";

/**
 * The infrastructure program itself: one exact version, fetched once per machine from its own releases and
 * checked against the digest written here. It is kept, with the provider plugins it fetches, in the user's
 * cache folder (`$XDG_CACHE_HOME/hq/infra`), so every host, stage and repository shares one copy and nothing
 * of the person's own set-up of that program is read or changed.
 */
const CLI_VERSION = "3.283.0";

/** Where its releases are. */
export const CLI_RELEASES =
  "https://github.com/pulumi/pulumi/releases/download";

const DIGESTS: Readonly<Record<string, string>> = {
  "darwin-arm64.tar.gz":
    "sha256:fe65cbb4641b1562882e3878cc807d38eb8f66d3389d8045ff57e2b07475c354",
  "darwin-x64.tar.gz":
    "sha256:2f5fe0406a7918c016e1baf6bbf5c16861738c8e6458d01674025ae74d4e8ef2",
  "linux-arm64.tar.gz":
    "sha256:d1dd36430d08b408d4564651e412d0ba81b57c1ebc9db2dbffb89d6fab6e609c",
  "linux-x64.tar.gz":
    "sha256:4b7eb35ecf9491ef3bb8f61a2c84f28ebdef07b8a04c53140f4550e364039125",
  "windows-arm64.zip":
    "sha256:4989d700263d4057214a871e0c4890bc03349e92659a92f66b05633ccadb33b1",
  "windows-x64.zip":
    "sha256:3d79f09ac35813754fa243e85ffd033ebdfb4bc7bd54ebc1f827c125a972d718",
};

/** Where the program and its plugins are kept on this machine. */
export function cliHome(env: NodeJS.ProcessEnv = process.env): string {
  const cache = env.XDG_CACHE_HOME?.trim();
  return path.join(
    cache && path.isAbsolute(cache) ? cache : path.join(os.homedir(), ".cache"),
    "hq",
    "infra",
  );
}

/** The program's path, after it was fetched and checked if this machine lacks it. */
export function resolveCli(
  env: NodeJS.ProcessEnv = process.env,
  log: (line: string) => void = () => {},
): string {
  const windows = process.platform === "win32";
  const home = cliHome(env);
  const into = path.join(home, `v${CLI_VERSION}`);
  const bin = path.join(
    into,
    "pulumi",
    ...(windows ? ["bin"] : []),
    windows ? "pulumi.exe" : "pulumi",
  );
  if (fs.existsSync(bin)) return bin;
  const build = `${windows ? "windows" : process.platform}-${process.arch}.${windows ? "zip" : "tar.gz"}`;
  const digest = DIGESTS[build];
  if (!digest)
    throw new Error(
      `the infrastructure program has no build for ${process.platform}-${process.arch}`,
    );
  log(`fetching the infrastructure program ${CLI_VERSION} (once per machine)`);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  // Unpacked beside its place and moved there whole: two runs at once never see half of it.
  const tmp = path.join(home, `.new-${randomUUID()}`);
  fs.mkdirSync(tmp);
  try {
    const archive = path.join(tmp, build);
    execFileSync(
      "curl",
      [
        ...["-fsSL", "--retry", "3", "-o", archive],
        `${CLI_RELEASES}/v${CLI_VERSION}/pulumi-v${CLI_VERSION}-${build}`,
      ],
      { env, stdio: ["ignore", "ignore", "pipe"] },
    );
    const got = `sha256:${sha256(fs.readFileSync(archive))}`;
    if (got !== digest)
      throw new Error(
        `the infrastructure program ${CLI_VERSION} (${build}) is not the one this engine pins: got ${got}, expected ${digest}`,
      );
    execFileSync("tar", ["-xf", archive, "-C", tmp]);
    fs.rmSync(archive);
    try {
      fs.renameSync(tmp, into);
    } catch (e) {
      if (!fs.existsSync(bin)) throw e;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return bin;
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** `program <args>` in `cwd` with `env`, stdin from `input`. Injected so tests never need the program. */
export type CliRunner = (
  args: readonly string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    input?: string;
    /** Stream the child's output, line by line, as it runs (deploys are long). */
    stream?: (line: string) => void;
  },
) => Promise<RunResult>;

export const realRunner: CliRunner = (args, opts) =>
  new Promise((resolve, reject) => {
    const bin = resolveCli(opts.env, opts.stream);
    const child = spawn(bin, [...args], {
      cwd: opts.cwd,
      env: {
        ...opts.env,
        PULUMI_HOME: cliHome(opts.env),
        // The language runtimes sit beside the program and are found on the path.
        PATH: `${path.dirname(bin)}${path.delimiter}${opts.env.PATH ?? ""}`,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const line = (l: string) => {
      if (l.trim()) opts.stream?.(l.replace(/\r$/, ""));
    };
    const out = lineBuffer(line);
    const err = lineBuffer(line);
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      stdout += c;
      out.push(c);
    });
    child.stderr.setEncoding("utf8").on("data", (c: string) => {
      stderr += c;
      err.push(c);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      out.end();
      err.end();
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.end(opts.input ?? "");
  });
