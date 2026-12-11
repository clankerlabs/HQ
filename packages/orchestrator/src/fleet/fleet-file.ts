import * as fs from "node:fs";
import * as path from "node:path";

/**
 * THE fleet file: its name, its schema's name and where it is looked for.
 *
 * Nothing else in the engine spells the file's name or the folder it is in. Every default
 * (`--fleet`, a positional path, the folder an HQ is recognised by), every usage line and every
 * message takes them from here (`test/fleet-file.test.ts` fails on any other file that still
 * spells the name between quotes).
 *
 * An HQ is a repository of its own, and its `.hq/` folder holds the files: the fleet file is `.hq/factory.yml` and nowhere else,
 * and the host specs are `.hq/hosts/<id>.yml`.
 */

/** The fleet file's name. */
export const FLEET_FILE = "factory.yml";

/** The folder of a repository that is its HQ. */
export const FLEET_DIR = ".hq";

/** The published JSON Schema of the fleet file (`schema/<this>`); the version is the file's `version:`. */
export const FLEET_SCHEMA_FILE = "factory-fleet.v1.json";

/** The published JSON Schema of `fleet list --json` (`schema/<this>`). */
export const FLEET_LIST_SCHEMA_FILE = "factory-fleet-list.v1.json";

/** The template the init verbs write the file from (`templates/init/<this>`). */
export const FLEET_FILE_TEMPLATE = `${FLEET_FILE}.tpl`;

/** The fleet file inside an HQ folder (`.hq/`). */
export function fleetFileIn(hqDir: string): string {
  return path.join(hqDir, FLEET_FILE);
}

/** Does the HQ folder `hqDir` hold a fleet file? */
export function hasFleetFile(hqDir: string): boolean {
  return fs.existsSync(fleetFileIn(hqDir));
}

/**
 * The path a verb reads its fleet file from: `given` (a flag or a positional) as typed when
 * there is one, else the one found from the current folder.
 */
export function resolveFleetFile(given?: string | undefined): string {
  return given === undefined ? discoverFleetFile(".") : given;
}

/** Is `dir` a git checkout (a `.git` directory, or the file a worktree has)? */
export function isCheckout(dir: string): boolean {
  return fs.existsSync(path.join(dir, ".git"));
}

/**
 * The fleet file a verb finds when it is given none: `.hq/factory.yml` beside `from` (or `from` itself
 * when it is the `.hq/` folder), else the same in each folder up to the top of the git work tree
 * (a command run in a sub-folder or in a linked worktree finds it). It never looks above the top
 * of the work tree, and never looks up at all outside one. Found at `from`, the answer is a path
 * under `from` as given; found above it, the absolute path. Found nowhere, the path `from` would
 * hold it at, so the caller's own "no fleet file" answer reads right.
 */
export function discoverFleetFile(from: string): string {
  const start = path.resolve(from);
  // Outside a git work tree only `from` itself is looked at, never the folders above it.
  let inTree = false;
  for (let d = start; ; d = path.dirname(d)) {
    if (isCheckout(d)) inTree = true;
    if (path.dirname(d) === d) break;
  }
  for (let d = start; ; d = path.dirname(d)) {
    const hq = path.basename(d) === FLEET_DIR ? d : path.join(d, FLEET_DIR);
    if (hasFleetFile(hq))
      return d === start
        ? fleetFileIn(
            path.basename(d) === FLEET_DIR ? from : path.join(from, FLEET_DIR),
          )
        : fleetFileIn(hq);
    if (!inTree || isCheckout(d) || path.dirname(d) === d) break;
  }
  return fleetFileIn(path.join(from, FLEET_DIR));
}
