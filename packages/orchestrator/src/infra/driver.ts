import * as fs from "node:fs";
import * as path from "node:path";
import { sharedMasker } from "../providers/secrets/mask.ts";
import type { EngineState, StateBackend } from "../providers/state/types.ts";
import { realRunner, type CliRunner, type RunResult } from "./cli.ts";
import { ENV_FILE_NAME, parseEnvOutput } from "./env-file.ts";
import { classifyLock, lockAdvice } from "./lock.ts";
import {
  FALLBACK_STAGE,
  secretStore,
  type SecretStore,
} from "./secret-store.ts";

/**
 * One stage of one app, driven. Everything an adopter sees is an `hq` verb; this module turns one into the
 * infrastructure program's command line (cli.ts runs it) and reads its answers back.
 *
 * Rules held here:
 *   - a secret VALUE travels only in the child's environment (the state's passphrase, the program's resolved
 *     secrets), never in argv: `ps` and a workflow's step header both show argv;
 *   - every line the child prints passes the process-wide masker, and a message that tells the reader to run
 *     the program's own command is reworded into the matching `hq` verb.
 */

/** What this module reaches outside itself. Tests inject one; a real run is the stage's own state and `realRunner`. */
export interface InfraIo {
  run: CliRunner;
  secrets: SecretStore;
  engine: () => Promise<EngineState>;
}

/** One step of a diff. */
export interface DiffEvent {
  op: string;
  urn: string;
  type: string;
  /** Property names whose inputs differ (an import with mismatched inputs lists them here). */
  diffs?: string[] | null;
  /** Property names that make the resource be replaced. */
  keys?: string[] | null;
  /** The repository declares that this resource is replaced as a matter of course (`replaceable`). */
  expected?: boolean;
}

interface StateResource {
  urn: string;
  type: string;
  id?: string;
  custom?: boolean;
  /** The provider is refused a delete of this resource. */
  protect?: boolean;
  /** A delete only drops this resource from the state: the cloud keeps it. */
  retainOnDelete?: boolean;
  outputs?: Record<string, unknown>;
}

export interface ExportedState {
  resources: StateResource[];
}

interface Checkpoint {
  version: number;
  deployment: { resources?: StateResource[] } & Record<string, unknown>;
}

const REWORD: [RegExp, string][] = [
  [/\bpulumi cancel\b/g, "hq infra unlock"],
  [/\bpulumi (?:up|preview)\b/g, "hq infra deploy"],
  [/\bpulumi refresh\b/g, "hq infra refresh"],
  [/\bpulumi destroy\b/g, "hq infra remove"],
];

/** A line the program printed, as the reader sees it: masked, and pointing at `hq` verbs. */
export function presentLine(line: string): string {
  let out = sharedMasker.mask(line);
  for (const [re, verb] of REWORD) out = out.replace(re, verb);
  return out;
}

export interface DriverOptions {
  app: string;
  stage: string;
  /** The working folder holding the rendered program (workdir.ts). */
  cwd: string;
  /** What the program and its providers read. */
  env: NodeJS.ProcessEnv;
  /** Where the state and the stored values are. */
  state: Pick<StateBackend, "engine" | "objects">;
  io?: InfraIo;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  /** The repository's config path, so a lock failure can print the exact `infra unlock` command. */
  config?: string;
  /** The clock a lock's age is read against (tests). */
  now?: () => Date;
}

/** The answers of one command that failed: masked, reworded, and legible. */
export class InfraCommandError extends Error {
  readonly result: RunResult;
  readonly advice: readonly string[];

  constructor(what: string, result: RunResult, advice: readonly string[] = []) {
    super(
      [`${what} failed (exit ${result.code}):`, describe(result), ...advice]
        .filter(Boolean)
        .join("\n"),
    );
    this.result = result;
    this.advice = advice;

    this.name = "InfraCommandError";
  }
}

interface PreviewJson {
  steps?: {
    op: string;
    urn: string;
    oldState?: { type?: string };
    newState?: { type?: string };
    diffReasons?: string[] | null;
    replaceReasons?: string[] | null;
  }[];
  diagnostics?: { urn?: string; message?: string; severity?: string }[];
}

/** What a failed command tells the reader: a diff's own error messages, else the last lines it printed. */
function describe(r: RunResult): string {
  const json = previewOf(r.stdout);
  const messages = (json?.diagnostics ?? [])
    .filter((d) => d.severity === "error" && d.message?.trim())
    .map(
      (d) =>
        `${d.urn ? `\`${d.urn.split("::").pop()}\`: ` : ""}${d.message!.trim()}`,
    );
  const text = messages.length
    ? messages
    : `${json ? "" : r.stdout}\n${r.stderr}`
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .slice(-25);
  return text.map(presentLine).join("\n");
}

function previewOf(stdout: string): PreviewJson | undefined {
  const at = stdout.indexOf("{");
  if (at < 0) return undefined;
  try {
    return JSON.parse(stdout.slice(at)) as PreviewJson;
  } catch {
    return undefined;
  }
}

/** A stage nothing was ever applied to. */
const NO_STACK = /no stack named|no previous deployment/i;

/** One stage of one app: what the `infra` verbs ask of the program that builds it, and the values stored for it. */
export abstract class StageDriver {
  protected readonly o: Pick<DriverOptions, "app" | "stage" | "cwd">;
  private readonly values: SecretStore;

  constructor(
    o: Pick<DriverOptions, "app" | "stage" | "cwd">,
    values: SecretStore,
  ) {
    this.o = o;
    this.values = values;
  }

  /** The steps a deploy would take. Applies nothing. */
  abstract diff(env?: NodeJS.ProcessEnv): Promise<DiffEvent[]>;
  /** Apply; returns the stage's outputs. */
  abstract deploy(env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>>;
  /** Delete every resource, and the stage's own state with them. */
  abstract remove(env?: NodeJS.ProcessEnv): Promise<void>;
  /** Write into the state what is really there. */
  abstract refresh(env?: NodeJS.ProcessEnv): Promise<void>;
  /** Drop every mark in the state that would keep a resource through a removal. */
  abstract releaseResources(kept?: readonly string[]): Promise<void>;
  /** Clear the stage's state lock (`hq infra unlock`; the caller has confirmed). */
  abstract unlock(): Promise<void>;
  /** The stage's state. A stage nothing was applied to answers an empty list. */
  abstract exportState(): Promise<ExportedState>;
  /** Delete what the command left in the work folder that may hold a secret. */
  close(): void {}
  /** What changed outside and what a deploy would do, where the program answers both at once. */
  drift?(): Promise<{ changed: DiffEvent[]; differs: DiffEvent[] }>;

  /** Every stored secret NAME → value the stage READS: the app-wide fallback values, then the stage's own over them. */
  async listSecrets(): Promise<Record<string, string>> {
    const [fallback, stage] = await Promise.all([
      this.listFallbackSecrets(),
      this.values.read(this.o.stage),
    ]);
    return { ...fallback, ...stage };
  }

  /** Only the app-wide fallback values (`secrets set --all-stages`). */
  listFallbackSecrets(): Promise<Record<string, string>> {
    return this.values.read(FALLBACK_STAGE);
  }

  /** Only the stage's own stored names, never the app-wide fallback ones. */
  async listStageSecretNames(): Promise<string[]> {
    return Object.keys(await this.values.read(this.o.stage));
  }

  /** Store values, in one write. `fallback` stores them for every stage that does not set its own. */
  async setSecrets(
    values: Record<string, string>,
    o: { fallback?: boolean } = {},
  ): Promise<void> {
    const stage = o.fallback ? FALLBACK_STAGE : this.o.stage;
    await this.values.write(stage, {
      ...(await this.values.read(stage)),
      ...values,
    });
  }

  /** Remove values of the stage's own, in one write; a name that is not there is no error. */
  async removeSecrets(storedNames: readonly string[]): Promise<void> {
    const held = await this.values.read(this.o.stage);
    await this.values.write(
      this.o.stage,
      Object.fromEntries(
        Object.entries(held).filter(([name]) => !storedNames.includes(name)),
      ),
    );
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
}

/** A stage the config's `run(ctx)` builds. */
export class InfraDriver extends StageDriver {
  private readonly io: InfraIo;
  private opened: Promise<NodeJS.ProcessEnv> | undefined;

  protected override readonly o: DriverOptions;

  constructor(o: DriverOptions) {
    const deps = o.fetch ? { fetch: o.fetch } : {};
    const io = o.io ?? {
      run: realRunner,
      secrets: secretStore(o.app, o.state.objects(deps)),
      engine: () => o.state.engine(deps),
    };
    super(o, io.secrets);
    this.o = o;

    this.io = io;
  }

  /** Where the state is and the key that opens it: asked for once, before the first command. */
  private open(): Promise<NodeJS.ProcessEnv> {
    this.opened ??= (async () => {
      const [home, passphrase] = await Promise.all([
        this.io.engine(),
        this.io.secrets.passphrase(this.o.stage),
      ]);
      return {
        ...home.env,
        PULUMI_BACKEND_URL: home.url,
        PULUMI_CONFIG_PASSPHRASE: passphrase,
        PULUMI_SKIP_UPDATE_CHECK: "true",
        DO_NOT_TRACK: "1",
        // A runner is never a terminal; never wait for a keypress.
        CI: "true",
      };
    })();
    return this.opened;
  }

  private async exec(
    what: string,
    args: string[],
    o: {
      input?: string;
      stream?: boolean;
      env?: NodeJS.ProcessEnv;
      /** `false`: a failure does not name the unlock command (the unlock itself). */
      advise?: boolean;
    } = {},
  ): Promise<RunResult> {
    const { log } = this.o;
    const r = await this.io.run(
      [...args, "--stack", this.o.stage, "--non-interactive"],
      {
        cwd: this.o.cwd,
        env: {
          ...process.env,
          ...this.o.env,
          ...o.env,
          ...(await this.open()),
        },
        ...(o.input !== undefined ? { input: o.input } : {}),
        ...(o.stream && log ? { stream: (l) => log(presentLine(l)) } : {}),
      },
    );
    if (r.code === 0) return r;
    if (o.advise === false) throw new InfraCommandError(what, r);
    // A stage's lock left by a killed run fails every later command alike; say whether it is stale and give
    // the exact verb.
    throw new InfraCommandError(
      what,
      r,
      lockAdvice(
        classifyLock(
          `${r.stdout}\n${r.stderr}`,
          (this.o.now ?? (() => new Date()))(),
        ),
        {
          stage: this.o.stage,
          ...(this.o.config ? { config: this.o.config } : {}),
        },
      ),
    );
  }

  /** `ask`, and once more over a stack made for it where nothing was ever applied to the stage. */
  private async onStack<T>(ask: () => Promise<T>): Promise<T> {
    const made = {};
    const answer = await this.orNoStack<T | typeof made>(ask, made);
    if (answer !== made) return answer as T;
    await this.exec("opening the state", ["stack", "select", "--create"]);
    return ask();
  }

  /** `fallback` for a stage nothing was ever applied to; any other failure is the caller's. */
  private async orNoStack<T>(ask: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await ask();
    } catch (e) {
      if (
        e instanceof InfraCommandError &&
        NO_STACK.test(`${e.result.stdout}\n${e.result.stderr}`)
      )
        return fallback;
      throw e;
    }
  }

  async diff(env?: NodeJS.ProcessEnv): Promise<DiffEvent[]> {
    const r = await this.onStack(() =>
      this.exec("the diff", ["preview", "--json"], {
        ...(env ? { env } : {}),
      }),
    );
    const json = previewOf(r.stdout);
    if (!json) throw new Error("the diff printed no answer that can be read");
    return (json.steps ?? []).map((s) => ({
      op: s.op,
      urn: s.urn,
      type: s.newState?.type ?? s.oldState?.type ?? "",
      ...(s.diffReasons ? { diffs: s.diffReasons } : {}),
      ...(s.replaceReasons ? { keys: s.replaceReasons } : {}),
    }));
  }

  async deploy(env?: NodeJS.ProcessEnv): Promise<Record<string, unknown>> {
    await this.onStack(() =>
      this.exec("the deploy", ["up", "--yes", "--skip-preview"], {
        stream: true,
        ...(env ? { env } : {}),
      }),
    );
    return this.outputs();
  }

  async remove(env?: NodeJS.ProcessEnv): Promise<void> {
    await this.orNoStack(async () => {
      await this.exec(
        "the removal",
        ["destroy", "--yes", "--skip-preview", "--remove"],
        { stream: true, ...(env ? { env } : {}) },
      );
    }, undefined);
  }

  async refresh(env?: NodeJS.ProcessEnv): Promise<void> {
    await this.orNoStack(async () => {
      await this.exec("the refresh", ["refresh", "--yes", "--skip-preview"], {
        stream: true,
        ...(env ? { env } : {}),
      });
    }, undefined);
  }

  async unlock(): Promise<void> {
    await this.exec("the unlock", ["cancel", "--yes"], { advise: false });
  }

  /** The last apply's outputs, in clear: they stay in this process. */
  async outputs(): Promise<Record<string, unknown>> {
    const out = await this.orNoStack(
      async () =>
        JSON.parse(
          (
            await this.exec("reading the outputs", [
              ...["stack", "output", "--json", "--show-secrets"],
            ])
          ).stdout,
        ) as Record<string, unknown>,
      {},
    );
    // The program's own bookkeeping (`_envWritten`) is no output of the stage.
    return Object.fromEntries(
      Object.entries(out).filter(([k]) => !k.startsWith("_")),
    );
  }

  private checkpoint(): Promise<Checkpoint | undefined> {
    return this.orNoStack(
      async () =>
        JSON.parse(
          (await this.exec("reading the state", ["stack", "export"])).stdout,
        ) as Checkpoint,
      undefined as Checkpoint | undefined,
    );
  }

  async exportState(): Promise<ExportedState> {
    return {
      resources: (await this.checkpoint())?.deployment.resources ?? [],
    };
  }

  /**
   * Drop every protect and retain mark from the stage's state, so the removal that follows deletes
   * the resources themselves. The program is not run and nothing in the cloud changes, so a stage
   * whose program no longer deploys can still be taken down. A resource of a type in `kept` is marked
   * the other way: the removal drops it from the state and never asks its provider to delete it.
   */
  async releaseResources(kept: readonly string[] = []): Promise<void> {
    const state = await this.checkpoint();
    if (!state) return;
    for (const r of state.deployment.resources ?? []) {
      delete r.protect;
      if (kept.includes(r.type)) r.retainOnDelete = true;
      else delete r.retainOnDelete;
    }
    await this.exec("lifting the stage's protection", ["stack", "import"], {
      input: JSON.stringify(state),
    });
  }
}
