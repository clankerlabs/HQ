import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseJsonc } from "../devcontainer/jsonc.js";
import { resolveFeatureId } from "../features/catalog.js";
import type { FleetTarget } from "../fleet/list.js";
import { initDevcontainer } from "../init-devcontainer.js";
import { slugOf } from "../init.js";
import { replicaRoot } from "../replica.js";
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

/**
 * `setup repo [<folder>] [--write]`: ONE repository set up for a cloud agent's sandbox, with no HQ, no
 * server and no account. It reads what the repository already says about itself (its lockfile, its
 * dependencies, a compose file), and plans the files that make every session start ready:
 *
 *   .devcontainer/devcontainer.json    written only when there is none; the same file a pod is made from later
 *   .devcontainer/sandbox-setup.sh     the setup script (`runtime/in-place`), rendered from that file
 *   .claude/settings.json              the session-start hook that runs the script in a cloud session
 *   .gitignore                         the env file the script writes, when git does not ignore it yet
 *
 * Bare, it writes nothing and prints the plan. Run again after an edit of the dev-container file, it
 * renders the script again and leaves the rest as it is.
 */

const SETTINGS = ".claude/settings.json";

interface PlannedFile {
  path: string;
  action: "create" | "update" | "keep";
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
  write: boolean;
  env: NodeJS.ProcessEnv;
}

function setupRepo(o: RepoSetupOptions): RepoSetupReport {
  const dir = path.resolve(o.dir);
  const origin = git(dir, "remote", "get-url", "origin");
  const url = origin.code === 0 ? normaliseRepoUrl(origin.out) : undefined;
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
  const top = git(dir, "rev-parse", "--show-toplevel");
  if (top.code !== 0)
    return refuse(
      "name the folder of a git repository: hq setup repo <folder>",
      `${dir} is not a git repository`,
    );
  if (fs.realpathSync(top.out) !== fs.realpathSync(dir))
    return refuse(
      `run it on the repository's own folder: hq setup repo ${top.out}`,
      `${dir} is a folder inside the repository ${top.out}`,
    );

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

  // 1. What the container is.
  const containerWhy = "what this repository needs to run";
  let devcontainer = current(DEVCONTAINER_PATH);
  if (devcontainer === undefined) {
    const needs = findNeeds(dir);
    report.found.push(...needs.why);
    const made = initDevcontainer({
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
    if (!made.ok || made.text === undefined)
      return refuse("fix what is listed, then run it again", ...made.errors);
    devcontainer = made.text;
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

  // 2. The script, rendered from it.
  const target: FleetTarget = {
    name,
    path: ".",
    dir,
    hq: false,
    present: true,
    agent: undefined,
    ref: "main",
    url: url?.url ?? `https://github.com/local/${name}`,
    kind: "container",
  };
  let model: InPlaceModel;
  try {
    const { text, notes } = readForSandbox(devcontainer);
    report.notes.push(...notes);
    model = buildInPlaceModel({
      hqRoot: dir,
      alone: { notDone: report.notes },
      targets: [target],
      readDevcontainerText: () => text,
      root: replicaRoot(),
      env: o.env,
    });
  } catch (e) {
    return refuse(
      `fix ${DEVCONTAINER_PATH}, then run it again`,
      ...(e as Error).message.split("\n"),
    );
  }
  plan(
    STARTER_SCRIPT,
    renderSetupScript(model),
    "sets a sandbox up from that file; a second run changes nothing",
    0o755,
  );

  // 3. The hook that runs it, and the env file kept out of git.
  const settings = settingsWithHook(current(SETTINGS), sessionHook(name));
  const hookWhy = "runs the script when a cloud session starts";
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
    plan(
      ".gitignore",
      `${before}${before === "" || before.endsWith("\n") ? "" : "\n"}${repo.envFile}\n`,
      `keeps ${repo.envFile}, which the script writes, out of git`,
    );
  }
  if (repo && repo.secrets.length > 0)
    report.notes.push(
      `set these as the cloud environment's own variables, never in a conversation: ${repo.secrets.join(", ")}`,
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
  for (const f of changes) {
    fs.mkdirSync(path.dirname(at(f.path)), { recursive: true });
    fs.writeFileSync(at(f.path), f.content!);
    if (f.mode !== undefined) fs.chmodSync(at(f.path), f.mode);
  }
  report.status = "written";
  report.next = `commit these files to the default branch, and every cloud session of ${name} starts set up. To set this sandbox up now: bash ${STARTER_SCRIPT}`;
  return report;
}

function renderSetupRepo(r: RepoSetupReport): string {
  const done = r.status === "written";
  const verb = {
    create: done ? "wrote" : "write",
    update: done ? "updated" : "update",
    keep: "keep",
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
  const report = setupRepo({
    dir: ctx.args[0] ?? ".",
    name: flagString(flags, "name"),
    ports: flagValues(flags, "port"),
    write: flags.write === true,
    env: io.env,
  });
  emit(io, flags.json === true, report, renderSetupRepo);
  return report.ok ? 0 : 1;
}
