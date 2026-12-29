// The gateway's data, copied out and put back: `gateway-server inventory | backup | restore`.
//
// All of the gateway's state is one directory (`--data`, `/data` in its image): workerd keeps each
// Durable Object namespace's SQLite files under `objects/<uniqueKey>/` (STORAGE_KEYS in serve.mjs).
// The files are live databases, so these commands are for a STOPPED gateway: the engine's
// `hq gateway backup|restore` stops the container, runs them in the gateway's own image against
// the same volume, and starts it again.
//
//   inventory  what the directory holds, as one line of JSON: the workspaces, the boards, the
//              people who signed in, their connected services, the incoming hooks, and its
//              size. A gateway that only started holds none of them (the list of boards is
//              made at every start and is not counted).
//   backup     a gzip tar of the whole directory on standard output.
//   restore    a gzip tar from standard input in place of the directory's contents. Refused when
//              the directory holds data, unless `replace` is set. The archive is unpacked and
//              checked beside the data first (only plain files and folders, an `objects` folder),
//              so a broken archive leaves the data as it was.
//
// With `--tools DIR`, the data of the tools server beside the gateway goes with it, in the same archive: the
// accounts people connected, the connectors and the automations. It is the folder `tools/` there, and
// `tools.json` says which gateway it belongs to: the server opens its data only with the secret it shares with
// that gateway, for people that gateway signs in under its own name. A restore puts it back only on such a
// gateway, and says so when it did not (ToolsOutcome).
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { chownSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { STORAGE_KEYS } from "./serve.mjs";

/** The folders a restore unpacks into, inside the data directory; never part of a backup. */
const STAGING_PREFIX = ".restore-";

/** The tools server's folder in an archive, and the file that says which gateway it belongs to. */
const TOOLS_FOLDER = "tools";
const TOOLS_FILE = "tools.json";

/**
 * @typedef {"restored" | "none" | "no-server" | "other-key" | "other-name"} ToolsOutcome
 * What a restore did with the tools server's data: `restored`; `none`, the archive holds none; and three it left
 * out, with the host's own as it was: `no-server` here, `other-key` or `other-name` than the gateway it belongs to.
 */

/** What says that two gateways share the secret of a tools server, without saying the secret. */
const toolsKey = (secret) => createHmac("sha256", secret).update("tools-backup").digest("hex");

/** How many connectors and automations have run in the tools server's data: none on one that was only set up. */
function toolsApps(dir) {
  const apps = path.join(dir, "workerd", "executor-app-data");
  return existsSync(apps) ? readdirSync(apps).filter((f) => /^[0-9a-f]{64}\.sqlite$/.test(f)).length : 0;
}

/** The object databases in one namespace: `<64 hex>.sqlite`; workerd's own index (`metadata.sqlite`) is not one. */
function objectCount(dataDir, key) {
  const dir = path.join(dataDir, "objects", key);
  if (!existsSync(dir)) return 0;
  return readdirSync(dir).filter((f) => /^[0-9a-f]{64}\.sqlite$/.test(f)).length;
}

/** The size of every plain file under `dir`, in bytes (a restore's staging folder is not counted). */
function sizeOf(dir) {
  let bytes = 0;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(STAGING_PREFIX)) continue;
    const st = lstatSync(path.join(dir, name));
    if (st.isDirectory()) bytes += sizeOf(path.join(dir, name));
    else if (st.isFile()) bytes += st.size;
  }
  return bytes;
}

/**
 * `read`, as the owner of `dir` when this is root (a copy with the tools server's data is, for the two servers'
 * files are two users'): a database that is opened gets files beside it, and its own server must open them again.
 */
function asOwner(dir, read) {
  const { uid } = statSync(dir);
  if (process.getuid() !== 0 || uid === 0) return read();
  process.seteuid(uid);
  try {
    return read();
  } finally {
    process.seteuid(0);
  }
}

/**
 * The rows of `table` in every object database of one namespace, 0 where the table is not made yet.
 * Read with the server stopped: a running server keeps the newest rows in a write-ahead file beside it.
 */
async function rowCount(dataDir, key, table) {
  const dir = path.join(dataDir, "objects", key);
  if (!existsSync(dir)) return 0;
  const files = readdirSync(dir).filter((f) => /^[0-9a-f]{64}\.sqlite$/.test(f));
  if (!files.length) return 0;
  const { DatabaseSync } = await import("node:sqlite");
  return asOwner(dir, () => {
    let rows = 0;
    for (const f of files) {
      const db = new DatabaseSync(path.join(dir, f), { readOnly: true });
      try {
        const made = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (made) rows += Number(db.prepare(`SELECT count(*) AS n FROM "${table}"`).get().n);
      } finally {
        db.close();
      }
    }
    return rows;
  });
}

/**
 * What `dataDir` holds: `{ workspaces, boards, signIns, connections, hooks, apps, holdsData, bytes }`.
 *
 * - `signIns`: the rows of `people` in the sign-in store, the one object that holds every sign-in
 *   (src/auth.js: `idFromName("auth")`). The object is made by the first request that carries a
 *   token, a refused one too, so its file alone says nothing.
 * - `connections`: the people's connected services (src/connect.js), each sealed under the
 *   gateway's GATEWAY_CONNECT_KEY, and `hooks`: the workspaces' incoming hooks (src/hooks.js),
 *   whose URLs are signed under its GATEWAY_BROKER_SECRET. Both work only on a gateway that holds
 *   the same keys as the one that made them.
 * - `apps`: with `tools`, the connectors and automations that ran in the tools server beside it.
 * - `bytes`: its size before compression, the tools server's included.
 */
export async function inventory(dataDir, tools) {
  const workspaces = objectCount(dataDir, STORAGE_KEYS.workspace);
  const boards = objectCount(dataDir, STORAGE_KEYS.board);
  const signIns = await rowCount(dataDir, STORAGE_KEYS.auth, "people");
  const connections = await rowCount(dataDir, STORAGE_KEYS.auth, "connections");
  const hooks = await rowCount(dataDir, STORAGE_KEYS.workspace, "hooks");
  const apps = tools ? toolsApps(tools.dir) : 0;
  const bytes = (existsSync(dataDir) ? sizeOf(dataDir) : 0) + (tools ? sizeOf(tools.dir) : 0);
  return { workspaces, boards, signIns, connections, hooks, apps, holdsData: workspaces > 0 || boards > 0 || signIns > 0 || apps > 0, bytes };
}

/** Runs `tar` with `args`; `stdin`/`stdout` are streams or "ignore". Rejects with tar's own message on a non-zero exit. */
function tar(args, { stdin, stdout } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: [stdin ? "pipe" : "ignore", stdout ? "pipe" : "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    const piped = [];
    if (stdin) piped.push(pipeline(stdin, child.stdin));
    if (stdout) piped.push(pipeline(child.stdout, stdout, { end: stdout !== process.stdout }));
    child.on("close", async (code) => {
      try {
        await Promise.all(piped);
      } catch (e) {
        return reject(e);
      }
      if (code === 0) resolve();
      else reject(new Error(`tar ${args[0]} exited ${code}: ${err.trim()}`));
    });
  });
}

function assertGatewayData(dataDir) {
  if (!existsSync(path.join(dataDir, "objects")))
    throw new Error(`${dataDir} is not a gateway's data: it has no objects folder (a gateway writes one the first time it starts)`);
}

/** A gzip tar of `dataDir` written to `out`; with `tools` (`{ dir, secret, gateway }`), of the tools server's data too. */
export async function backup(dataDir, out, tools) {
  assertGatewayData(dataDir);
  const own = ["-C", dataDir, `--exclude=./${STAGING_PREFIX}*`, "."];
  if (!tools) return await tar(["-czf", "-", ...own], { stdout: out });
  const odd = oddEntries(tools.dir);
  if (odd.length) throw new Error(`the tools server's data holds entries that are not plain files or folders: ${odd.slice(0, 3).join(", ")}`);
  const work = mkdtempSync(path.join(tmpdir(), "tools-of-"));
  try {
    writeFileSync(path.join(work, TOOLS_FILE), JSON.stringify({ gateway: tools.gateway, key: toolsKey(tools.secret) }));
    // Its own files are named `./...`, so the rename touches the tools server's folder alone.
    const folder = path.basename(tools.dir);
    const renamed = `--transform=s,^${folder.replace(/[^\w-]/g, "\\$&")}\\(/\\|$\\),${TOOLS_FOLDER}\\1,`;
    await tar(["-czf", "-", renamed, ...own, "-C", work, TOOLS_FILE, "-C", path.dirname(tools.dir), folder], { stdout: out });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every path under `dir` that is neither a plain file nor a folder (a link, a device, a socket). */
function oddEntries(dir, rel = "") {
  const odd = [];
  for (const name of readdirSync(dir)) {
    const st = lstatSync(path.join(dir, name));
    if (st.isDirectory()) odd.push(...oddEntries(path.join(dir, name), path.join(rel, name)));
    else if (!st.isFile()) odd.push(path.join(rel, name));
  }
  return odd;
}

/** Which ToolsOutcome the tools server's data of an unpacked archive has on the host of `tools`. */
function toolsOutcome(unpacked, tools) {
  if (!existsSync(path.join(unpacked, TOOLS_FILE))) return "none";
  if (!tools) return "no-server";
  const of = JSON.parse(readFileSync(path.join(unpacked, TOOLS_FILE), "utf8"));
  if (of.key !== toolsKey(tools.secret)) return "other-key";
  return of.gateway === tools.gateway ? "restored" : "other-name";
}

/** `dir`'s contents become those of `from`, a folder on the same volume, and belong to whoever `dir` belongs to. */
function replaceContents(dir, from, staging) {
  const { uid, gid } = statSync(dir);
  const give = (p) => {
    chownSync(p, uid, gid);
    if (lstatSync(p).isDirectory()) for (const name of readdirSync(p)) give(path.join(p, name));
  };
  for (const name of readdirSync(from)) give(path.join(from, name));
  for (const name of readdirSync(dir)) if (path.join(dir, name) !== staging) rmSync(path.join(dir, name), { recursive: true, force: true });
  for (const name of readdirSync(from)) renameSync(path.join(from, name), path.join(dir, name));
}

/**
 * Puts the archive read from `input` in place of `dataDir`'s contents and returns the inventory of
 * the result, with `tools`: what became of the tools server's data in it. Refused, with nothing changed,
 * when `dataDir` holds data and `replace` is not set, or when the archive is not a gateway's data.
 */
export async function restore(dataDir, input, { replace = false, tools } = {}) {
  if (!existsSync(dataDir)) throw new Error(`${dataDir} does not exist`);
  const before = await inventory(dataDir, tools);
  if (before.holdsData && !replace)
    throw new RestoreRefused(
      `${dataDir} already holds a gateway's data (${describe(before)}): a restore replaces all of it, so it needs --replace`,
    );
  const staging = mkdtempSync(path.join(dataDir, STAGING_PREFIX));
  // Beside the data it replaces: a folder is moved into place only within one volume.
  const toolsStaging = tools && mkdtempSync(path.join(tools.dir, STAGING_PREFIX));
  let outcome;
  try {
    const archive = path.join(staging, "archive.tar.gz");
    await pipeline(input, createWriteStream(archive, { mode: 0o600 }));
    // Every name is relative and stays inside: no `/` at the start and no `..` part.
    const listed = [];
    await tar(["-tzf", archive], { stdout: collect(listed) });
    const names = listed.join("").split("\n").filter(Boolean);
    const outside = names.filter((n) => n.startsWith("/") || n.split("/").includes(".."));
    if (outside.length) throw new Error(`the archive names paths outside the data directory: ${outside.slice(0, 3).join(", ")}`);
    // What each entry IS, read from the listing before anything is unpacked: only plain files and
    // folders. A tar that unpacks a link as a plain file (a sandbox's wrapped tar does) would otherwise
    // let such an archive through; the walk of the unpacked tree below is the second look.
    const typed = [];
    await tar(["-tvzf", archive], { stdout: collect(typed) });
    const kinds = typed.join("").split("\n").filter(Boolean).map((l) => l[0]);
    const oddListed = names.filter((_, i) => kinds[i] !== "-" && kinds[i] !== "d").map((n) => path.normalize(n));
    if (oddListed.length) throw new Error(`the archive holds entries that are not plain files or folders: ${oddListed.slice(0, 3).join(", ")}`);
    const unpacked = path.join(staging, "data");
    mkdirSync(unpacked);
    const unpack = (to, ...rest) => tar(["-xzf", archive, "-C", to, "--no-same-owner", "--no-same-permissions", ...rest]);
    await unpack(unpacked, "--anchored", `--exclude=${TOOLS_FOLDER}`);
    outcome = toolsOutcome(unpacked, tools);
    if (outcome === "restored") await unpack(toolsStaging, "--strip-components=1", TOOLS_FOLDER);
    rmSync(path.join(unpacked, TOOLS_FILE), { force: true });
    const odd = [...oddEntries(unpacked), ...(outcome === "restored" ? oddEntries(toolsStaging) : [])];
    if (odd.length) throw new Error(`the archive holds entries that are not plain files or folders: ${odd.slice(0, 3).join(", ")}`);
    assertGatewayData(unpacked);
    // The data as it was goes, the archive's comes in; the staging folder is removed last.
    replaceContents(dataDir, unpacked, staging);
    if (outcome === "restored") replaceContents(tools.dir, toolsStaging, toolsStaging);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (toolsStaging) rmSync(toolsStaging, { recursive: true, force: true });
  }
  return { ...(await inventory(dataDir, tools)), tools: outcome };
}

/** A refusal that changed nothing (the caller exits 3 on it, apart from a failure). */
export class RestoreRefused extends Error {}

/** `3 workspaces, 1 board, 2 people signed in` */
export function describe(inv) {
  const n = (k, one) => `${inv[k]} ${one}${inv[k] === 1 ? "" : "s"}`;
  return [n("workspaces", "workspace"), n("boards", "board"), `${inv.signIns} ${inv.signIns === 1 ? "person" : "people"} signed in`].join(", ");
}

/** A stream that keeps what it is given as text, for `tar -t`'s listing. */
function collect(into) {
  return new Writable({
    write(chunk, _enc, cb) {
      into.push(chunk.toString("utf8"));
      cb();
    },
  });
}
