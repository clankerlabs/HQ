import { devImageRef } from "./devcontainer/ordinary.js";
import { CUSTOMIZATIONS_KEY } from "./schema/customizations.js";
import { loadComposeFiles } from "./devcontainer/compose.js";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { findDevcontainer } from "./devcontainer/build.js";
import { parseJsonc } from "./devcontainer/jsonc.js";
import {
  readDevcontainer,
  type ReadDevcontainerResult,
} from "./devcontainer/read.js";
import { initHost } from "./init-host.js";
import { slugOf } from "./init.js";
import { execProgram, type ReadinessProbes } from "./readiness.js";
import { baseImageRef, schemaId } from "./replica.js";
import { normaliseRepoUrl, type RepoIdentity } from "./schema/fleet.js";
import {
  flagString,
  UsageError,
  type Io,
  type VerbContext,
  type VerbHandler,
} from "./verb-io.js";

/**
 * `try [<owner/name>]`: a first container on this machine, with one command, no server and no account.
 *
 * It adds no way of its own to run anything. It writes the two files a person would write (the host file
 * of `init host --profile docker` and a dev-container file for one public repository) in a folder of its
 * own, `$XDG_DATA_HOME/hq/try`, and runs the verbs of the quickstart on them: `host images`, `host up`,
 * `container provision`. A repository that has a dev-container file of its own is taken as that file says
 * (with `devcontainer build` for its image), unless `--run` says how to start it. `try shell` and `try down` are `container shell`, and `container purge` with
 * `host down`, on the same two files. No repository and no HQ is touched.
 */

const HOST = "try";
const USER = "me";
const SAMPLE = "octocat/Hello-World";
/** Its own Procfile, so a repository's `Procfile.dev` is never overwritten. */
const PROCFILE = ".hq-try.Procfile";
const DEFAULT_PORT = 8000;
/** The base image, its build cache and a clone; less than this and the build is likely to fill the disk. */
const DISK_GIB = 15;

/** The engine's verbs this one runs, and what it asks the machine; tests inject fakes. */
export interface TryWorld {
  images: VerbHandler;
  build: VerbHandler;
  up: VerbHandler;
  provision: VerbHandler;
  shell: VerbHandler;
  purge: VerbHandler;
  down: VerbHandler;
  exec: ReadinessProbes["exec"];
  /** Whether something answers on this loopback port. */
  answers: (port: number) => Promise<boolean>;
  /** Free GiB on the disk that holds `dir`; undefined when it cannot be read. */
  freeGib: (dir: string) => number | undefined;
  now: () => number;
}

/* oxlint-disable typescript/no-require-imports */
function realWorld(io: Io): TryWorld {
  const host = require("./host/verbs.js") as typeof import("./host/verbs.js");
  const container =
    require("./container/verbs.js") as typeof import("./container/verbs.js");
  const devcontainer =
    require("./devcontainer/verb.js") as typeof import("./devcontainer/verb.js");
  return {
    images: host.hostImagesVerb,
    build: (ctx) => devcontainer.devcontainerBuildVerb(ctx),
    up: host.hostUpVerb,
    provision: container.containerProvisionVerb,
    shell: container.containerShellVerb,
    purge: container.containerPurgeVerb,
    down: host.hostDownVerb,
    exec: execProgram(io.env),
    answers: (port) =>
      new Promise((resolve) => {
        const socket = net.connect({ host: "127.0.0.1", port });
        const end = (yes: boolean): void => {
          socket.destroy();
          resolve(yes);
        };
        socket.setTimeout(2000, () => end(false));
        socket.once("connect", () => end(true));
        socket.once("error", () => end(false));
      }),
    freeGib: (dir) => {
      try {
        const s = fs.statfsSync(dir);
        return (s.bavail * s.bsize) / 1024 ** 3;
      } catch {
        return undefined;
      }
    },
    now: () => Date.now(),
  };
}
/* oxlint-enable typescript/no-require-imports */

/** The trial's folder and the files in it. */
function layout(env: NodeJS.ProcessEnv) {
  const data =
    env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share");
  const dir = path.join(data, "hq", "try");
  const repos = path.join(dir, "repos");
  return {
    dir,
    spec: path.join(dir, "hosts", `${HOST}.yml`),
    file: (slug: string) => path.join(repos, slug, "devcontainer.json"),
    /** The repository as it is on GitHub, for its own dev-container file and the image that describes. */
    clone: (slug: string) => path.join(repos, slug, slug),
    /** The repositories a trial was started for, by slug. */
    slugs: (): string[] =>
      fs.existsSync(repos) ? fs.readdirSync(repos).sort() : [],
  };
}

/** The loopback port the trial's host answers on, from its own file. */
function portOf(spec: string): number {
  const m = /^ {4}port: (\d+)$/m.exec(fs.readFileSync(spec, "utf8"));
  return m ? Number(m[1]) : 80;
}

/** `'<text>'` for a shell. */
const quoted = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

interface Wanted {
  repo: RepoIdentity;
  slug: string;
  branch: string;
  setup?: string | undefined;
  run: string;
  serves: number;
}

/** The dev-container file of one public repository, on the image this machine builds. */
export function tryDevcontainer(w: Wanted): string {
  return `${JSON.stringify(
    {
      name: w.slug,
      image: baseImageRef("localhost/hq"),
      forwardPorts: [w.serves],
      portsAttributes: { [String(w.serves)]: { label: "web" } },
      onCreateCommand: `printf '%s\\n' ${quoted(`web: ${w.run}`)} > ${PROCFILE}`,
      ...(w.setup !== undefined ? { postCreateCommand: w.setup } : {}),
      customizations: {
        orchestrator: {
          $schema: schemaId("devcontainer-customizations.v1.json"),
          repo: { name: w.slug, url: w.repo.url, defaultBranch: w.branch },
          hostnames: { default: "{user}-{repo}.{zone}" },
          procfile: PROCFILE,
          ports: { web: { public: true, default: true, health: "/" } },
        },
      },
    },
    null,
    2,
  )}\n`;
}

/** What the trial adds to a repository's own dev-container file: where the repository is, and that its ports are open on this machine. */
async function ownDevcontainer(
  raw: Record<string, unknown>,
  w: Pick<Wanted, "repo" | "slug" | "branch"> & {
    /** The folder this file is written to, and the one theirs is in. */
    folder: string;
    theirs: string;
  },
): Promise<{ text: string; read: ReadDevcontainerResult }> {
  const customizations = (raw.customizations ?? {}) as Record<string, unknown>;
  const ours = (customizations[CUSTOMIZATIONS_KEY] ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const write = (more: Record<string, unknown>): string =>
    `${JSON.stringify(
      {
        ...raw,
        // From the trial's own folder, where this file is written.
        ...(raw.dockerComposeFile !== undefined
          ? {
              dockerComposeFile: [raw.dockerComposeFile]
                .flat()
                .map((p) =>
                  path.relative(w.folder, path.join(w.theirs, String(p))),
                ),
            }
          : {}),
        customizations: {
          ...customizations,
          [CUSTOMIZATIONS_KEY]: {
            ...ours,
            $schema: schemaId("devcontainer-customizations.v1.json"),
            repo: { name: w.slug, url: w.repo.url, defaultBranch: w.branch },
            hostnames: { default: "{user}-{repo}.{zone}" },
            // Built here, under this machine's name for it.
            image: { ...ours.image, publish: devImageRef({ name: w.slug }) },
            ...more,
          },
        },
      },
      null,
      2,
    )}\n`;
  const read = async (text: string): Promise<ReadDevcontainerResult> =>
    readDevcontainer(text, {
      label: `${w.repo.slug}'s dev-container file`,
      path: path.join(w.folder, "devcontainer.json"),
      files: await loadComposeFiles(
        text,
        path.join(w.folder, "devcontainer.json"),
      ),
      hostRef: `./hosts/${HOST}.yml`,
    });
  const first = await read(write({}));
  if (!first.ok) return { text: "", read: first };
  const theirs = (ours.ports ?? {}) as Record<string, object>;
  const text = write({
    ports: Object.fromEntries(
      first.manifest.ports.map((p) => [
        p.name,
        { ...theirs[p.name], public: true, default: p.default },
      ]),
    ),
  });
  return { text, read: await read(text) };
}

/** The dev-container file the repository has, if it has one, from a clone of its default branch. */
async function theirDevcontainer(
  world: TryWorld,
  repo: RepoIdentity,
  clone: string,
): Promise<{ raw: Record<string, unknown>; folder: string } | undefined> {
  fs.rmSync(clone, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  const r = await world.exec(
    "env",
    [
      "GIT_TERMINAL_PROMPT=0",
      ...["git", "-c", "credential.helper=", "clone", "--quiet"],
      ...["--depth", "1", repo.url, clone],
    ],
    600_000,
  );
  if (r.code !== 0)
    throw new Error(
      `${repo.url} could not be cloned${r.err.trim() ? ` (git: ${r.err.trim().split("\n")[0]})` : ""}`,
    );
  if (!fs.existsSync(clone)) return undefined;
  let file: string;
  try {
    file = findDevcontainer(clone).file;
  } catch {
    return undefined;
  }
  return {
    raw: parseJsonc(fs.readFileSync(file, "utf8")) as Record<string, unknown>,
    folder: path.dirname(file),
  };
}

/** The default branch of a public repository, asked with no credential; or why there is none. */
async function defaultBranch(
  world: TryWorld,
  repo: RepoIdentity,
): Promise<{ branch: string } | { error: string }> {
  const r = await world.exec(
    "env",
    [
      "GIT_TERMINAL_PROMPT=0",
      "git",
      "-c",
      "credential.helper=",
      "ls-remote",
      "--symref",
      repo.url,
      "HEAD",
    ],
    30_000,
  );
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(r.out)?.[1];
  if (r.code === 0 && branch) return { branch };
  return {
    error: `${repo.url} cannot be read without signing in: \`hq try\` needs a public repository that has a commit${r.err.trim() ? ` (git: ${r.err.trim().split("\n")[0]})` : ""}`,
  };
}

/** What has to be here before anything is written, as one line that says what to do; or nothing. */
async function engineProblem(world: TryWorld): Promise<string | undefined> {
  const server = await world.exec(
    "docker",
    ["version", "--format", "{{.Server.Version}}"],
    20_000,
  );
  if (server.code === 127)
    return "Docker is not installed here: install Docker Engine with its compose plugin (https://docs.docker.com/engine/install/), then run this again";
  if (server.code !== 0)
    return `Docker does not answer: start it, and let your user run \`docker ps\`, then run this again (${server.err.trim().split("\n")[0] ?? ""})`;
  const compose = await world.exec("docker", ["compose", "version"], 20_000);
  if (compose.code !== 0)
    return "Docker's compose plugin is not installed here: install `docker-compose-plugin`, then run this again";
  return undefined;
}

const span = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

/**
 * Run the engine's verb as a step: one line when it starts and one when it is done. What the verb itself
 * says is shown with `--verbose`, and whenever it fails.
 */
async function step(
  io: Io,
  world: TryWorld,
  verbose: boolean,
  title: string,
  verb: VerbHandler,
  flags: VerbContext["flags"],
  args: string[] = [],
): Promise<boolean> {
  io.out(title);
  const said: string[] = [];
  const say = verbose ? io.out : (s: string) => void said.push(s);
  const start = world.now();
  const waiting = setInterval(
    () => io.out(`  still working, ${span(world.now() - start)}`),
    60_000,
  );
  waiting.unref();
  let code: number;
  try {
    code = await verb({
      args,
      flags,
      argv: [],
      io: { ...io, out: say, err: say },
    });
  } catch (e) {
    said.push(`error: ${(e as Error).message}`);
    code = 1;
  } finally {
    clearInterval(waiting);
  }
  if (code === 0) {
    io.out(`  done in ${span(world.now() - start)}`);
    return true;
  }
  for (const line of said) io.err(line);
  return false;
}

function wantedRepo(ctx: VerbContext): RepoIdentity {
  if (ctx.args.length > 1)
    throw new UsageError("try takes one repository, `<owner>/<name>`");
  const given = ctx.args[0] ?? SAMPLE;
  const repo = normaliseRepoUrl(given);
  if (!repo)
    throw new UsageError(
      `\`${given}\` is not a GitHub repository (\`<owner>/<name>\`, or its https://github.com address)`,
    );
  return repo;
}

function portFlag(ctx: VerbContext, name: string): number | undefined {
  const v = flagString(ctx.flags, name);
  if (v === undefined) return undefined;
  if (!/^\d{1,5}$/.test(v) || Number(v) < 1 || Number(v) > 65535)
    throw new UsageError(`--${name} \`${v}\` is not a port (1 to 65535)`);
  return Number(v);
}

export async function tryVerb(
  ctx: VerbContext,
  world: TryWorld = realWorld(ctx.io),
): Promise<number> {
  const { io, flags } = ctx;
  const repo = wantedRepo(ctx);
  const run = flagString(flags, "run");
  const serves = portFlag(ctx, "serves");
  if ((run === undefined) !== (serves === undefined))
    throw new UsageError(
      "--run and --serves go together: the command that starts the app, and the port it listens on (on 0.0.0.0)",
    );
  for (const name of ["run", "setup"])
    if (/[\r\n]/.test(flagString(flags, name) ?? ""))
      throw new UsageError(`--${name} is one line`);
  const port = portFlag(ctx, "port");
  const refuse = (message: string): number => {
    io.err(`error: ${message}`);
    return 1;
  };

  const at = layout(io.env);
  const slug = slugOf(repo.name);
  const fresh = !fs.existsSync(at.spec);
  const file = at.file(slug);
  if (
    fs.existsSync(file) &&
    !fs.readFileSync(file, "utf8").includes(`"${repo.url}"`)
  )
    return refuse(
      `the trial already has another repository called ${slug}: \`hq try down --yes\` removes the trial, then run this again`,
    );
  if (!fresh && port !== undefined && port !== portOf(at.spec))
    return refuse(
      `the trial already runs on port ${portOf(at.spec)}: \`hq try down --yes\` removes it, then run this again with --port ${port}`,
    );

  const problem = await engineProblem(world);
  if (problem) return refuse(problem);
  if (fresh) {
    const names = await world.exec(
      "docker",
      ["ps", "-a", "--format", "{{.Names}}"],
      20_000,
    );
    if (names.out.split("\n").includes("traefik"))
      return refuse(
        "a container named `traefik` is already on this machine, and an HQ host needs that name (another HQ host, or a proxy of yours): remove it, or try HQ on another machine",
      );
    if (await world.answers(port ?? 80))
      return refuse(
        `port ${port ?? 80} is in use on this machine: choose a free one, such as \`hq try --port 8080\``,
      );
  }
  const found = await defaultBranch(world, repo);
  if ("error" in found) return refuse(found.error);

  const setup = flagString(flags, "setup");
  const clone = at.clone(slug);
  const theirs =
    run === undefined && setup === undefined
      ? await theirDevcontainer(world, repo, clone)
      : undefined;
  const generic = (): { text: string; read: ReadDevcontainerResult } => {
    const text = tryDevcontainer({
      repo,
      slug,
      branch: found.branch,
      setup,
      run: run ?? `python3 -m http.server ${DEFAULT_PORT}`,
      serves: serves ?? DEFAULT_PORT,
    });
    return {
      text,
      read: readDevcontainer(text, {
        label: file,
        hostRef: `./hosts/${HOST}.yml`,
      }),
    };
  };
  const { text, read } = theirs
    ? await ownDevcontainer(theirs.raw, {
        repo,
        slug,
        branch: found.branch,
        folder: path.dirname(file),
        theirs: theirs.folder,
      })
    : generic();
  if (!read.ok) return refuse(read.errors.join("\n"));

  if (process.platform !== "linux")
    io.err(
      "note: HQ has run on Linux only; this machine is not Linux, so a step may fail",
    );
  const built = await world.exec(
    "docker",
    ["image", "inspect", baseImageRef("localhost/hq")],
    20_000,
  );
  if (built.code !== 0) {
    const root = await world.exec(
      "docker",
      ["info", "--format", "{{.DockerRootDir}}"],
      20_000,
    );
    const free = world.freeGib(root.out.trim() || "/");
    if (free !== undefined && free < DISK_GIB)
      io.err(
        `note: ${Math.floor(free)} GiB of disk is free, and the image build needs about ${DISK_GIB}`,
      );
  }

  if (fresh) {
    const host = initHost({
      dir: at.dir,
      profile: "docker",
      id: HOST,
      ...(port !== undefined ? { port: String(port) } : {}),
      ci: Boolean(io.env.CI),
    });
    if (!host.ok) return refuse(host.errors.join("\n"));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);

  const verbose = flags.verbose === true;
  const one = { host: at.spec, user: USER, repo: file };
  const steps = theirs ? 4 : 3;
  io.out(`HQ on this machine: ${repo.slug}, no server and no account.\n`);
  if (theirs) {
    io.out(`It has a dev-container file, which is used as it is.`);
    for (const w of read.warnings) io.out(`  ${w}`);
  }
  const ok =
    (await step(
      io,
      world,
      verbose,
      built.code === 0
        ? `1/${steps} The developer image`
        : `1/${steps} Build the developer image (10 to 15 minutes, the first time only)`,
      world.images,
      { host: at.spec },
    )) &&
    (!theirs ||
      (await step(
        io,
        world,
        verbose,
        `2/4 Build ${repo.slug}'s own image, and add HQ to it`,
        world.build,
        { host: at.spec, tag: devImageRef({ name: slug }) },
        [clone],
      ))) &&
    (await step(
      io,
      world,
      verbose,
      `${steps - 1}/${steps} Start HQ on this machine`,
      world.up,
      { host: at.spec },
    )) &&
    (await step(
      io,
      world,
      verbose,
      `${steps}/${steps} Make a container for ${repo.slug}`,
      world.provision,
      one,
    ));
  if (!ok) {
    io.err(
      "\nThe trial stopped there. Run the same command again to go on from it, or `hq try down --yes` to remove it.",
    );
    return 1;
  }
  const p = portOf(at.spec);
  const which = at.slugs().length > 1 ? ` ${slug}` : "";
  io.out(`
Ready: http://${USER}-${slug}.localhost${p === 80 ? "" : `:${p}`}   (this machine only)

  ${`hq try shell${which}`.padEnd(17 + which.length)}  a shell in it, with Claude Code, Codex and the Antigravity CLI installed
  ${"hq try down --yes".padEnd(17 + which.length)}  remove all of it

The files it runs from are in ${at.dir}. Next: hq setup repo, in a repository of yours.`);
  return 0;
}

export async function tryShellVerb(
  ctx: VerbContext,
  world: TryWorld = realWorld(ctx.io),
): Promise<number> {
  const dash = ctx.argv.indexOf("--");
  const command = dash < 0 ? 0 : ctx.argv.length - dash - 1;
  const words = ctx.args.slice(0, ctx.args.length - command);
  const at = layout(ctx.io.env);
  const slugs = at.slugs();
  if (slugs.length === 0) {
    ctx.io.err("error: there is no trial on this machine: `hq try` starts one");
    return 1;
  }
  const slug = words[0] ?? (slugs.length === 1 ? slugs[0]! : "");
  if (words.length > 1 || !slugs.includes(slug))
    throw new UsageError(`try shell takes one of: ${slugs.join(", ")}`);
  return world.shell({
    args: [],
    argv: dash < 0 ? [] : ctx.argv.slice(dash),
    flags: { host: at.spec, user: USER, repo: at.file(slug) },
    io: ctx.io,
  });
}

export async function tryDownVerb(
  ctx: VerbContext,
  world: TryWorld = realWorld(ctx.io),
): Promise<number> {
  const { io, flags } = ctx;
  if (ctx.args.length > 0) throw new UsageError("try down takes no words");
  const at = layout(io.env);
  if (!fs.existsSync(at.spec)) {
    io.out("there is no trial on this machine: nothing to remove");
    return 0;
  }
  const slugs = at.slugs();
  if (flags.yes !== true)
    throw new UsageError(
      `try down removes the trial, with what was changed in its containers and not pushed (${slugs.join(", ") || "no container"}): add --yes to do it`,
    );
  const verbose = flags.verbose === true;
  for (const slug of slugs) {
    const file = at.file(slug);
    if (
      !(await step(
        io,
        world,
        verbose,
        `Remove the container of ${slug}, and its files`,
        world.purge,
        { host: at.spec, user: USER, repo: file },
      ))
    )
      return 1;
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
  if (
    !(await step(io, world, verbose, "Stop HQ on this machine", world.down, {
      host: at.spec,
      yes: true,
    }))
  )
    return 1;
  fs.rmSync(at.dir, { recursive: true, force: true });
  io.out(
    `\nThe trial is gone. The developer image stays, so the next trial starts in about a minute: \`docker image rm ${baseImageRef("localhost/hq")}\` removes it.`,
  );
  return 0;
}
