import type { StateHome } from "../providers/state/types.js";
import {
  AWS_PROVIDER_KEY,
  AWS_PROVIDER_VERSION,
} from "../providers/machine/aws.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The binary reads its entry file, and keeps its working state, in a folder
 * the ENGINE owns: on the runner, never in an adopter's repository. The entry
 * is rendered here from a template; its `run()` imports a module of ours (the
 * host program) or the repository's own `orchestrator.config.ts`, and calls it with
 * a non-secret JSON input file plus the resolved secrets from the child's
 * environment (`ORCHESTRATOR_PROGRAM_SECRETS`). Nothing secret is ever written to
 * disk by the engine.
 */

/** The provider packages the programs use, pinned to the ENGINE's own dependency versions. */
export const PROVIDER_PACKAGES = [
  "@pulumi/cloudflare",
  "@pulumi/hcloud",
  "@pulumi/random",
  "@upstash/pulumi",
] as const;

/** `providers:` for the entry: `{ cloudflare: "6.19.0", …, "@upstash/pulumi": "0.3.14" }`. */
export function providerPins(
  versions: Readonly<Record<string, string>> = engineDependencyVersions(),
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pkg of PROVIDER_PACKAGES) {
    const v = versions[pkg];
    if (!v) throw new Error(`the engine does not pin ${pkg}`);
    const key = pkg.startsWith("@pulumi/") ? pkg.slice("@pulumi/".length) : pkg;
    out[key] = v.replace(/^[~^]/, "");
  }
  return out;
}

/**
 * The compose runtime's providers (`runtime/compose/`): Docker for containers, networks, volumes and
 * images, Command for the host's files and the few steps that are commands by nature. The engine
 * carries their packages (its programs import them), but like a by-token provider they are
 * initialised only for a stage that asks for them, so a host whose runtime declares nothing never
 * starts a Docker client.
 */
export const RUNTIME_PROVIDER_PACKAGES = [
  "@pulumi/docker",
  "@pulumi/command",
] as const;

/**
 * The kubernetes runtime's provider (`runtime/kubernetes/`): every object of a pod's stage and of the
 * host's front door, on the cluster a kubeconfig names. Initialised only for a stage that asks for it.
 */
export const KUBERNETES_PROVIDER_PACKAGES = ["@pulumi/kubernetes"] as const;

function runtimeProviderPins(): Record<string, string> {
  const versions = engineDependencyVersions();
  return Object.fromEntries(
    [...RUNTIME_PROVIDER_PACKAGES, ...KUBERNETES_PROVIDER_PACKAGES].map(
      (pkg) => {
        const v = versions[pkg];
        if (!v) throw new Error(`the engine does not pin ${pkg}`);
        return [pkg.slice("@pulumi/".length), v.replace(/^[~^]/, "")];
      },
    ),
  );
}

/**
 * Providers a program reaches by TYPE TOKEN, with no SDK dependency in the
 * engine (`providers/raw.ts`), and the runtimes' packages. They are initialised
 * only for a host whose spec asks for them, whatever the state's home: a host
 * that never names AWS must not start resolving AWS credentials because the
 * engine learned a new cloud.
 *
 * A function, not a constant: the engine's own programs are bundled into the
 * binary's config and import this module for the package names, and a pin read
 * from the engine's `package.json` at load time reads the wrong file there.
 */
export function optionalProviderPins(): Readonly<Record<string, string>> {
  return {
    [AWS_PROVIDER_KEY]: AWS_PROVIDER_VERSION,
    ...importedProviderPins(),
  };
}

/**
 * The packages the engine's programs import whatever a spec says: the runtimes' modules are part of every host
 * program, and an import that does not resolve stops the program before it runs. They are installed for every
 * program and initialised only for a stage that asks for them (`optionalProviderPins`).
 */
export function importedProviderPins(): Readonly<Record<string, string>> {
  return runtimeProviderPins();
}

function engineDependencyVersions(): Record<string, string> {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8"),
  ) as { dependencies: Record<string, string> };
  return pkg.dependencies;
}

export interface EntryOptions {
  /** The app name the state is kept under (`<home>/app/<name>/<stage>`). */
  app: string;
  home: StateHome;
  /** Absolute path of the module `run()` imports. */
  module: string;
  /** The named export of that module: `(input, secrets, ctx) => outputs`. */
  exportName: string;
  /** Absolute path of the non-secret JSON input. */
  inputFile: string;
  /** "remove": a resource dropped from the program is deleted (unless it is protected). */
  removal: "remove" | "retain" | "retain-all";
  /** What the entry initialises (the binary's `providers`). */
  providers: Record<string, string>;
  /** What the install twin installs when it is wider than `providers` (every package a program may import must resolve, but only the ones it uses are initialised). */
  installProviders?: Record<string, string>;
}

/** The file the providers are installed with: same app(), a run() that imports nothing. */
export const INSTALL_CONFIG = "sst.install.config.ts";

/**
 * Installing providers evaluates the whole config, and the bundle hoists the
 * program's provider imports to its top — which cannot resolve until the
 * providers are installed. So the install runs a twin of the entry whose
 * `run()` imports nothing; both sit in one folder and share its state.
 */
export function renderInstallEntry(
  o: Pick<
    EntryOptions,
    "app" | "home" | "removal" | "providers" | "installProviders"
  >,
): string {
  return `/// <reference path="./.sst/platform/config.d.ts" />
// Rendered by the replicator engine; installs the pinned providers only.
export default $config({
  app() {
    return {
      name: ${JSON.stringify(o.app)},
      home: ${JSON.stringify(o.home)},
      removal: ${JSON.stringify(o.removal)},
      providers: ${JSON.stringify(o.installProviders ?? o.providers)},
    };
  },
  async run() {
    return {};
  },
});
`;
}

/** The entry file. Deterministic, so a golden test pins it. */
export function renderEntry(o: EntryOptions): string {
  const lit = (v: unknown) => JSON.stringify(v);
  return `/// <reference path="./.sst/platform/config.d.ts" />
// Rendered by the replicator engine for app ${o.app}; never edited, never committed.
export default $config({
  app() {
    return {
      name: ${lit(o.app)},
      home: ${lit(o.home)},
      removal: ${lit(o.removal)},
      providers: ${JSON.stringify(o.providers)},
    };
  },
  async run() {
    const fs = await import("node:fs");
    const input = JSON.parse(fs.readFileSync(${lit(o.inputFile)}, "utf8"));
    const secrets = JSON.parse(process.env.ORCHESTRATOR_PROGRAM_SECRETS ?? "{}");
    const mod = await import(${lit(o.module)});
    return await mod[${lit(o.exportName)}](input, secrets, { app: $app.name, stage: $app.stage });
  },
});
`;
}

/**
 * The base a run with no `ORCHESTRATOR_WORKDIR` and no `RUNNER_TEMP` works under:
 * ONE fresh `mkdtemp` folder (mode 0700) per process, removed when the process
 * ends. Never a path another local user could have made first.
 */
let processBase: string | undefined;
function privateBase(): string {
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

/**
 * One level of the work folder: created 0700 when it is not there, and
 * REFUSED when it is there and is not exactly what this process would have
 * made — a symbolic link, a file, a folder another user owns, or one anyone
 * else can write to. The binary executes the entry it finds in these folders,
 * so a folder somebody else prepared is code execution as the caller.
 */
function privateLevel(dir: string, create: boolean): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    // The last level is the caller's to make (a folder home never makes the
    // program's): it sits inside a 0700 parent, so nobody else can reach it.
    if (!create) return;
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      return;
    } catch (m) {
      if ((m as NodeJS.ErrnoException).code !== "EEXIST") throw m;
      // Someone made it between the look and the make: judge what is there.
      st = fs.lstatSync(dir);
    }
  }
  if (st.isSymbolicLink())
    throw new Error(
      `${dir} is a symbolic link: the work folder must be a real folder this user made (remove it, or set ORCHESTRATOR_WORKDIR)`,
    );
  if (!st.isDirectory())
    throw new Error(`${dir} is not a folder (set ORCHESTRATOR_WORKDIR)`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid())
    throw new Error(
      `${dir} is owned by another user: the work folder must be this user's own (set ORCHESTRATOR_WORKDIR)`,
    );
  if ((st.mode & 0o022) !== 0)
    throw new Error(
      `${dir} is writable by others (mode ${(st.mode & 0o777).toString(8)}): make it 0700 (set ORCHESTRATOR_WORKDIR)`,
    );
}

/**
 * The folder for one app + stage: `$ORCHESTRATOR_WORKDIR` (or the runner's temp,
 * or a fresh private folder) / orchestrator / <app> / <stage>. Every level above
 * the stage is made 0700 here, and every level that exists is checked, or
 * refused (`privateLevel`); the base is the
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
    privateLevel(dir, i < levels.length - 1);
  }
  return dir;
}

/**
 * Write the entry and the input; returns the folder. The input must carry no
 * secret. `inert` writes the import-free entry in place of the program's, for a
 * folder that only runs secret and state verbs: nothing of the program is
 * bundled, so no provider has to be installed or initialised.
 */
export function prepareWorkdir(
  dir: string,
  entry: Omit<EntryOptions, "inputFile">,
  input: unknown,
  o: { inert?: boolean } = {},
): string {
  fs.mkdirSync(dir, { recursive: true });
  const inputFile = path.join(dir, "clanker-input.json");
  fs.writeFileSync(inputFile, JSON.stringify(input, null, 2));
  fs.writeFileSync(
    path.join(dir, "sst.config.ts"),
    o.inert ? renderInstallEntry(entry) : renderEntry({ ...entry, inputFile }),
  );
  fs.writeFileSync(path.join(dir, INSTALL_CONFIG), renderInstallEntry(entry));
  // A package.json keeps the folder's module resolution its own.
  const pkg = path.join(dir, "package.json");
  if (!fs.existsSync(pkg))
    fs.writeFileSync(
      pkg,
      JSON.stringify(
        { name: "clanker-workdir", private: true, type: "module" },
        null,
        2,
      ),
    );
  return dir;
}

/** Absolute path of one of this package's own modules, for an entry's `module`. */
export function engineModule(relative: string): string {
  return path.resolve(__dirname, relative);
}
