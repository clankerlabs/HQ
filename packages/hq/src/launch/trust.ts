// Which HQ folders the installed `hq` may hand over to (src/launch/launcher.ts).
//
// Handing over runs the folder's own `packages/hq/bin/hq.mjs` with this person's environment, so the
// folder is code the person chose to run. Being the owner of a folder does not say that (a repository
// someone else wrote is owned by whoever cloned it), so the person says it once, per folder, with
// `hq trust`; the folders are listed in one file of their own:
//
//   <gateway config dir>/hq/trusted.json    (the board client's folder: GATEWAY_CONFIG_DIR, else
//                                            $XDG_CONFIG_HOME/gateway, else ~/.config/gateway)
//
// The folder is 0700 and the file 0600; every entry is a canonical (real) path. A store that is a
// link, belongs to someone else or can be written by others is not read at all: an empty list.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { isObject } from "../../../coordinator/src/client/wire.ts";
import { upwards } from "./locate.ts";
import type { Env } from "./programs.ts";
import { parseJson } from "../shared/text.ts";

/** The user's id where the platform has one (POSIX), else undefined: the ownership checks are skipped. */
const currentUid = () => process.getuid?.();

/** Whether a stat is of something this user owns. Everything is theirs where there is no uid (Windows). */
export const ownedBy = (
  stat: Pick<Stats, "uid">,
  uid: number | null | undefined = currentUid(),
) => uid == null || stat.uid === uid;

/** Whether this user owns the folder. */
export function isOwned(folder: string): boolean {
  try {
    return ownedBy(statSync(folder));
  } catch {
    return false;
  }
}

/** The folder the board client keeps its settings in (the same rule as its sign-in file). */
function configDir(env: Env) {
  return (
    env.GATEWAY_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "gateway")
  );
}
const trustFile = (env: Env) => path.join(configDir(env), "hq", "trusted.json");

/** Real path, or the path as written when it does not exist (a folder that was deleted). */
export function canonical(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** An HQ's folder and its own hq, as real paths. */
export interface Hq {
  root: string;
  bin: string;
}

/**
 * The HQ that `dir` is: it holds a real `.hq/` folder and its own `packages/hq/bin/hq.mjs`, and that
 * file is where it says it is: no link anywhere on the way leaves the folder (a `bin` that is a
 * link to another place is not an HQ's own hq). Else null.
 */
export function hqAt(dir: string): Hq | null {
  try {
    const top = realpathSync.native(dir);
    if (!lstatSync(path.join(top, ".hq")).isDirectory()) return null;
    const bin = path.join(top, "packages", "hq", "bin", "hq.mjs");
    if (realpathSync.native(bin) !== bin || !lstatSync(bin).isFile())
      return null;
    return { root: top, bin };
  } catch {
    return null;
  }
}

/** The nearest HQ from `from` upwards, or null. */
export function findHq(from: string): Hq | null {
  for (const dir of upwards(from)) {
    const hq = hqAt(dir);
    if (hq) return hq;
  }
  return null;
}

/** A store (folder or file) this user may rely on: not a link, theirs, not writable by others. */
function isSafe(stat: Stats): boolean {
  if (stat.isSymbolicLink()) return false;
  if (currentUid() === undefined) return true;
  return ownedBy(stat) && (stat.mode & 0o022) === 0;
}

/** The trusted folders (canonical paths). Empty when the store is missing, malformed or not safe to read. */
export function trustedFolders(env: Env): string[] {
  const file = trustFile(env);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || !isSafe(stat)) return [];
    if (!isSafe(lstatSync(path.dirname(file)))) return [];
    const store = parseJson(readFileSync(file, "utf8"));
    return isObject(store) && Array.isArray(store.folders)
      ? store.folders.filter(
          (f): f is string => typeof f === "string" && path.isAbsolute(f),
        )
      : [];
  } catch {
    return [];
  }
}

/** Whether the folder (a root from hqAt) is on the list. */
export const isTrusted = (root: string, env: Env) =>
  trustedFolders(env).includes(canonical(root));

function save(folders: readonly string[], env: Env) {
  const file = trustFile(env);
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(
      tmp,
      `${JSON.stringify({ version: 1, folders }, null, 2)}\n`,
      { mode: 0o600, flag: "wx" },
    );
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Put a folder on the list (idempotent). Throws when the store cannot be written. */
export function trustFolder(root: string, env: Env): void {
  const want = canonical(root);
  const list = trustedFolders(env);
  if (!list.includes(want)) save([...list, want], env);
}

/** Take a folder off the list; true when it was on it. */
export function untrustFolder(folder: string, env: Env): boolean {
  const want = canonical(folder);
  const list = trustedFolders(env);
  if (!list.includes(want)) return false;
  save(
    list.filter((f) => f !== want),
    env,
  );
  return true;
}
