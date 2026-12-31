// The gateway's data, copied out and put back: `gateway-server inventory | backup | restore`.
//
// All of the gateway's state is one directory (`--data`, `/data` in its image): workerd keeps each
// Durable Object namespace's SQLite files under `objects/<uniqueKey>/` (STORAGE_KEYS).
// The files are live databases, so these commands are for a STOPPED gateway: the engine's
// `hq gateway backup|restore` stops the container, runs them in the gateway's own image against
// the same volume, and starts it again.
//
//   inventory  what the directory holds, as one line of JSON: the workspaces, the boards, the
//              people who signed in, their connected services, the incoming hooks, and its
//              size. A gateway that only started holds none of them (the list of boards is
//              made at every start and is not counted).
//   backup     a gzip tar of the whole directory on standard output.
//   restore    a gzip tar from standard input in place of the directory's contents. The command refuses
//              a directory that holds data, unless `--replace` is given. The archive is unpacked and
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
import {
  chownSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { at, parseJson } from "../shared/json.ts";
import { STORAGE_KEYS } from "./workerd-config.ts";

/** The folders a restore unpacks into, inside the data directory; never part of a backup. */
const STAGING_PREFIX = ".restore-";

/** The tools server's folder in an archive, and the file that says which gateway it belongs to. */
const TOOLS_FOLDER = "tools";
const TOOLS_FILE = "tools.json";

/**
 * What a restore did with the tools server's data: `restored`; `none`, the archive holds none; and three it left
 * out, with the host's own as it was: `no-server` here, `other-key` or `other-name` than the gateway it belongs to.
 */
export type ToolsOutcome =
  | "restored"
  | "none"
  | "no-server"
  | "other-key"
  | "other-name";
/** The data of the tools server beside a gateway: its folder, the secret the two share, and the gateway's name. */
export interface ToolsData {
  readonly dir: string;
  readonly secret: string;
  readonly gateway: string;
}
/**
 * What a gateway's data directory holds.
 *
 * - `signIns`: the rows of `people` in the sign-in store, the one object that holds every sign-in. The object is
 *   made by the first request that carries a token, a refused one too, so its file alone says nothing.
 * - `connections`: the people's connected services, each sealed under the gateway's GATEWAY_CONNECT_KEY, and
 *   `hooks`: the workspaces' incoming hooks, whose URLs are signed under its GATEWAY_BROKER_SECRET. Both work
 *   only on a gateway that holds the same keys as the one that made them.
 * - `apps`: with `tools`, the connectors and automations that ran in the tools server beside it.
 * - `bytes`: its size before compression, the tools server's included.
 */
export interface Inventory {
  readonly workspaces: number;
  readonly boards: number;
  readonly signIns: number;
  readonly connections: number;
  readonly hooks: number;
  readonly apps: number;
  readonly holdsData: boolean;
  readonly bytes: number;
}

/** What says that two gateways share the secret of a tools server, without saying the secret. */
const toolsKey = (secret: string): string =>
  createHmac("sha256", secret).update("tools-backup").digest("hex");

/** The databases of a folder of Durable Objects: `<64 hex>.sqlite`; workerd's own index (`metadata.sqlite`) is not one. */
const databasesIn = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir).filter((file) => /^[0-9a-f]{64}\.sqlite$/.test(file))
    : [];
/** Where a namespace's databases are. */
const namespaceDir = (dataDir: string, key: string): string =>
  path.join(dataDir, "objects", key);
/** How many connectors and automations have run in the tools server's data: none on one that was only set up. */
const toolsApps = (dir: string): number =>
  databasesIn(path.join(dir, "workerd", "executor-app-data")).length;

/** The size of every plain file under `dir`, in bytes (a restore's staging folder is not counted). */
function sizeOf(dir: string): number {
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
function asOwner<T>(dir: string, read: () => T): T {
  const { uid } = statSync(dir);
  if (process.getuid?.() !== 0 || uid === 0) return read();
  process.seteuid?.(uid);
  try {
    return read();
  } finally {
    process.seteuid?.(0);
  }
}

/**
 * The rows of `table` in every object database of one namespace, 0 where the table is not made yet.
 * Read with the server stopped: a running server keeps the newest rows in a write-ahead file beside it.
 */
function rowCount(dataDir: string, key: string, table: string): number {
  const dir = namespaceDir(dataDir, key);
  const files = databasesIn(dir);
  if (files.length === 0) return 0;
  // Loaded here alone: importing it warns that it is experimental, on every command.
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const rowsIn = (file: string): number => {
    const database = new DatabaseSync(path.join(dir, file), { readOnly: true });
    try {
      const isMade = database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(table);
      return isMade
        ? Number(
            database.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n,
          )
        : 0;
    } finally {
      database.close();
    }
  };
  return asOwner(dir, () => files.reduce((sum, file) => sum + rowsIn(file), 0));
}

/** What `dataDir` holds, and with `tools` the tools server's data beside it. */
export function inventory(dataDir: string, tools?: ToolsData): Inventory {
  const workspaces = databasesIn(
    namespaceDir(dataDir, STORAGE_KEYS.workspace),
  ).length;
  const boards = databasesIn(namespaceDir(dataDir, STORAGE_KEYS.board)).length;
  const signIns = rowCount(dataDir, STORAGE_KEYS.auth, "people");
  const connections = rowCount(dataDir, STORAGE_KEYS.auth, "connections");
  const hooks = rowCount(dataDir, STORAGE_KEYS.workspace, "hooks");
  const apps = tools ? toolsApps(tools.dir) : 0;
  const bytes =
    (existsSync(dataDir) ? sizeOf(dataDir) : 0) +
    (tools ? sizeOf(tools.dir) : 0);
  return {
    workspaces,
    boards,
    signIns,
    connections,
    hooks,
    apps,
    holdsData: workspaces > 0 || boards > 0 || signIns > 0 || apps > 0,
    bytes,
  };
}

/** Runs `tar` with `args`, from `input` and to `output` where they are given. Rejects with tar's own message when it fails. */
async function tar(
  args: readonly string[],
  {
    input,
    output,
  }: { readonly input?: Readable; readonly output?: Writable } = {},
): Promise<void> {
  const child = spawn("tar", args, {
    stdio: [input ? "pipe" : "ignore", output ? "pipe" : "ignore", "pipe"],
  });
  const ended = new Promise<number | null>((resolve, reject) =>
    child.once("error", reject).once("close", resolve),
  );
  const [code, complaint] = await Promise.all([
    ended,
    child.stderr ? text(child.stderr) : "",
    input && child.stdin && pipeline(input, child.stdin),
    output &&
      child.stdout &&
      pipeline(child.stdout, output, { end: output !== process.stdout }),
  ]);
  if (code !== 0)
    throw new Error(`tar ${args[0]} exited ${code}: ${complaint.trim()}`);
}
/** What `tar` lists of an archive, a line for each entry. */
async function listing(args: readonly string[]): Promise<string[]> {
  const output = new PassThrough();
  const [said] = await Promise.all([text(output), tar(args, { output })]);
  return said.split("\n").filter(Boolean);
}

function assertGatewayData(dataDir: string): void {
  if (!existsSync(path.join(dataDir, "objects")))
    throw new Error(
      `${dataDir} is not a gateway's data: it has no objects folder (a gateway writes one the first time it starts)`,
    );
}
/** Refuses what is neither a plain file nor a folder (a link, a device, a socket): `where` names what holds it. */
function assertPlain(where: string, odd: readonly string[]): void {
  if (odd.length)
    throw new Error(
      `${where} holds entries that are not plain files or folders: ${odd.slice(0, 3).join(", ")}`,
    );
}

/** A gzip tar of `dataDir` written to `out`; with `tools` (`{ dir, secret, gateway }`), of the tools server's data too. */
export async function backup(
  dataDir: string,
  output: Writable,
  tools?: ToolsData,
): Promise<void> {
  assertGatewayData(dataDir);
  const own = ["-C", dataDir, `--exclude=./${STAGING_PREFIX}*`, "."];
  if (!tools) return tar(["-czf", "-", ...own], { output });
  assertPlain("the tools server's data", oddEntries(tools.dir));
  const work = mkdtempSync(path.join(tmpdir(), "tools-of-"));
  try {
    writeFileSync(
      path.join(work, TOOLS_FILE),
      JSON.stringify({ gateway: tools.gateway, key: toolsKey(tools.secret) }),
    );
    // Its own files are named `./...`, so the rename touches the tools server's folder alone.
    const folder = path.basename(tools.dir);
    const renamed = `--transform=s,^${folder.replace(/[^\w-]/g, "\\$&")}\\(/\\|$\\),${TOOLS_FOLDER}\\1,`;
    await tar(
      [
        "-czf",
        "-",
        renamed,
        ...own,
        "-C",
        work,
        TOOLS_FILE,
        "-C",
        path.dirname(tools.dir),
        folder,
      ],
      { output },
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Every path under `dir` that is neither a plain file nor a folder (a link, a device, a socket). */
function oddEntries(dir: string, relative = ""): string[] {
  const odd: string[] = [];
  for (const name of readdirSync(dir)) {
    const st = lstatSync(path.join(dir, name));
    if (st.isDirectory())
      odd.push(...oddEntries(path.join(dir, name), path.join(relative, name)));
    else if (!st.isFile()) odd.push(path.join(relative, name));
  }
  return odd;
}

/** Which ToolsOutcome the tools server's data of an unpacked archive has on the host of `tools`. */
function toolsOutcome(
  unpacked: string,
  tools: ToolsData | undefined,
): ToolsOutcome {
  if (!existsSync(path.join(unpacked, TOOLS_FILE))) return "none";
  if (!tools) return "no-server";
  const owner = parseJson(
    readFileSync(path.join(unpacked, TOOLS_FILE), "utf8"),
  );
  if (at(owner, "key") !== toolsKey(tools.secret)) return "other-key";
  return at(owner, "gateway") === tools.gateway ? "restored" : "other-name";
}

/** `dir`'s contents become those of `from`, a folder on the same volume, and belong to whoever `dir` belongs to. */
function replaceContents(dir: string, from: string, staging: string): void {
  const { uid, gid } = statSync(dir);
  const give = (entry: string): void => {
    chownSync(entry, uid, gid);
    if (lstatSync(entry).isDirectory())
      for (const name of readdirSync(entry)) give(path.join(entry, name));
  };
  for (const name of readdirSync(from)) give(path.join(from, name));
  for (const name of readdirSync(dir))
    if (path.join(dir, name) !== staging)
      rmSync(path.join(dir, name), { recursive: true, force: true });
  for (const name of readdirSync(from))
    renameSync(path.join(from, name), path.join(dir, name));
}

/**
 * Puts the archive read from `input` in place of `dataDir`'s contents, and returns what it holds now, with what
 * became of the tools server's data in it. An archive that is not a gateway's data changes nothing.
 */
export async function restore(
  dataDir: string,
  input: Readable,
  tools?: ToolsData,
): Promise<Inventory & { readonly tools: ToolsOutcome }> {
  if (!existsSync(dataDir)) throw new Error(`${dataDir} does not exist`);
  const staging = mkdtempSync(path.join(dataDir, STAGING_PREFIX));
  // Beside the data it replaces: a folder is moved into place only within one volume.
  const toolsStaging =
    tools && mkdtempSync(path.join(tools.dir, STAGING_PREFIX));
  let outcome: ToolsOutcome;
  try {
    const archive = path.join(staging, "archive.tar.gz");
    await pipeline(input, createWriteStream(archive, { mode: 0o600 }));
    // Every name is relative and stays inside: no `/` at the start and no `..` part.
    const names = await listing(["-tzf", archive]);
    const outside = names.filter(
      (name) => name.startsWith("/") || name.split("/").includes(".."),
    );
    if (outside.length)
      throw new Error(
        `the archive names paths outside the data directory: ${outside.slice(0, 3).join(", ")}`,
      );
    // What each entry IS, read from the listing before anything is unpacked: only plain files and
    // folders. A tar that unpacks a link as a plain file (a sandbox's wrapped tar does) would otherwise
    // let such an archive through; the walk of the unpacked tree below is the second look.
    const kinds = (await listing(["-tvzf", archive])).map((line) => line[0]);
    assertPlain(
      "the archive",
      names
        .filter((_, i) => kinds[i] !== "-" && kinds[i] !== "d")
        .map((name) => path.normalize(name)),
    );
    const unpacked = path.join(staging, "data");
    mkdirSync(unpacked);
    const unpack = (to: string, ...rest: string[]): Promise<void> =>
      tar([
        "-xzf",
        archive,
        "-C",
        to,
        "--no-same-owner",
        "--no-same-permissions",
        ...rest,
      ]);
    await unpack(unpacked, "--anchored", `--exclude=${TOOLS_FOLDER}`);
    outcome = toolsOutcome(unpacked, tools);
    const restoresTools = outcome === "restored" && tools && toolsStaging;
    if (restoresTools)
      await unpack(toolsStaging, "--strip-components=1", TOOLS_FOLDER);
    rmSync(path.join(unpacked, TOOLS_FILE), { force: true });
    assertPlain("the archive", [
      ...oddEntries(unpacked),
      ...(restoresTools ? oddEntries(toolsStaging) : []),
    ]);
    assertGatewayData(unpacked);
    // The data as it was goes, the archive's comes in; the staging folder is removed last.
    replaceContents(dataDir, unpacked, staging);
    if (restoresTools) replaceContents(tools.dir, toolsStaging, toolsStaging);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    if (toolsStaging) rmSync(toolsStaging, { recursive: true, force: true });
  }
  return { ...inventory(dataDir, tools), tools: outcome };
}

/** `3 workspaces, 1 board, 2 people signed in` */
export function describe({ workspaces, boards, signIns }: Inventory): string {
  const count = (n: number, one: string, many = `${one}s`): string =>
    `${n} ${n === 1 ? one : many}`;
  return [
    count(workspaces, "workspace"),
    count(boards, "board"),
    `${count(signIns, "person", "people")} signed in`,
  ].join(", ");
}
