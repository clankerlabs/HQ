// Which HQ folders the installed `hq` may hand over to (see the head of hq.mjs).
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
// Plain JavaScript with no dependency, like the rest of the package.
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** The user's id where the platform has one (POSIX), else undefined: the ownership checks are skipped. */
const currentUid = () =>
  typeof process.getuid === "function" ? process.getuid() : undefined;

/** Whether a stat is of something this user owns. Everything is theirs where there is no uid (Windows; `null` says so). */
export function ownedBy(stat, uid = currentUid()) {
  return uid == null || stat.uid === uid;
}

/** The folder the board client keeps its settings in (the same rule as its sign-in file). */
function configDir(env = process.env) {
  return (
    env.GATEWAY_CONFIG_DIR ||
    path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "gateway")
  );
}
const trustFile = (env = process.env) =>
  path.join(configDir(env), "hq", "trusted.json");

/** Real path, or the path as written when it does not exist (a folder that was deleted). */
export function canonical(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * The HQ that `dir` is: it holds a real `.hq/` folder and its own `packages/hq/bin/hq.mjs`, and that
 * file is where it says it is: no link anywhere on the way leaves the folder (a `bin` that is a
 * link to another place is not an HQ's own hq). Returns {root, bin} as real paths, or null.
 */
export function hqAt(dir) {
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
export function findHq(from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const hq = hqAt(dir);
    if (hq) return hq;
    if (dir === path.dirname(dir)) return null;
  }
}

/** A store (folder or file) this user may rely on: not a link, theirs, not writable by others. */
function safe(p, stat, uid = currentUid()) {
  if (stat.isSymbolicLink()) return false;
  if (uid === undefined) return true;
  return stat.uid === uid && (stat.mode & 0o022) === 0;
}

/** The trusted folders (canonical paths). Empty when the store is missing, malformed or not safe to read. */
export function trusted(env = process.env) {
  const file = trustFile(env);
  try {
    if (!safe(file, lstatSync(file)) || !lstatSync(file).isFile()) return [];
    const dir = path.dirname(file);
    if (!safe(dir, lstatSync(dir))) return [];
    const list = JSON.parse(readFileSync(file, "utf8"))?.folders;
    return Array.isArray(list)
      ? list.filter((f) => typeof f === "string" && path.isAbsolute(f))
      : [];
  } catch {
    return [];
  }
}

/** Whether the folder (a root from hqAt) is on the list. */
export const isTrusted = (root, env = process.env) =>
  trusted(env).includes(canonical(root));

function save(folders, env) {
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
export function addTrusted(root, env = process.env) {
  const want = canonical(root);
  const list = trusted(env);
  if (!list.includes(want)) save([...list, want], env);
  return want;
}

/** Take a folder off the list; true when it was on it. */
export function removeTrusted(folder, env = process.env) {
  const want = canonical(folder);
  const list = trusted(env);
  if (!list.includes(want)) return false;
  save(
    list.filter((f) => f !== want),
    env,
  );
  return true;
}
