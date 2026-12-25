import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseJsonc } from "../devcontainer/jsonc.js";
import { resolveFeatureId } from "../features/catalog.js";
import type { FleetTarget } from "../fleet/list.js";
import { initDevcontainer } from "../init-devcontainer.js";
import { checkoutRelease, type EngineRelease } from "../engine-pin.js";
import { slugOf } from "../init.js";
import { REPLICA, replicaRoot } from "../replica.js";
import {
  buildInPlaceModel,
  DEVCONTAINER_PATH,
  type InPlaceModel,
} from "../runtime/in-place/model.js";
import {
  renderSetupScript,
  STARTER_SCRIPT,
} from "../runtime/in-place/render.js";
import { normaliseRepoUrl } from "../schema/fleet.js";
import {
  emit,
  flagString,
  flagValues,
  UsageError,
  type VerbContext,
} from "../verb-io.js";
import { CHECK_FILE, isOurCheck, renderCheck } from "./repo-check.js";
import { openPullRequest } from "./repo-pull-request.js";
import {
  isOurScript,
  isShort,
  readMade,
  renderShortScript,
  servesShortScript,
  sha256,
  withMade,
  type Made,
} from "./repo-script.js";

/**
 * `setup repo [<folder>] [--write]`: ONE repository set up for a cloud agent's sandbox, with no HQ, no
 * server and no account. It reads what the repository already says about itself (its lockfile, its
 * dependencies, a compose file), and plans the files that make a cloud session start ready:
 *
 *   .devcontainer/devcontainer.json    written only when there is none; the same file a pod is made from later
 *   .devcontainer/sandbox-setup.sh     the setup script: the short form (`repo-script.ts`), which gets one release
 *                                      of HQ by its commit, or the whole one (`runtime/in-place`), made from that file
 *   .claude/settings.json              the session-start hook that runs the script in a cloud session
 *   .github/workflows/sandbox-setup.yml   the check that runs the script on a fresh runner
 *   .gitignore                         the env file the script writes, when git does not ignore it yet
 *
 * Bare, it writes nothing and prints the plan. Run again, it brings the files up to date and leaves a person's
 * own as they are. `--remove` takes out what it made and nothing else, and `--pull-request` puts either change in
 * one pull request of the repository's own `origin`.
 */

const SETTINGS = ".claude/settings.json";

interface PlannedFile {
  path: string;
  action: "create" | "update" | "keep" | "remove";
  /** What it is for, in a few words. */
  why: string;
  content?: string;
  mode?: number;
}

interface RepoSetupReport {
  ok: boolean;
  /** `dry-run`: nothing was written. `unchanged`: everything was there already. */
  status: "dry-run" | "written" | "unchanged" | "refused";
  dir: string;
  name: string;
  /** What was read in the repository, and what follows from it. */
  found: string[];
  files: Pick<PlannedFile, "path" | "action" | "why">[];
  /** What a person should know: what is not done, and what was left alone. */
  notes: string[];
  errors: string[];
  /** The pull request, or the page that opens it. */
  pullRequest?: string;
  next: string;
}

interface Needs {
  postgres: boolean;
  redis: boolean;
  /** The port its dev server listens on by default. */
  port?: number;
  why: string[];
}

const readText = (file: string): string => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** The framework a repository depends on, and the port its dev server listens on by default. */
const DEV_PORTS: readonly [string, number][] = [
  ["next", 3000],
  ["nuxt", 3000],
  ["@remix-run/dev", 3000],
  ["astro", 4321],
  ["@angular/core", 4200],
  ["vite", 5173],
];

const POSTGRES_PACKAGES = [
  "pg",
  "postgres",
  "pg-promise",
  "@neondatabase/serverless",
];
const REDIS_PACKAGES = ["redis", "ioredis", "bullmq", "bull"];
const COMPOSE_FILES = [
  "compose.yml",
  "compose.yaml",
  "docker-compose.yml",
  "docker-compose.yaml",
];

/** What the repository says it needs, read from its own files. A guess is always said with its reason. */
export function findNeeds(dir: string): Needs {
  const why: string[] = [];
  let deps: Record<string, unknown> = {};
  const manifest = readText(path.join(dir, "package.json"));
  if (manifest !== "")
    try {
      const pkg = JSON.parse(manifest) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      deps = { ...pkg.dependencies, ...pkg.devDependencies };
    } catch {
      why.push("package.json is not JSON, so its dependencies were not read");
    }
  const python = ["pyproject.toml", "requirements.txt"]
    .map((f) => readText(path.join(dir, f)))
    .join("\n");
  const compose = COMPOSE_FILES.map((f) => ({
    file: f,
    text: readText(path.join(dir, f)),
  })).find((c) => c.text !== "");
  const reason = (
    packages: readonly string[],
    pythonName: RegExp,
    image: RegExp,
  ): string | undefined => {
    const dep = packages.find((p) => Object.hasOwn(deps, p));
    if (dep) return `package.json depends on ${dep}`;
    const py = pythonName.exec(python)?.[1];
    if (py) return `its Python dependencies name ${py}`;
    if (compose && image.test(compose.text))
      return `${compose.file} runs its image`;
    return undefined;
  };
  const prisma = readText(path.join(dir, "prisma", "schema.prisma"));
  const postgres =
    reason(
      POSTGRES_PACKAGES,
      /^[\s"']*(psycopg2?(?:-binary)?|asyncpg)\b/m,
      /image:\s*["']?(?:\S*\/)?(?:postgres|postgis|pgvector)\b/,
    ) ??
    (/provider\s*=\s*"postgresql"/.test(prisma)
      ? "prisma/schema.prisma uses postgresql"
      : undefined);
  const redis = reason(
    REDIS_PACKAGES,
    /^[\s"']*(redis|celery)\b/m,
    /image:\s*["']?(?:\S*\/)?(?:redis|valkey)\b/,
  );
  const web = DEV_PORTS.find(([p]) => Object.hasOwn(deps, p));
  if (postgres) why.push(`PostgreSQL, as DATABASE_URL: ${postgres}`);
  if (redis) why.push(`Redis, as REDIS_URL: ${redis}`);
  if (web)
    why.push(
      `a web server on port ${web[1]}: package.json depends on ${web[0]}`,
    );
  return {
    postgres: postgres !== undefined,
    redis: redis !== undefined,
    ...(web ? { port: web[1] } : {}),
    why,
  };
}

const LOCKFILES: readonly [string, string][] = [
  ["pnpm-lock.yaml", "pnpm"],
  ["package-lock.json", "npm"],
  ["yarn.lock", "yarn"],
  ["uv.lock", "uv"],
];

function git(dir: string, ...args: string[]): { code: number; out: string } {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  return { code: r.status ?? 1, out: (r.stdout ?? "").trim() };
}

/**
 * What a cloud session runs when it starts: the script, its output kept in a file, and one line that says
 * how to run a command. It does nothing on a person's own computer.
 */
export function sessionHook(name: string): string {
  const log = "/tmp/sandbox-setup.log";
  return [
    'if [ "${CLAUDE_CODE_REMOTE:-}" = true ]; then',
    `if bash "$CLAUDE_PROJECT_DIR/${STARTER_SCRIPT}" > ${log} 2>&1;`,
    `then echo "This sandbox is set up. To run a command with the repository's services and environment: bash ${STARTER_SCRIPT} --in ${name} <command>";`,
    `else echo "The sandbox setup failed. The end of its log (${log}):"; tail -n 20 ${log}; fi; fi`,
  ].join(" ");
}

/** The settings file with the hook in it, or why it is left as it is. */
function settingsWithHook(
  before: string | undefined,
  command: string,
): { content: string } | { keep: true } | { byHand: string } {
  const entry = {
    matcher: "startup|resume",
    hooks: [{ type: "command", command, timeout: 900 }],
  };
  const render = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;
  if (before === undefined)
    return { content: render({ hooks: { SessionStart: [entry] } }) };
  if (before.includes(STARTER_SCRIPT)) return { keep: true };
  let doc: { hooks?: Record<string, unknown[]> };
  try {
    doc = JSON.parse(before) as typeof doc;
  } catch {
    return { byHand: "it is not plain JSON" };
  }
  // Written back only where that changes nothing else in the file.
  if (render(doc) !== before) return { byHand: "its layout would change" };
  return {
    content: render({
      ...doc,
      hooks: {
        ...doc.hooks,
        SessionStart: [...(doc.hooks?.SessionStart ?? []), entry],
      },
    }),
  };
}

/** The keys of the standard file a sandbox acts on; what the rest says is an image's or an editor's. */
const ACTED_ON = new Set([
  "name",
  "features",
  "forwardPorts",
  "portsAttributes",
  "onCreateCommand",
  "updateContentCommand",
  "postCreateCommand",
  "postStartCommand",
  "containerEnv",
  "remoteEnv",
  "customizations",
]);
const MADE_BY_IMAGE = ["build", "dockerFile", "dockerComposeFile"];

/**
 * The dev-container file as the script reads it. A person's own file is the standard's, written for an editor:
 * it may build its image, name a compose file, or forward no port. A pod refuses those; a sandbox has no
 * image at all, so what it cannot act on is left out here and said, and the file itself is not touched.
 */
function readForSandbox(text: string): {
  text: string;
  notes: string[];
} {
  const doc = parseJsonc(text) as unknown;
  if (typeof doc !== "object" || doc === null || Array.isArray(doc))
    return { text, notes: [] };
  const raw = doc as Record<string, unknown>;
  const notes: string[] = [];
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(raw).filter(([k]) => ACTED_ON.has(k)),
  );
  const image = MADE_BY_IMAGE.find((k) => raw[k] !== undefined);
  if (image)
    notes.push(
      `\`${image}\` is not run in a sandbox: for a tool it installs, name a Feature or add a \`postCreateCommand\`. A pod (hq setup host) needs an \`image\` instead`,
    );
  out.image = "sandbox";
  if (isRecord(raw.features)) {
    const kept = Object.entries(raw.features).filter(
      ([id]) => resolveFeatureId(id) !== undefined,
    );
    for (const id of Object.keys(raw.features))
      if (resolveFeatureId(id) === undefined)
        notes.push(
          `${id} is not installed in a sandbox: it is not a Feature the engine ships`,
        );
    out.features = Object.fromEntries(kept);
  }
  // Values an editor fills in from the machine it runs on.
  for (const block of ["containerEnv", "remoteEnv"] as const) {
    if (!isRecord(raw[block])) continue;
    const entries = Object.entries(raw[block]);
    const mine = entries.filter(
      ([, v]) =>
        typeof v !== "string" || !/\$\{(?:localEnv|containerEnv):/.test(v),
    );
    if (mine.length < entries.length)
      notes.push(
        `${block} reads the machine of whoever opens it, so these are not set in a sandbox: ${entries
          .filter((e) => !mine.includes(e))
          .map(([k]) => k)
          .join(", ")}`,
      );
    out[block] = Object.fromEntries(mine);
  }
  const ports = Array.isArray(raw.forwardPorts)
    ? raw.forwardPorts.filter((p) => typeof p === "number")
    : [];
  const listed = ports.length > 0 ? ports : [3000];
  const attributes = isRecord(raw.portsAttributes) ? raw.portsAttributes : {};
  out.forwardPorts = listed;
  out.portsAttributes = Object.fromEntries(
    listed.map((p) => {
      const own = attributes[String(p)];
      return [String(p), { label: `port-${p}`, ...(isRecord(own) ? own : {}) }];
    }),
  );
  return { text: JSON.stringify(out), notes };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface RepoSetupOptions {
  dir: string;
  name?: string | undefined;
  ports?: readonly string[] | undefined;
  /** The form of the script; default: the one that is there, else the short one. */
  script?: "short" | "whole" | undefined;
  /** Write the GitHub check. */
  check: boolean;
  /** The release a short script names; default: the one this engine runs. */
  release?: EngineRelease | undefined;
  write: boolean;
  env: NodeJS.ProcessEnv;
}

/** `owner/name` of the `origin` of a checkout, where that is on GitHub. */
function originOf(dir: string) {
  const { code, out } = git(dir, "remote", "get-url", "origin");
  if (code !== 0) return undefined;
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/](.+?)(?:\.git)?$/.exec(
    out,
  )?.[1];
  return normaliseRepoUrl(ssh ?? out) ?? undefined;
}

/** The model of one repository's sandbox, from its dev-container file. Throws with what the file gets wrong. */
function modelOf(o: {
  dir: string;
  name: string;
  url?: string | undefined;
  devcontainer: string;
  notes: string[];
  env: NodeJS.ProcessEnv;
}): InPlaceModel {
  const target: FleetTarget = {
    name: o.name,
    path: ".",
    dir: o.dir,
    hq: false,
    present: true,
    agent: undefined,
    ref: "main",
    url: o.url ?? `https://github.com/local/${o.name}`,
    kind: "container",
  };
  const { text, notes } = readForSandbox(o.devcontainer);
  o.notes.push(...notes);
  return buildInPlaceModel({
    hqRoot: o.dir,
    alone: { notDone: o.notes },
    targets: [target],
    readDevcontainerText: () => text,
    root: replicaRoot(),
    env: o.env,
  });
}

/**
 * `--print`: the whole script on stdout and nothing else. It is what the short script runs, as root and before
 * anything else is there, so it asks git nothing.
 */
function printScript(dir: string, name: string, env: NodeJS.ProcessEnv) {
  const file = path.join(dir, DEVCONTAINER_PATH);
  if (!fs.existsSync(file)) throw new Error(`${file} is not there`);
  return renderSetupScript(
    modelOf({
      dir,
      name,
      devcontainer: fs.readFileSync(file, "utf8"),
      notes: [],
      env,
    }),
  );
}

/** Writes and deletes what a plan says; a folder it leaves empty goes too. */
function applyPlan(dir: string, planned: readonly PlannedFile[]): void {
  for (const f of planned) {
    const file = path.join(dir, f.path);
    if (f.action === "remove") {
      fs.rmSync(file);
      for (
        let up = path.dirname(file);
        up !== dir && fs.readdirSync(up).length === 0;
        up = path.dirname(up)
      )
        fs.rmdirSync(up);
    } else if (f.content !== undefined) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, f.content);
      if (f.mode !== undefined) fs.chmodSync(file, f.mode);
    }
  }
}

/** Why `dir` is not a repository's own folder, with what to do; undefined when it is one. */
function notARepository(
  dir: string,
): { next: string; error: string } | undefined {
  const top = git(dir, "rev-parse", "--show-toplevel");
  if (top.code !== 0)
    return {
      next: "name the folder of a git repository: hq setup repo <folder>",
      error: `${dir} is not a git repository`,
    };
  if (fs.realpathSync(top.out) !== fs.realpathSync(dir))
    return {
      next: `run it on the repository's own folder: hq setup repo ${top.out}`,
      error: `${dir} is a folder inside the repository ${top.out}`,
    };
  return undefined;
}

function setupRepo(o: RepoSetupOptions): RepoSetupReport {
  const dir = path.resolve(o.dir);
  const url = originOf(dir);
  const name = o.name ?? slugOf(url?.slug.split("/")[1] ?? path.basename(dir));
  const report: RepoSetupReport = {
    ok: false,
    status: "refused",
    dir,
    name,
    found: [],
    files: [],
    notes: [],
    errors: [],
    next: "",
  };
  const refuse = (next: string, ...errors: string[]): RepoSetupReport => ({
    ...report,
    errors,
    next,
  });
  const wrong = notARepository(dir);
  if (wrong) return refuse(wrong.next, wrong.error);

  const at = (rel: string) => path.join(dir, rel);
  const current = (rel: string) =>
    fs.existsSync(at(rel)) ? fs.readFileSync(at(rel), "utf8") : undefined;
  const planned: PlannedFile[] = [];
  const keep = (rel: string, why: string): void => {
    planned.push({ path: rel, action: "keep", why });
  };
  const plan = (
    rel: string,
    content: string,
    why: string,
    mode?: number,
  ): void => {
    const before = current(rel);
    if (before === content) return keep(rel, why);
    planned.push({
      path: rel,
      action: before === undefined ? "create" : "update",
      why,
      content,
      ...(mode === undefined ? {} : { mode }),
    });
  };

  const script = current(STARTER_SCRIPT);
  const made: Made = readMade(script);

  // 1. What the container is.
  const containerWhy = "what this repository needs to run";
  let devcontainer = current(DEVCONTAINER_PATH);
  if (devcontainer === undefined) {
    const needs = findNeeds(dir);
    report.found.push(...needs.why);
    const written = initDevcontainer({
      dir,
      name,
      dryRun: true,
      ports:
        o.ports?.length || needs.port === undefined
          ? o.ports
          : [`web=${needs.port}:public:/`],
      services: {
        ...(needs.postgres
          ? { postgres: { exports: { DATABASE_URL: "app" } } }
          : {}),
        ...(needs.redis ? { redis: { exports: { url: "REDIS_URL" } } } : {}),
      },
    });
    if (!written.ok || written.text === undefined)
      return refuse("fix what is listed, then run it again", ...written.errors);
    devcontainer = written.text;
    made.devcontainer = sha256(devcontainer);
    plan(DEVCONTAINER_PATH, devcontainer, containerWhy);
  } else {
    report.found.push(`${DEVCONTAINER_PATH}, which says what it needs`);
    keep(DEVCONTAINER_PATH, containerWhy);
  }
  const lock = LOCKFILES.find(([f]) => fs.existsSync(at(f)));
  if (lock) report.found.push(`dependencies with ${lock[1]}, from ${lock[0]}`);
  else
    report.notes.push(
      "there is no lockfile to install from (pnpm, npm, yarn or uv): if it needs an install step, add it as a `postClone` hook under `customizations.orchestrator.hooks`",
    );

  let model: InPlaceModel;
  try {
    model = modelOf({
      dir,
      name,
      url: url?.url,
      devcontainer,
      notes: report.notes,
      env: o.env,
    });
  } catch (e) {
    return refuse(
      `fix ${DEVCONTAINER_PATH}, then run it again`,
      ...(e as Error).message.split("\n"),
    );
  }

  // 2. The hook that runs the script, the env file kept out of git, and the check.
  const settings = settingsWithHook(current(SETTINGS), sessionHook(name));
  const hookWhy = "runs the script when a cloud session starts";
  if (current(SETTINGS) === undefined) made.settings = true;
  if ("content" in settings) plan(SETTINGS, settings.content, hookWhy);
  else keep(SETTINGS, hookWhy);
  if ("byHand" in settings)
    report.notes.push(
      `${SETTINGS} is left as it is (${settings.byHand}): add a SessionStart hook that runs \`bash ${STARTER_SCRIPT}\``,
    );
  const repo = model.repos[0];
  if (
    repo?.envFile !== undefined &&
    git(dir, "check-ignore", "-q", repo.envFile).code === 1
  ) {
    const before = current(".gitignore") ?? "";
    made.ignored = repo.envFile;
    plan(
      ".gitignore",
      `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}${repo.envFile}\n`,
      `keeps ${repo.envFile}, which the script writes, out of git`,
    );
  }
  const secrets = repo?.secrets ?? [];
  const check = current(CHECK_FILE);
  if (check !== undefined && !isOurCheck(check))
    report.notes.push(`${CHECK_FILE} is not HQ's: it is left as it is`);
  else if (o.check) {
    plan(
      CHECK_FILE,
      renderCheck({ name, lockfile: lock?.[0], secrets }),
      "proves the setup on a fresh GitHub runner, in the pull requests that touch it",
    );
    if (secrets.length > 0)
      report.notes.push(
        `the check reads the same variables from the repository's Actions secrets, and does not run for a fork's pull request: ${secrets.join(", ")}`,
      );
  }
  if (repo && secrets.length > 0)
    report.notes.push(
      `set these as the cloud environment's own variables, never in a conversation: ${secrets.join(", ")}`,
    );

  // 3. The script, which also carries what was made here.
  const release = o.release ?? checkoutRelease();
  const pinned =
    release !== undefined &&
    (o.release !== undefined || servesShortScript(replicaRoot(), release))
      ? release
      : undefined;
  const wanted =
    o.script ??
    (script !== undefined && isOurScript(script) && !isShort(script)
      ? "whole"
      : "short");
  if (wanted === "short" && pinned === undefined) {
    const why =
      "this hq is no release a short script can name (install one: curl -fsSL https://hqrepo.com/install.sh | sh)";
    if (o.script === "short" || (script !== undefined && isShort(script)))
      return refuse("run it with a released hq, or with --script whole", why);
    report.notes.push(`${STARTER_SCRIPT} is the whole script: ${why}`);
  }
  const short = wanted === "short" && pinned !== undefined;
  plan(
    STARTER_SCRIPT,
    short
      ? renderShortScript({
          name,
          release: pinned,
          repository: REPLICA.engineRepository,
          made,
        })
      : withMade(renderSetupScript(model), made),
    short
      ? `sets a sandbox up from that file, with HQ ${pinned.release} at its commit`
      : "sets a sandbox up from that file; a second run changes nothing",
    0o755,
  );

  report.files = planned.map(({ path: p, action, why }) => ({
    path: p,
    action,
    why,
  }));
  report.ok = true;
  const changes = planned.filter((f) => f.content !== undefined);
  if (changes.length === 0) {
    report.status = "unchanged";
    report.next =
      "nothing to write. When a second repository joins this one: hq setup fleet";
    return report;
  }
  if (!o.write) {
    report.status = "dry-run";
    report.next = "nothing was written yet; run it again with --write";
    return report;
  }
  applyPlan(dir, changes);
  report.status = "written";
  report.next = `commit these files to the default branch, and name \`bash ${STARTER_SCRIPT}\` in the setup field of each cloud environment that uses ${name}. Where that is not set, a Claude Code session of this repository alone runs it by its hook. To set this sandbox up now: bash ${STARTER_SCRIPT}`;
  return report;
}

/** The settings file without the hook: its text, "" when nothing is left in it, or why a person has to do it. */
function settingsWithoutHook(
  before: string,
): { content: string } | { byHand: string } {
  const render = (doc: unknown) => `${JSON.stringify(doc, null, 2)}\n`;
  type Entry = { hooks?: { command?: unknown }[] };
  let doc: { hooks?: { SessionStart?: Entry[] } & Record<string, unknown> };
  try {
    doc = JSON.parse(before) as typeof doc;
  } catch {
    return { byHand: "it is not plain JSON" };
  }
  if (render(doc) !== before) return { byHand: "its layout would change" };
  const ours = (h: { command?: unknown }) =>
    typeof h.command === "string" && h.command.includes(STARTER_SCRIPT);
  const { SessionStart = [], ...others } = doc.hooks ?? {};
  const left = SessionStart.flatMap((e) => {
    if (!e.hooks?.some(ours)) return [e];
    const hooks = e.hooks.filter((h) => !ours(h));
    return hooks.length > 0 ? [{ ...e, hooks }] : [];
  });
  const { hooks: _, ...rest } = doc;
  const hooks = {
    ...others,
    ...(left.length > 0 ? { SessionStart: left } : {}),
  };
  const after = {
    ...rest,
    ...(Object.keys(hooks).length > 0 ? { hooks } : {}),
  };
  return { content: Object.keys(after).length > 0 ? render(after) : "" };
}

/**
 * `--remove`: takes out what `setup repo` made. A file of HQ's own text goes; one that is shared with a person
 * (the settings, `.gitignore`) loses HQ's lines; the dev-container file goes only while it is the text HQ wrote.
 */
function removeRepo(o: {
  dir: string;
  /** The person's own checkout, where the env file is (`dir` may be a worktree made for a pull request). */
  checkout?: string | undefined;
  write: boolean;
}): RepoSetupReport {
  const dir = path.resolve(o.dir);
  const report: RepoSetupReport = {
    ok: false,
    status: "refused",
    dir,
    name: slugOf(originOf(dir)?.name ?? path.basename(dir)),
    found: [],
    files: [],
    notes: [],
    errors: [],
    next: "",
  };
  const wrong = notARepository(dir);
  if (wrong) return { ...report, errors: [wrong.error], next: wrong.next };
  const current = (rel: string) =>
    fs.existsSync(path.join(dir, rel))
      ? fs.readFileSync(path.join(dir, rel), "utf8")
      : undefined;
  const planned: PlannedFile[] = [];
  const remove = (rel: string, why: string) =>
    void planned.push({ path: rel, action: "remove", why });
  const keep = (rel: string, why: string) =>
    void planned.push({ path: rel, action: "keep", why });

  const script = current(STARTER_SCRIPT);
  const ours = script !== undefined && isOurScript(script);
  const made = ours ? readMade(script) : {};
  if (ours) remove(STARTER_SCRIPT, "HQ's script");
  else if (script !== undefined)
    keep(STARTER_SCRIPT, "it is not the script HQ wrote");
  const check = current(CHECK_FILE);
  if (check !== undefined && isOurCheck(check))
    remove(CHECK_FILE, "HQ's check");

  const settings = current(SETTINGS);
  if (settings?.includes(STARTER_SCRIPT) && (ours || script === undefined)) {
    const after = settingsWithoutHook(settings);
    if ("byHand" in after) {
      keep(SETTINGS, "HQ's hook is still in it");
      report.notes.push(
        `${SETTINGS} is left as it is (${after.byHand}): take out the SessionStart hook that runs ${STARTER_SCRIPT}`,
      );
    } else if (after.content === "" && made.settings)
      remove(SETTINGS, "it held HQ's hook and nothing else");
    else
      planned.push({
        path: SETTINGS,
        action: "update",
        why: "takes HQ's hook out",
        content: after.content || "{}\n",
      });
  }

  const devcontainer = current(DEVCONTAINER_PATH);
  if (ours && devcontainer !== undefined) {
    if (made.devcontainer === sha256(devcontainer))
      remove(DEVCONTAINER_PATH, "as HQ wrote it");
    else
      keep(
        DEVCONTAINER_PATH,
        made.devcontainer
          ? "it was edited since HQ wrote it, so it is yours"
          : "HQ has no record of writing it, so it is yours",
      );
  }

  const ignore = current(".gitignore");
  const line = made.ignored;
  if (line !== undefined && ignore?.split("\n").includes(line)) {
    // With the line gone, an env file that is still there could be committed with the values in it.
    const there = [dir, o.checkout ?? dir].some((d) =>
      fs.existsSync(path.join(d, line)),
    );
    if (there) {
      keep(".gitignore", `${line} is still in this checkout`);
      report.notes.push(
        `${line} holds this checkout's environment, so git still ignores it: delete the file, then its line in .gitignore`,
      );
    } else {
      const lines = ignore.split("\n");
      lines.splice(lines.lastIndexOf(line), 1);
      const content = lines.join("\n");
      if (content === "") remove(".gitignore", "it held HQ's line only");
      else
        planned.push({
          path: ".gitignore",
          action: "update",
          why: `takes HQ's line out (${line})`,
          content,
        });
    }
  }

  report.files = planned.map(({ path: p, action, why }) => ({
    path: p,
    action,
    why,
  }));
  report.ok = true;
  const changes = planned.filter((f) => f.action !== "keep");
  if (changes.length === 0) {
    report.status = "unchanged";
    report.next = "nothing of HQ's to remove here";
  } else if (!o.write) {
    report.status = "dry-run";
    report.next = "nothing was removed yet; run it again with --write";
  } else {
    applyPlan(dir, changes);
    report.status = "written";
    report.next =
      "commit this, and HQ is out of the repository. Where an environment's setup field names the script, clear it";
  }
  return report;
}

/** What the pull request says: for a maintainer who has never heard of HQ. */
function pullRequestText(r: RepoSetupReport, remove: boolean) {
  const files = r.files
    .filter((f) => f.action !== "keep")
    .map((f) => `- \`${f.path}\` (${f.action}): ${f.why}`);
  const notes = r.notes.map((n) => `- ${n}`);
  const listed = [
    ...files,
    ...(notes.length ? ["", "Worth knowing:", "", ...notes] : []),
  ];
  return remove
    ? {
        branch: "hq-remove",
        title: "chore: remove the HQ sandbox setup",
        body: [
          "This takes out what `hq setup repo` added. Files that were edited since are kept.",
          "",
          ...listed,
        ].join("\n"),
      }
    : {
        branch: "hq-setup",
        title: "chore: set up sandboxes for coding agents",
        body: [
          "With this, a coding agent's cloud session of this repository can start with its tools, services, environment and dependencies ready. Nothing runs until this is merged, except the check below.",
          "",
          ...listed,
          "",
          `**What runs.** \`${STARTER_SCRIPT}\`, in a cloud session or a CI runner. The hook does nothing on a person's own computer. The script is made by [HQ](https://github.com/${REPLICA.engineRepository}), which is open source; there is no service behind it and nothing to sign up for.`,
          "",
          ...(r.files.some((f) => f.path === CHECK_FILE)
            ? [
                "**Proof.** The check `The sandbox sets up` runs the same script on a fresh GitHub runner, with read access to this repository only.",
                "",
              ]
            : []),
          "**The way out.** `hq setup repo --remove --write` deletes these files again and keeps what you edited. They belong to this repository and can also be deleted by hand.",
        ].join("\n"),
      };
}

function renderSetupRepo(r: RepoSetupReport): string {
  const done = r.status === "written";
  const verb = {
    create: done ? "wrote" : "write",
    update: done ? "updated" : "update",
    keep: "keep",
    remove: done ? "removed" : "remove",
  } as const;
  const width = Math.max(0, ...r.files.map((f) => f.path.length));
  return [
    `${r.name}: ${r.dir}`,
    ...(r.found.length ? ["found:", ...r.found.map((f) => `  ${f}`)] : []),
    ...(r.files.length
      ? [
          "files:",
          ...r.files.map(
            (f) =>
              `  ${verb[f.action].padEnd(7)} ${f.path.padEnd(width)}  ${f.why}`,
          ),
        ]
      : []),
    ...r.notes.map((n) => `note: ${n}`),
    ...r.errors.map((e) => `error: ${e}`),
    `next: ${r.next}`,
  ].join("\n");
}

export async function setupRepoVerb(ctx: VerbContext): Promise<number> {
  const { flags, io } = ctx;
  if (ctx.args.length > 1)
    throw new UsageError("setup repo takes one folder (default: this one)");
  const dir = path.resolve(ctx.args[0] ?? ".");
  const script = flagString(flags, "script");
  if (script !== undefined && script !== "short" && script !== "whole")
    throw new UsageError("--script takes `short` or `whole`");
  const remove = flags.remove === true;
  const setsUp = ["name", "port", "script", "no-check", "print"];
  const beside = remove && setsUp.find((f) => flags[f] !== undefined);
  if (beside) throw new UsageError(`--${beside} means nothing with --remove`);
  if (flags.print === true) {
    const others = [
      "write",
      "pull-request",
      "json",
      "script",
      "port",
      "no-check",
    ];
    if (others.some((f) => flags[f] !== undefined))
      throw new UsageError("--print takes a folder and --name, nothing else");
    const name =
      flagString(flags, "name") ??
      slugOf(originOf(dir)?.name ?? path.basename(dir));
    try {
      io.out(printScript(dir, name, io.env));
      return 0;
    } catch (e) {
      io.err(`error: ${(e as Error).message}`);
      return 1;
    }
  }
  const change = (at: string, write: boolean): RepoSetupReport =>
    remove
      ? removeRepo({ dir: at, checkout: dir, write })
      : setupRepo({
          dir: at,
          name: flagString(flags, "name"),
          ports: flagValues(flags, "port"),
          script,
          check: flags["no-check"] !== true,
          write,
          env: io.env,
        });
  const report =
    flags["pull-request"] === true
      ? inPullRequest(dir, remove, flags.write === true, change, io.env)
      : change(dir, flags.write === true);
  emit(io, flags.json === true, report, renderSetupRepo);
  return report.ok ? 0 : 1;
}

/** The change as one pull request in `origin`: shown first, opened with --write. */
function inPullRequest(
  dir: string,
  remove: boolean,
  write: boolean,
  change: (at: string, write: boolean) => RepoSetupReport,
  env: NodeJS.ProcessEnv,
): RepoSetupReport {
  const shown = change(dir, false);
  if (!shown.ok) return shown;
  const slug = originOf(dir)?.slug;
  if (slug === undefined)
    return {
      ...shown,
      ok: false,
      status: "refused",
      errors: ["origin is not a repository on GitHub"],
      next: "write the files with --write and open the change where the repository lives",
    };
  if (!write) {
    const { title, branch } = pullRequestText(shown, remove);
    return {
      ...shown,
      next: `nothing was written yet. With --write too, this opens "${title}" in ${slug}, from a branch ${branch} off its default branch; your checkout stays as it is`,
    };
  }
  const { result, pr, error } = openPullRequest({
    dir,
    slug,
    env,
    change: (tree) => {
      const report = change(tree, true);
      return {
        report,
        files:
          report.status === "written"
            ? report.files.filter((f) => f.action !== "keep").map((f) => f.path)
            : [],
      };
    },
    text: ({ report }) => pullRequestText(report, remove),
  });
  const report = { ...(result?.report ?? shown), dir };
  if (error !== undefined)
    return {
      ...report,
      ok: false,
      status: "refused",
      errors: [error],
      next: "nothing was opened; fix it, then run it again",
    };
  if (pr === undefined)
    return report.ok
      ? {
          ...report,
          next: `the default branch of ${slug} has nothing to change`,
        }
      : report;
  return {
    ...report,
    pullRequest: pr.url,
    next: pr.opened
      ? `review and merge ${pr.url}`
      : `the branch is pushed; gh could not open the pull request (${pr.why}). Open it here: ${pr.url}`,
  };
}
