import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "esbuild";
import { sha256 } from "../shared/values.ts";
import { cliHome } from "./cli.ts";

/**
 * The program runs from a folder the ENGINE owns: on the runner, never in an adopter's repository. It is
 * rendered here: one module of the engine (the host program, a pod's stage) bundled into one file, a
 * non-secret JSON input beside it, and links to the engine's own provider packages. The resolved secrets
 * reach it in the child's environment (`SECRETS_ENV`). Nothing secret is ever written to disk by the engine.
 */
export const SECRETS_ENV = "ORCHESTRATOR_PROGRAM_SECRETS";
const INPUT_FILE = "input.json";

/** The provider packages a program may import, at the versions the engine depends on. */
export const PROVIDER_PACKAGES = [
  "@pulumi/cloudflare",
  "@pulumi/command",
  "@pulumi/docker",
  "@pulumi/hcloud",
  "@pulumi/random",
  "@upstash/pulumi",
] as const;
const PROGRAM_PACKAGES = ["@pulumi/pulumi", ...PROVIDER_PACKAGES] as const;

/** The framework a repository's config and an owner's provider module import: the engine's own copy. */
const FRAMEWORK_PACKAGE = "@clankerlabs/orchestrator";
const EXTERNALS = ["@pulumi/*", "@pulumiverse/*", "@upstash/pulumi", "node:*"];

/** Absolute path of the framework's own entry, the alias target. */
export function frameworkEntry(): string {
  return path.resolve(import.meta.dirname, "..", "index.ts");
}

/** One file from a module and everything it imports but the provider packages, which stay the engine's. */
export async function bundleModule(from: string, to: string): Promise<void> {
  await build({
    entryPoints: [from],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    outfile: to,
    external: EXTERNALS,
    alias: { [FRAMEWORK_PACKAGE]: frameworkEntry() },
    // The bundle is CommonJS, which has these two names for where it is.
    define: {
      "import.meta.dirname": "__dirname",
      "import.meta.filename": "__filename",
    },
    logLevel: "silent",
  });
}

/**
 * The base a run with no `ORCHESTRATOR_WORKDIR` and no `RUNNER_TEMP` works under:
 * ONE fresh `mkdtemp` folder (mode 0700) per process, removed when the process
 * ends. Never a path another local user could have made first.
 */
let processBase: string | undefined;
export function privateBase(): string {
  if (processBase !== undefined && fs.existsSync(processBase))
    return processBase;
  const made = fs.mkdtempSync(path.join(os.tmpdir(), "orchestrator-"));
  fs.chmodSync(made, 0o700);
  processBase = made;
  process.once("exit", () => {
    try {
      fs.rmSync(made, { recursive: true, force: true });
    } catch {
      // best effort: the folder is private and the OS clears the temp folder
    }
  });
  return made;
}

const WORKDIR_RULE =
  "the work folder must be a real folder this user made, 0700 (remove it, or set ORCHESTRATOR_WORKDIR)";

/**
 * One level of a folder that holds what this user runs or decrypts: created 0700 when it is not there, and
 * REFUSED when it is there and is a symbolic link, a file, another user's, or writable by anyone else. The
 * program found in a work folder is run, and a state folder holds the key beside what it opens.
 */
export function privateFolder(dir: string, rule: string): void {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const st = fs.lstatSync(dir);
  const why = st.isSymbolicLink()
    ? "is a symbolic link"
    : !st.isDirectory()
      ? "is not a folder"
      : typeof process.getuid === "function" && st.uid !== process.getuid()
        ? "is owned by another user"
        : (st.mode & 0o022) !== 0
          ? `is writable by others (mode ${(st.mode & 0o777).toString(8)})`
          : undefined;
  if (why) throw new Error(`${dir} ${why}: ${rule}`);
}

/**
 * The folder for one app + stage: `$ORCHESTRATOR_WORKDIR` (or the runner's temp,
 * or a fresh private folder) / orchestrator / <app> / <stage>. Every level is made
 * 0700 here, or checked where it exists (`privateFolder`); the base is the
 * caller's own choice, so it is trusted as given.
 */
export function workdirFor(
  app: string,
  stage: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const base = env.ORCHESTRATOR_WORKDIR ?? env.RUNNER_TEMP ?? privateBase();
  fs.mkdirSync(base, { recursive: true });
  let dir = base;
  const levels = ["orchestrator", app, stage];
  for (const [i, level] of levels.entries()) {
    if (!level || level === "." || level === ".." || /[\\/\0]/.test(level))
      throw new Error(
        `the work folder's name "${level}" must be a single folder name`,
      );
    dir = path.join(dir, level);
    // The stage's own folder is the caller's to make: a folder home never makes the program's.
    if (i < levels.length - 1 || fs.existsSync(dir))
      privateFolder(dir, WORKDIR_RULE);
  }
  return dir;
}

/** Where a package of the engine's own is installed. */
function packageFolder(name: string): string {
  return path.dirname(
    createRequire(import.meta.filename).resolve(`${name}/package.json`),
  );
}

/** The packages the program may import, by name, linked to the engine's: one copy of each, whoever imports it. */
function linkPackages(dir: string): void {
  for (const name of PROGRAM_PACKAGES) {
    const link = path.join(dir, "node_modules", name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(packageFolder(name), link, "junction");
  }
}

/** `digitalocean` is the vendor's package of that name; a scoped name is the package itself. */
const packageOf = (name: string) =>
  name.startsWith("@") ? name : `@pulumi/${name}`;

/** Those of an owner's packages the engine does not carry; one it carries at another version is refused. */
function addedPackages(
  providers: Readonly<Record<string, string>>,
): Record<string, string> {
  const carried = new Map(
    PROGRAM_PACKAGES.map((name) => [
      name as string,
      (
        JSON.parse(
          fs.readFileSync(
            path.join(packageFolder(name), "package.json"),
            "utf8",
          ),
        ) as { version: string }
      ).version,
    ]),
  );
  const added: Record<string, string> = {};
  for (const [name, version] of Object.entries(providers)) {
    const pkg = packageOf(name);
    const own = carried.get(pkg);
    if (own === undefined) added[pkg] = version;
    else if (own !== version)
      throw new Error(
        `providers.${name} is ${version}, but the engine carries ${name} at ${own}: list it at that version, or leave it out`,
      );
  }
  return added;
}

/**
 * The packages of an owner's own provider module (the spec's `providers`), each at its exact version, installed
 * once per machine and set of versions beside the program itself (cli.ts), however many hosts and developers
 * use them. The engine's packages are given to npm as folders, so an added package resolves the engine's SDK:
 * two copies of it in one program never meet, and the program would wait for ever.
 */
function installPackages(added: Record<string, string>): string {
  const manifest = JSON.stringify({
    name: "program",
    private: true,
    dependencies: {
      "@pulumi/pulumi": `file:${packageFolder("@pulumi/pulumi")}`,
      ...added,
    },
    overrides: { "@pulumi/pulumi": "$@pulumi/pulumi" },
  });
  const home = cliHome();
  const into = path.join(home, "packages", sha256(manifest).slice(0, 16));
  if (fs.existsSync(into)) return into;
  fs.mkdirSync(path.dirname(into), { recursive: true, mode: 0o700 });
  // Installed beside its place and moved there whole: two runs at once never see half of it.
  const tmp = fs.mkdtempSync(path.join(home, ".new-"));
  try {
    fs.writeFileSync(path.join(tmp, "package.json"), manifest);
    execFileSync(
      "npm",
      ["install", "--no-audit", "--no-fund", "--no-package-lock", "--omit=dev"],
      { cwd: tmp, stdio: ["ignore", "ignore", "inherit"] },
    );
    linkPackages(tmp);
    try {
      fs.renameSync(tmp, into);
    } catch (e) {
      if (!fs.existsSync(into)) throw e;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return into;
}

export interface Program {
  app: string;
  stage: string;
  /** Absolute path of the module that declares the resources. */
  module: string;
  /** The named export of that module: `(input, secrets, { app, stage }) => outputs`. */
  exportName: string;
  /** Everything the program needs but the secrets. */
  input: unknown;
  /** A removal leaves every resource where it is (a protected stage). */
  retain?: boolean;
  /** Packages of the owner's own provider module, name to exact version. */
  providers?: Readonly<Record<string, string>>;
}

/** A folder for commands that run no program (a state read, an unlock): the app's name and nothing else. */
export function prepareInert(dir: string, app: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "Pulumi.yaml"),
    `name: ${app}\nruntime: nodejs\nmain: index.cjs\n`,
  );
  return dir;
}

/** Write the program and its input into the folder. The input must carry no secret. */
export async function prepareProgram(dir: string, p: Program): Promise<string> {
  prepareInert(dir, p.app);
  fs.writeFileSync(
    path.join(dir, INPUT_FILE),
    JSON.stringify(p.input, null, 2),
  );
  await bundleModule(p.module, path.join(dir, "program.cjs"));
  fs.writeFileSync(path.join(dir, "index.cjs"), renderIndex(p));
  const added = addedPackages(p.providers ?? {});
  const packages = path.join(dir, "node_modules");
  fs.rmSync(packages, { recursive: true, force: true });
  if (Object.keys(added).length)
    fs.symlinkSync(
      path.join(installPackages(added), "node_modules"),
      packages,
      "junction",
    );
  else linkPackages(dir);
  return dir;
}

/** The program's first file. Deterministic, so a test pins it. */
export function renderIndex(
  p: Pick<Program, "app" | "stage" | "exportName" | "retain">,
): string {
  const lit = (v: unknown) => JSON.stringify(v);
  return `// Rendered by the engine for ${p.app}/${p.stage}; never edited, never committed.
const fs = require("node:fs");
const path = require("node:path");
${
  p.retain
    ? `require("@pulumi/pulumi").runtime.registerResourceTransform(({ props, opts }) => ({
  props,
  opts: { ...opts, retainOnDelete: opts.retainOnDelete ?? true },
}));
`
    : ""
}module.exports = () =>
  require("./program.cjs")[${lit(p.exportName)}](
    JSON.parse(fs.readFileSync(path.join(__dirname, ${lit(INPUT_FILE)}), "utf8")),
    JSON.parse(process.env.${SECRETS_ENV} ?? "{}"),
    { app: ${lit(p.app)}, stage: ${lit(p.stage)} },
  );
`;
}

/** Absolute path of one of this package's own modules, for a program's `module`. */
export function engineModule(relative: string): string {
  return path.resolve(import.meta.dirname, relative);
}
