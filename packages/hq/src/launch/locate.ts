// Where the HQ is, read from the disk alone: it needs no engine and nothing installed, so it can tell
// "there is no HQ here" from "there is one, and its engine does not run yet". An agent platform starts a
// session in different folders of the same layout, and each has to lead to the same HQ:
//
//   in the HQ, or in a folder of it          the nearest folder upwards that holds the fleet file
//   above it (several repositories cloned
//   side by side, the session above them)    one level below the folder the session started in
//   in a repository next to it               one level below the folder that repository is in
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

/** The fleet file, from the HQ's folder (the engine's `FLEET_DIR` and `FLEET_FILE`). */
const FLEET_PATH = path.join(".hq", "factory.yml");
const holdsFleet = (dir: string) => existsSync(path.join(dir, FLEET_PATH));

/** `from` and every folder above it. */
export function* upwards(from: string): Generator<string> {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    yield dir;
    if (dir === path.dirname(dir)) return;
  }
}

const isCheckout = (dir: string) => existsSync(path.join(dir, ".git"));

/** The checkouts one level below `dir` that hold a fleet file, in the order of their names (a folder of a
 * repository that holds one, such as an example, is not an HQ of anybody's). */
function below(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .sort()
    .map((n) => path.join(dir, n))
    .filter((d) => holdsFleet(d) && isCheckout(d));
}

export interface Located {
  /** The HQ's folder, or null when there is none, or several: nobody's HQ is picked for them. */
  root: string | null;
  /** At or above the folder asked from, or where it was looked for after that. */
  where: "here" | "below" | "beside";
  /** The folders, when more than one could be meant. */
  several: readonly string[];
}

export function locateHq(from = process.cwd()): Located {
  for (const dir of upwards(from))
    if (holdsFleet(dir)) return { root: dir, where: "here", several: [] };
  const one = (found: string[], where: "below" | "beside"): Located => ({
    root: found.length === 1 ? (found[0] ?? null) : null,
    where,
    several: found.length > 1 ? found : [],
  });
  for (const dir of upwards(from))
    if (isCheckout(dir)) return one(below(path.dirname(dir)), "beside");
  return one(below(from), "below");
}
