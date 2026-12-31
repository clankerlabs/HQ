import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_DEVCONTAINER_PATH } from "../schema/fleet.ts";

/**
 * Where a repository's dev-container file is, by the Dev Containers specification's own three places:
 * `.devcontainer/devcontainer.json`, `.devcontainer.json`, and `.devcontainer/<name>/devcontainer.json` for a
 * repository with several. Paths are relative to the repository, with `/`.
 */

const LOOSE = ".devcontainer.json";
const FOLDER = path.posix.dirname(DEFAULT_DEVCONTAINER_PATH);
const FILE = path.posix.basename(DEFAULT_DEVCONTAINER_PATH);

/** Every dev-container file of a checkout, in the specification's order. */
export function devcontainersIn(dir: string): string[] {
  const folder = path.join(dir, FOLDER);
  const named = fs.existsSync(folder)
    ? fs
        .readdirSync(folder, { withFileTypes: true })
        // The path is written into scripts and into the fleet file, so only a plain name is taken.
        .filter((e) => e.isDirectory() && /^[\w.-]+$/.test(e.name))
        .map((e) => `${FOLDER}/${e.name}/${FILE}`)
        .sort()
    : [];
  return [DEFAULT_DEVCONTAINER_PATH, LOOSE, ...named].filter((f) =>
    fs.existsSync(path.join(dir, f)),
  );
}

/**
 * The one file a checkout's container is made from: the one in the first two places, else the only named one.
 * `undefined` when there is none; with several named ones it is a person's choice, so that throws.
 */
export function devcontainerIn(dir: string): string | undefined {
  const all = devcontainersIn(dir);
  if (all.length > 1 && all[0]!.split("/").length === 3)
    throw new Error(
      `${dir} has several dev-container files: ${all.join(", ")}`,
    );
  return all[0];
}
