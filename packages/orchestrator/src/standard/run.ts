import * as fs from "node:fs";
import * as path from "node:path";
import type { AppDefinition, StandardDeclaration } from "../index.ts";
import type { ReplicaDeclaration } from "../replicator/targets.ts";
import { loadDefinition as bundleDefinition } from "../infra/repo.ts";
import { configPath } from "../fleet/repo-files.ts";
import { checkStandard, type StandardReport } from "./check.ts";
import { hqOnlyStandard, isHq } from "./hq.ts";
import {
  loadStandard,
  standardSearchDirs,
  type LoadedStandard,
} from "./load.ts";

export interface StandardRunOptions {
  dir: string;
  /** Overrides the config's `standard.profile` (and is needed when the config declares none). */
  profile?: string | undefined;
  /** A folder of standards looked in first (`--standards`, `ORCHESTRATOR_STANDARDS_DIR`), before the config's `standard.source` and the engine's own. */
  standards?: string | undefined;
  /** Read the config's definition (default: bundle and import it, the same read `orchestrator infra` makes). */
  loadDefinition?: (file: string) => Promise<AppDefinition>;
}

/** What the repository declares (its standard and its replicas), or nothing when it has no config or the config declares none. */
async function declared(opts: StandardRunOptions): Promise<{
  decl: StandardDeclaration | undefined;
  replicas: readonly ReplicaDeclaration[] | undefined;
}> {
  const file = configPath(opts.dir);
  if (!fs.existsSync(file)) return { decl: undefined, replicas: undefined };
  const def = await (opts.loadDefinition ?? bundleDefinition)(file);
  return { decl: def.standard, replicas: def.replicas };
}

export interface StandardContext {
  dir: string;
  standard: LoadedStandard;
  decl: StandardDeclaration | undefined;
  /** The config's `replicas`: they switch on the set's `replicas.yml`. */
  replicas: readonly ReplicaDeclaration[] | undefined;
}

/**
 * The folders a repository's standard is looked for in: the caller's flag, the declaration's
 * `source` (relative to the repository), then the replica's sets and the engine's own.
 */
export function searchDirsFor(
  dir: string,
  decl: Pick<StandardDeclaration, "source"> | undefined,
  standards?: string | undefined,
): string[] {
  const first: string[] = [];
  if (standards) first.push(path.resolve(standards));
  if (decl?.source) first.push(path.resolve(dir, decl.source));
  return standardSearchDirs(first);
}

/** The folder, the standard it follows (the flag, else the declaration) and the declaration itself. */
export async function standardContext(
  opts: StandardRunOptions,
): Promise<StandardContext> {
  if (!fs.existsSync(opts.dir) || !fs.statSync(opts.dir).isDirectory())
    throw new Error(`${opts.dir} is not a folder`);
  const dir = path.resolve(opts.dir);
  const { decl, replicas } = await declared({ ...opts, dir });
  const profile = opts.profile ?? decl?.profile;
  // An HQ that declares no layout profile is still an HQ: the HQ rule is its whole check.
  if (!profile && isHq(dir))
    return { dir, standard: hqOnlyStandard(), decl, replicas };
  if (!profile)
    throw new Error(
      "no standard to use: declare `standard: { profile }` in orchestrator.config.ts, or pass --profile <name>",
    );
  return {
    dir,
    standard: loadStandard(profile, searchDirsFor(dir, decl, opts.standards)),
    decl,
    replicas,
  };
}

export async function standardRun(
  opts: StandardRunOptions,
): Promise<StandardReport> {
  const { dir, standard, decl, replicas } = await standardContext(opts);
  const report = checkStandard({
    dir,
    standard,
    ...(replicas ? { replicas } : {}),
    ...(decl?.exempt ? { exempt: decl.exempt } : {}),
    ...(decl?.values ? { values: decl.values } : {}),
    ...(decl?.own ? { own: decl.own } : {}),
  });
  if (decl?.version !== undefined && decl.version !== standard.version) {
    const newer = decl.version > standard.version;
    report.findings.unshift({
      rule: "standard-version",
      severity: newer ? "error" : "warn",
      path: "orchestrator.config.ts",
      message: `the config declares standard version ${decl.version}; this engine ships ${standard.version}`,
      fix: newer
        ? "use an engine that ships that version"
        : `read what changed, then declare version ${standard.version}`,
    });
    report.ok = report.ok && !newer;
  }
  return report;
}
