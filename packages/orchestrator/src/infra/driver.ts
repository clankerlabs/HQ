import { ENV_FILE_NAME, parseEnvOutput } from "./env-file.js";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { sharedMasker } from "../providers/secrets/mask.js";
import { classifyLock, lockAdvice } from "./lock.js";
import { INSTALL_CONFIG } from "./workdir.js";

/**
 * THE ONE PLACE THE INFRASTRUCTURE BINARY IS SPAWNED (the binary is internal to the engine). Everything an adopter sees is a
 * `orchestrator` verb; this module turns one into the binary's command line and
 * reads its answers back. Nothing else in the engine spells the binary's name,
 * sets its `SST_*` variables or parses its output.
 *
 * Rules held here:
 *   - telemetry is off on every spawn (`SST_TELEMETRY_DISABLED`, `DO_NOT_TRACK`);
 *   - a secret VALUE travels only on stdin (`secret set`) or in the child's
 *     environment (the home token, the program's resolved secrets), never in
 *     argv — `ps` and a workflow's step header both show argv;
 *   - every line the child prints passes the process-wide masker, and a message
 *     that tells the reader to run the binary's own command is reworded into
 *     the matching `orchestrator` verb.
 */

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** `binary <args>` in `cwd` with `env`, stdin from `input`. Injected so tests never need the binary. */
export type SstRunner = (
  args: readonly string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    input?: string;
    /** Stream the child's output to the log as it runs (deploys are long). */
    stream?: (line: string) => void;
  },
) => Promise<RunResult>;

/** One step of a diff, as the binary's `diff --json` prints it (Pulumi's StepEventMetadata). */
export interface DiffEvent {
  op: string;
  urn: string;
  type: string;
  /** Property names whose inputs differ (an import with mismatched inputs lists them here). */
  diffs?: string[] | null;
  keys?: string[] | null;
}

export interface ExportedState {
  resources: {
    urn: string;
    type: string;
    id?: string;
    custom?: boolean;
    /** The provider is refused a delete of this resource. */
    protect?: boolean;
    /** A delete only drops this resource from the state: the cloud keeps it. */
    retainOnDelete?: boolean;
    outputs?: Record<string, unknown>;
  }[];
}

/**
 * The "editor" `state edit` opens the stage's checkpoint with: it drops the two marks that make a
 * removal keep a resource (`protect`, `retainOnDelete`) and changes nothing else.
 */
const RELEASE_SCRIPT = "release-marks.mjs";
const RELEASE_SOURCE = `import fs from "node:fs";
const file = process.argv.at(-1);
const state = JSON.parse(fs.readFileSync(file, "utf8"));
for (const r of state.checkpoint.latest.resources) {
  delete r.protect;
  delete r.retainOnDelete;
}
fs.writeFileSync(file, JSON.stringify(state));
`;

const REWORD: [RegExp, string][] = [
  [/\bsst secret set\b/g, "hq secrets set"],
  [/\bsst secret list\b/g, "hq secrets list"],
  [/\bsst secret\b/g, "hq secrets"],
  [/\bsst deploy\b/g, "hq infra deploy"],
  [/\bsst diff\b/g, "hq infra diff"],
  [/\bsst remove\b/g, "hq infra remove"],
  [/\bsst unlock\b/g, "hq infra unlock"],
  [/\bsst refresh\b/g, "hq infra refresh"],
];

/**
 * `secret list` prints `# fallback` and its `NAME=value` lines, a blank line,
 * then `# <app>/<stage>` and the stage's own. A value is everything after the
 * first `=`, untrimmed. Lines before any heading belong to the stage (an older
 * binary printed no headings).
 */
export function parseSecretList(stdout: string): {
  fallback: Record<string, string>;
  stage: Record<string, string>;
} {
  const fallback: Record<string, string> = {};
  const stage: Record<string, string> = {};
  let into = stage;
  // The headings are dimmed text; a terminal that styles them adds escape codes.
  const plain = stdout.replace(
    new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g"),
    "",
  );
  for (const line of plain.split(/\r?\n/)) {
    const heading = /^#\s*(.*)$/.exec(line);
    if (heading) {
      into = /^fallback\b/i.test(heading[1]!) ? fallback : stage;
      continue;
    }
    const m = /^([A-Z][A-Za-z0-9]*)=(.*)$/.exec(line);
    if (m) into[m[1]!] = m[2]!;
  }
  return { fallback, stage };
}

/** A line the binary printed, as the reader sees it: masked, and pointing at `orchestrator` verbs. */
export function presentLine(line: string): string {
  let out = sharedMasker.mask(line);
  for (const [re, verb] of REWORD) out = out.replace(re, verb);
  return out;
}

/**
 * The binary for this machine, from the pinned package (never an install script). The
 * per-platform package is a dependency of the tool's own package, not of the engine, so it
 * is resolved from where that package is installed: a layout that does not hoist (pnpm's)
 * keeps it beside the tool and out of the engine's reach.
 */
export function resolveSstBinary(): string {
  const name = `sst-${process.platform}-${process.arch}`;
  const from = path.dirname(require.resolve("sst"));
  return require.resolve(path.join(name, "bin", "sst"), { paths: [from] });
}

const realRunner: SstRunner = (args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(resolveSstBinary(), [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const lines = (chunk: string, sink: (l: string) => void) => {
      for (const l of chunk.split(/\r?\n/)) if (l.trim()) sink(l);
    };
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      stdout += c;
      if (opts.stream) lines(c, (l) => opts.stream!(presentLine(l)));
    });
    child.stderr.setEncoding("utf8").on("data", (c: string) => {
      stderr += c;
      if (opts.stream) lines(c, (l) => opts.stream!(presentLine(l)));
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(opts.input ?? "");
  });

export interface DriverOptions {
  /** The working folder holding the rendered entry file (workdir.ts). */
  cwd: string;
  stage: string;
  /** The home's credentials and anything the program reads (ORCHESTRATOR_PROGRAM_SECRETS). */
  env: NodeJS.ProcessEnv;
  run?: SstRunner;
  log?: (line: string) => void;
  /** The repository's config path, so a lock failure can print the exact `infra unlock` command. */
  config?: string;
  /** The clock a lock's age is read against (tests). */
  now?: () => Date;
}

/**
 * What a failed command tells the reader. A diff prints its steps as one big
 * JSON array and then exits non-zero when any resource errored; dumping that
 * array's tail names nothing. So when the output holds one, each step becomes
 * `op type name (changed inputs)`, and only the lines that actually say
 * something went wrong follow it.
 */
function describeFailure(r: RunResult, logTail = ""): string {
  const all = `${r.stdout}\n${r.stderr}`;
  const lines: string[] = [];
  try {
    const events = firstJson<DiffEvent[]>(r.stdout, "[");
    for (const e of events) {
      const name = (e.urn ?? "").split("::").pop();
      const diffs = e.diffs && e.diffs.length ? ` (${e.diffs.join(", ")})` : "";
      lines.push(`step: ${e.op} ${e.type} \`${name}\`${diffs}`);
    }
  } catch {
    /* not a diff: fall through to the tail */
  }
  const prose = all
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^\s*[[\]{}"]/.test(l) && !/^\s*\d/.test(l))
    .slice(-25);
  lines.push(
    ...(lines.length
      ? prose.filter((l) =>
          /error|fail|cannot|invalid|mismatch|import/i.test(l),
        )
      : prose),
  );
  if (logTail) lines.push(logTail);
  return lines.map(presentLine).join("\n");
}

/** The answers of one command that failed: masked, reworded, and legible. */
export class InfraCommandError extends Error {
  constructor(
    what: string,
    readonly result: RunResult,
    logTail = "",
    reason = "",
    readonly advice: readonly string[] = [],
  ) {
    super(
      `${what} failed (exit ${result.code}):\n${describeFailure(result, logTail)}${reason ? `\nresource errors:\n${reason}` : ""}${advice.length ? `\n${advice.join("\n")}` : ""}`,
    );
    this.name = "InfraCommandError";
  }
}

/** The first JSON value in `text` that starts with `open` (the binary may print a banner first). */
export function firstJson<T>(text: string, open: "[" | "{"): T {
  const i = text.indexOf(open);
  if (i < 0)
    throw new Error(
      `no JSON ${open === "[" ? "array" : "object"} in the output`,
    );
  return JSON.parse(text.slice(i)) as T;
}

/** The error blocks of the plain diff: a line starting `|  Error` and the prose that follows it. */
function resourceErrors(r: RunResult): string {
  const lines = `${r.stdout}\n${r.stderr}`.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\|?\s*Error\b/.test(lines[i]!)) continue;
    out.push(lines[i]!.replace(/^\|\s*/, ""));
    for (
      let j = i + 1;
      j < lines.length && lines[j]!.trim() && !/^\|/.test(lines[j]!);
      j++
    )
      out.push(`  ${lines[j]!.trim()}`);
  }
  return out.slice(0, 20).map(presentLine).join("\n");
}

/**
 * The binary's own log lines of a failed plain diff (it prints them with `--print-logs`): the ones that say
 * what went wrong, last first-hand. A stack-level failure such as a dropped connection is a bare `Error EOF`
 * with no resource beside it, and these lines name the call that was in flight. Masked like every other line.
 */
function failureLog(r: RunResult): string {
  return `${r.stdout}\n${r.stderr}`
    .split(/\r?\n/)
    .filter((l) =>
      /\b(?:EOF|error|failed|refused|reset|timeout|timed out|status)\b/i.test(
        l,
      ),
    )
    .slice(-15)
    .map((l) => presentLine(l.trim()))
    .join("\n");
}

export class InfraDriver {
  private readonly run: SstRunner;
  private installed = false;

  constructor(private readonly o: DriverOptions) {
    this.run = o.run ?? realRunner;
  }

  /** The binary's own log, last lines: its stderr alone says only "unexpected error". */
  private logTail(): string {
    try {
      const file = path.join(this.o.cwd, ".sst", "log", "sst.log");
      if (!fs.existsSync(file)) return "";
      const lines = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .filter((l) => /error|fail|cannot|not found/i.test(l));
      return lines.slice(-12).join("\n");
    } catch {
      return "";
    }
  }

  /** The environment every spawn gets: the caller's, telemetry off, the stage pinned. */
  childEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...this.o.env,
      ...extra,
      SST_TELEMETRY_DISABLED: "1",
      DO_NOT_TRACK: "1",
      SST_STAGE: this.o.stage,
      // A runner is never a terminal; never wait for a keypress.
      CI: "true",
    };
  }

  private async exec(
    what: string,
    args: string[],
    opts: { input?: string; stream?: boolean; env?: NodeJS.ProcessEnv } = {},
  ): Promise<RunResult> {
    const r = await this.run([...args, "--stage", this.o.stage], {
      cwd: this.o.cwd,
      env: this.childEnv(opts.env),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.stream && this.o.log ? { stream: this.o.log } : {}),
    });
    if (r.code !== 0) {
      // A stage's lock left by a killed run fails every later command alike; say
      // whether it is stale and give the exact verb. The unlock itself never
      // points at itself.
      const advice =
        args[0] === "unlock"
          ? []
          : lockAdvice(
              classifyLock(
                `${r.stdout}\n${r.stderr}`,
                (this.o.now ?? (() => new Date()))(),
              ),
              {
                stage: this.o.stage,
                ...(this.o.config ? { config: this.o.config } : {}),
              },
            );
      throw new InfraCommandError(what, r, this.logTail(), "", advice);
    }
    return r;
  }

  /** Install the pinned providers into the working folder once (they are evaluated before anything runs). */
  async install(): Promise<void> {
    if (this.installed) return;
    const marker = path.join(
      this.o.cwd,
      ".sst",
      "platform",
      "node_modules",
      "@pulumi",
      "pulumi",
    );
    if (!fs.existsSync(marker))
      await this.exec("installing the providers", [
        "install",
        "--config",
        INSTALL_CONFIG,
      ]);
    this.installed = true;
  }

  async diff(env?: NodeJS.ProcessEnv): Promise<DiffEvent[]> {
    await this.install();
    let r: RunResult;
    try {
      r = await this.exec("the diff", ["diff", "--json"], env ? { env } : {});
    } catch (e) {
      if (!(e instanceof InfraCommandError)) throw e;
      // The JSON form lists steps but not the reason a resource errored.
      // The plain form prints it, so ask once more for that and nothing else.
      const plain = await this.run(
        ["diff", "--stage", this.o.stage, "--print-logs"],
        { cwd: this.o.cwd, env: this.childEnv(env) },
      ).catch(() => undefined);
      const why = plain ? resourceErrors(plain) : "";
      if (!why) throw e;
      const log = plain ? failureLog(plain) : "";
      const hint = /state file might be corrupted/i.test(log)
        ? "\nthe stage's state object is empty or cut short: put the newest snapshot/<app>/<stage>/ object back over app/<app>/<stage>, then run the diff again"
        : "";
      throw new InfraCommandError(
        "the diff",
        { ...e.result, stderr: `${e.result.stderr}\n${why}` },
        "",
        `${why}${log ? `\nthe binary's log:\n${log}` : ""}${hint}`,
        e.advice,
      );
    }
    return firstJson<DiffEvent[]>(r.stdout, "[");
  }

  /** Apply; returns the program's outputs. */
  async deploy(env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
    await this.install();
    await this.exec("the deploy", ["deploy"], {
      stream: true,
      ...(env ? { env } : {}),
    });
    return this.readOutputs();
  }

  async remove(env?: NodeJS.ProcessEnv): Promise<void> {
    await this.install();
    await this.exec("the removal", ["remove"], {
      stream: true,
      ...(env ? { env } : {}),
    });
  }

  async refresh(env?: NodeJS.ProcessEnv): Promise<void> {
    await this.install();
    await this.exec("the refresh", ["refresh"], {
      stream: true,
      ...(env ? { env } : {}),
    });
  }

  /** Clear the stage's state lock (`orchestrator infra unlock`; the caller has confirmed). */
  async unlock(): Promise<void> {
    await this.install();
    await this.exec("the unlock", ["unlock"]);
  }

  /** The stage's checkpoint. An app with no state yet answers an empty list. */
  async exportState(): Promise<ExportedState> {
    await this.install();
    let r: RunResult;
    try {
      r = await this.exec("reading the state", ["state", "export"]);
    } catch (e) {
      if (
        e instanceof InfraCommandError &&
        /no (state|stage)|not found|does not exist/i.test(e.message)
      )
        return { resources: [] };
      throw e;
    }
    if (!r.stdout.trim()) return { resources: [] };
    const d = firstJson<{
      latest?: { resources?: ExportedState["resources"] };
      deployment?: { resources?: ExportedState["resources"] };
    }>(r.stdout, "{");
    return { resources: d.latest?.resources ?? d.deployment?.resources ?? [] };
  }

  /**
   * Drop every protect and retain mark from the stage's state, so the removal that follows deletes
   * the resources themselves. The program is not run and nothing in the cloud changes, so a stage
   * whose program no longer deploys can still be taken down.
   */
  async releaseResources(): Promise<void> {
    await this.install();
    fs.writeFileSync(path.join(this.o.cwd, RELEASE_SCRIPT), RELEASE_SOURCE);
    await this.exec("lifting the stage's protection", ["state", "edit"], {
      // Run in the working folder, by a relative name: a path may hold a space.
      env: { EDITOR: `node ${RELEASE_SCRIPT}` },
    });
  }

  /** Remove resources from the state only (never from the cloud). The binary asks for confirmation on stdin. */
  async forgetFromState(target: string): Promise<void> {
    await this.install();
    await this.exec(`forgetting ${target}`, ["state", "remove", target], {
      input: "y\n",
    });
  }

  /**
   * Every stored secret NAME → value the stage READS: the app-wide fallback
   * values first, then the stage's own, so a stage's value wins over a fallback
   * (the binary prints the two sections in that order; the order is relied on
   * and pinned by a test, not left to a parser's accident).
   */
  async listSecrets(): Promise<Record<string, string>> {
    const { fallback, stage } = await this.listSecretSections();
    return { ...fallback, ...stage };
  }

  /** Only the app-wide fallback values (`secrets set --all-stages`). */
  async listFallbackSecrets(): Promise<Record<string, string>> {
    return (await this.listSecretSections()).fallback;
  }

  /** Only the stage's own stored names, never the app-wide fallback ones. */
  async listStageSecretNames(): Promise<string[]> {
    return Object.keys((await this.listSecretSections()).stage);
  }

  private async listSecretSections(): Promise<{
    fallback: Record<string, string>;
    stage: Record<string, string>;
  }> {
    await this.install();
    let r: RunResult;
    try {
      r = await this.exec("listing the secrets", ["secret", "list"]);
    } catch (e) {
      // A stage that has stored nothing is an empty list, not a failure (the
      // binary exits non-zero and says so).
      if (e instanceof InfraCommandError && /no secrets found/i.test(e.message))
        return { fallback: {}, stage: {} };
      throw e;
    }
    return parseSecretList(r.stdout);
  }

  /** Store one secret; the value goes on stdin only. `fallback` stores it for every stage that does not set its own. */
  async setSecret(
    storedName: string,
    value: string,
    opts: { fallback?: boolean } = {},
  ): Promise<void> {
    await this.install();
    await this.exec(
      `setting ${storedName}${opts.fallback ? " for every stage" : ""}`,
      ["secret", "set", storedName, ...(opts.fallback ? ["--fallback"] : [])],
      { input: value },
    );
  }

  async removeSecret(
    storedName: string,
    opts: { fallback?: boolean } = {},
  ): Promise<void> {
    await this.install();
    await this.exec(`removing ${storedName}`, [
      "secret",
      "remove",
      storedName,
      ...(opts.fallback ? ["--fallback"] : []),
    ]);
  }

  /** Where the program writes the reserved `__env` for a deploy that asked for it. */
  envFile(): string {
    return path.join(this.o.cwd, ENV_FILE_NAME);
  }

  /** Remove any file left by an earlier run, so a stale environment is never read as this one's. */
  clearEnv(): void {
    fs.rmSync(this.envFile(), { force: true });
  }

  /** The reserved `__env` (may hold secrets): written by the program, read once and removed; only `infra deploy --env-out` writes it anywhere else. */
  readEnv(): Record<string, string> {
    const file = this.envFile();
    if (!fs.existsSync(file))
      throw new Error(
        "the program wrote no environment: return it under the reserved key `__env` from run()",
      );
    const env = parseEnvOutput(JSON.parse(fs.readFileSync(file, "utf8")));
    fs.rmSync(file, { force: true });
    return env;
  }

  readOutputs(): Record<string, unknown> {
    const file = path.join(this.o.cwd, ".sst", "outputs.json");
    if (!fs.existsSync(file)) return {};
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
      string,
      unknown
    >;
    // The binary adds its own bookkeeping keys (`_protect`); they are not the program's outputs.
    return Object.fromEntries(
      Object.entries(raw).filter(([k]) => !k.startsWith("_")),
    );
  }
}
