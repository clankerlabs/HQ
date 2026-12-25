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
const holdsFleet = (dir) => existsSync(path.join(dir, FLEET_PATH));

/** `from` and every folder above it. */
function* upwards(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    yield dir;
    if (dir === path.dirname(dir)) return;
  }
}

const isCheckout = (dir) => existsSync(path.join(dir, ".git"));

/** The checkouts one level below `dir` that hold a fleet file, in the order of their names (a folder of a
 * repository that holds one, such as an example, is not an HQ of anybody's). */
function below(dir) {
  let names;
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

/**
 * `{ root, where, several }`. `root` is the HQ's folder or null; `where` is "here" (at or above `from`),
 * "below" or "beside"; `several` lists the folders when more than one could be meant, and then `root` is
 * null: nobody's HQ is picked for them.
 */
export function locateHq(from = process.cwd()) {
  for (const dir of upwards(from))
    if (holdsFleet(dir)) return { root: dir, where: "here", several: [] };
  const one = (found, where) => ({
    root: found.length === 1 ? found[0] : null,
    where,
    several: found.length > 1 ? found : [],
  });
  for (const dir of upwards(from))
    if (isCheckout(dir)) return one(below(path.dirname(dir)), "beside");
  const under = below(from);
  if (under.length) return one(under, "below");
  return { root: null, where: null, several: [] };
}

/** Whether the engine died because a package it needs is not installed (Node's own words for it). */
export const missesDependencies = (text) =>
  /MODULE_NOT_FOUND|Cannot find (?:module|package) /.test(text);
