import * as path from "node:path";
import { hqRelative, hqRepoDir } from "./hq.js";
import type { HqFleet } from "./list.js";

/**
 * A multi-root editor workspace file (`<name>.code-workspace`) for the fleet: the HQ and every
 * checked-out repository, each a folder, with paths relative to the file. It is an open
 * format several editors and agent environments import. It is written only when asked
 * (`fleet workspace --write <file>`), never by `sync`, and the file is the person's after that.
 */
export function workspaceFileText(loaded: HqFleet, file: string): string {
  const from = path.dirname(path.resolve(file));
  const rel = (dir: string) => hqRelative(from, dir);
  const folders: { name: string; path: string }[] = [
    { name: "hq", path: rel(hqRepoDir(loaded.hq.root)) },
  ];
  const seen = new Set<string>([path.resolve(hqRepoDir(loaded.hq.root))]);
  for (const r of loaded.rows) {
    if (r.kind === "disabled" || !r.present || seen.has(path.resolve(r.dir)))
      continue;
    seen.add(path.resolve(r.dir));
    folders.push({ name: r.name, path: rel(r.dir) });
  }
  return `${JSON.stringify({ folders }, null, 2)}\n`;
}
