// The fleet file's name and place for the replicator scripts: plain Node, so they cannot import the engine's
// `packages/orchestrator/src/fleet/fleet-file.ts`; a guard test of the source fails when the two differ.
// A rename is the constants here, the constants there and the text sweep.
import path from "node:path";

/** The fleet file's name. */
export const FLEET_FILE = "factory.yml";

/** The folder of a repository that is its HQ. */
export const FLEET_DIR = ".hq";

/** The HQ folder of the repository at `root`. */
function hqDirIn(root: string): string {
  return path.join(root, FLEET_DIR);
}

/** The fleet file of the repository at `root`. */
export function fleetFileIn(root: string): string {
  return path.join(hqDirIn(root), FLEET_FILE);
}

/** The host specs of the repository at `root`. */
export function hostsDirIn(root: string): string {
  return path.join(hqDirIn(root), "hosts");
}
