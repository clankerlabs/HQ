#!/usr/bin/env node
// The check cache (docs/check-cache.md): a check that passed is not run again on the same files.
//
//   node scripts/check-cache.ts ask           # in ci.yml: closes the gate of a job whose check already passed
//   node scripts/check-cache.ts state <dir>   # what a check reads of a repository besides its files
//
// WHERE THE CACHE IS comes from the host spec that runs it (`gateway.checkCache.host` of `.hq/hosts/<name>.yml`), so
// with no such block all of this is off. Turborepo decides what "the same files" are (turbo.json).
//
// It FAILS OPEN: a cache that cannot be reached, a key it refuses or an answer that cannot be read runs the job.
// Dependency-free (node:), like ci-gate.ts.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(HERE), "..");

/** Output of the `changes` job -> the turbo task that is the same check. */
export const TASKS: Record<string, string> = {
  test: "checks:root",
  gateway: "checks:gateway",
};
export const TEAM = "hq";

/** The address of the check cache one of this repository's hosts runs, if one does. */
export function cacheAddress(root = ROOT): string | undefined {
  const dir = path.join(root, ".hq", "hosts");
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    if (!name.endsWith(".yml")) continue;
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    const host =
      /^gateway:[ \t]*\n(?:[ \t#].*\n|\n)*? {2}checkCache:[ \t]*\n(?: {4}.*\n|[ \t]*\n)*? {4}host:[ \t]*["']?([a-z0-9.-]+)/m.exec(
        text,
      )?.[1];
    if (host) return `https://${host}`;
  }
  return undefined;
}

/**
 * What the checks read that Turborepo's hash of the files leaves out: the tags, the symbolic links, and the
 * major version of Node. Two trees with the same files and another state are not the same check.
 */
export function checksState(dir: string): string {
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
    return r.stdout;
  };
  const links = git("ls-files", "-s")
    .split("\n")
    .filter((l) => l.startsWith("120000 "));
  return createHash("sha256")
    .update(
      JSON.stringify([
        process.versions.node.split(".")[0],
        git("for-each-ref", "--format=%(refname) %(objectname)", "refs/tags"),
        links,
      ]),
    )
    .digest("hex");
}

/** The tasks of `turbo run --dry=json` whose result is saved. */
export function savedTasks(dry: string): string[] {
  const { tasks } = JSON.parse(dry) as {
    tasks: { task: string; cache?: { status?: string } }[];
  };
  return tasks.filter((t) => t.cache?.status === "HIT").map((t) => t.task);
}

/** The settings of a Turborepo client of this cache. */
export const clientEnv = (address: string, token: string) => ({
  TURBO_API: address,
  TURBO_TEAM: TEAM,
  TURBO_TOKEN: token,
  TURBO_TELEMETRY_DISABLED: "1",
});

/** Whether the cache answers this key. A platform that holds the key adds it to the request itself. */
export function cacheAnswers(address: string, token: string): boolean {
  const r = spawnSync(
    "curl",
    [
      ...["--silent", "--max-time", "10", "--output", "/dev/null"],
      ...["--write-out", "%{http_code}", "--header", "@-"],
      `${address}/v8/artifacts/none?slug=${TEAM}`,
    ],
    { encoding: "utf8", input: `Authorization: Bearer ${token}\n` },
  );
  // Nothing is saved under that name, so 404 is the answer to a good key and 401 the one to a wrong one.
  return r.stdout === "404";
}

function ask(): void {
  const open = Object.keys(TASKS).filter(
    (gate) => process.env[gate.toUpperCase()] === "true",
  );
  const address = cacheAddress();
  const token = process.env.TURBO_TOKEN;
  const all = process.env.BASE === "all" || process.env.BASE === "";
  const why = !address
    ? "no host of this repository runs one"
    : !token
      ? "the secret TURBO_TOKEN is not set"
      : all
        ? "this run is asked to check everything"
        : open.length === 0
          ? "no job it knows is due"
          : undefined;
  if (why) return console.log(`check cache: not asked, ${why}`);
  const turbo = path.join(ROOT, "node_modules", ".bin", "turbo");
  if (!fs.existsSync(turbo)) {
    // The version of the lockfile, and nothing of the install sees the key.
    const { TURBO_TOKEN: _, ...rest } = process.env;
    spawnSync(
      "pnpm",
      ["install", "--frozen-lockfile", "--ignore-scripts", "--filter", "."],
      { cwd: ROOT, stdio: "inherit", env: rest },
    );
  }
  const r = spawnSync(
    turbo,
    ["run", ...open.map((g) => TASKS[g]!), "--dry=json"],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      env: {
        ...process.env,
        ...clientEnv(address!, token!),
        CHECKS_STATE: checksState(ROOT),
      },
    },
  );
  let saved: string[] = [];
  try {
    saved = savedTasks(r.stdout);
  } catch {
    console.log(`::warning::check cache: no answer that can be read`);
  }
  for (const gate of open) {
    const passed = saved.includes(TASKS[gate]!);
    console.log(
      `check cache: ${TASKS[gate]} ${passed ? "already passed on these files, so its job is skipped" : "has no saved result, so its job runs"}`,
    );
    if (passed && process.env.GITHUB_OUTPUT)
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `${gate}=false\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === HERE) {
  if (process.argv[2] === "ask") ask();
  else if (process.argv[2] === "state" && process.argv[3])
    console.log(checksState(process.argv[3]));
  else {
    console.error("usage: check-cache.ts ask | state <dir>");
    process.exit(2);
  }
}
