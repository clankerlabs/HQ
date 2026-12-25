import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ActionNeededError } from "../action-needed.js";
import {
  openHostStack,
  resolveSshTarget,
  targetFromOutputs,
} from "../host/engine.js";
import { shellQuote } from "../host/shell.js";
import { POD_WORKSPACE_DIR } from "../schema/fleet.js";
import type { SshTarget } from "../transport/ssh.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import type { ContainerDeps } from "./deps.js";
import { isPodInput, type VerbInput } from "./lifecycle.js";
import { podPaths } from "./layout.js";
import { shellMember, type ShellTarget } from "./shell.js";
import { wakeLine } from "./sleep.js";
import {
  runEnding,
  runStreamMachine,
  runStreamNext,
  type RunStreamPhase,
} from "./run-ending.machine.js";
import { packTree, unpackFiles, type TarEntry } from "./tar.js";

/**
 * `pod run`: this machine's working tree, uncommitted changes included, run in a pod with one
 * command, and that command's exit code.
 *
 *   1. The tree is what git would hand on: `git ls-files --cached --others --exclude-standard -z`
 *      at the top of the work tree (tracked files, and the untracked ones git does not ignore),
 *      minus what is no longer on the disk. Regular files and symbolic links travel; a submodule
 *      does not. A tree over the size limits, or one that lost many of its tracked files, is
 *      refused before anything is sent (`--allow-large`, `--allow-deletions`).
 *   2. It travels as a tar over the host transport into `/workspace/.runs/<id>` in a pod (the
 *      volume every member mounts), `.runs/<id>` beside the clone in a single container: a folder
 *      of its own. The person's clone is never written. Every step in the container runs as the
 *      repository's user, never as root: that user owns `.runs` and its lock, and a run refuses
 *      either when it is a symbolic link or someone else's.
 *   3. The command runs there as the repository's user, in a login shell with the member's env file
 *      sourced (as a hook sees it), under the pod's one run lock (`.runs/.lock`), so two runs in a
 *      pod take turns. Its output streams back line by line. `--install` first runs the member's
 *      `updateContentCommand` (the devcontainer command that installs dependencies when the content
 *      changed) in the run folder: the folder holds what git lists, so no `node_modules` and no `.git`.
 *   4. Environment variables pass by NAME: `CI` and `NODE_OPTIONS` when they are set here, and the
 *      names `--env` adds (a name, or a prefix written `PREFIX_*`). Their values travel on the
 *      transport's stdin and on into the run's own stdin, where the run's shell reads them before
 *      the command starts (whose stdin is then empty): never an argument, never a file.
 *   5. After the command, files matching `--download` and `--junit` come back into
 *      `.hq/runs/<id>/` here. JUnit reports are counted here; only the counts and the names of the
 *      failed cases go anywhere else (the record, and the board when an agent asks `pod_run` to post).
 *   6. The run folder is removed unless `--keep`; the record is `.hq/runs/<id>.json`.
 *   7. A run that is stopped (Ctrl-C, an MCP cancel, the engine killed, the transport cut) is
 *      stopped in the container too: all of its processes, a run still waiting for the lock
 *      included, and its folder removed. Whatever a command leaves running when it ends is stopped.
 *
 * Every step on the host is ONE script through the host transport (`hostExec`): the ssh runner,
 * or the local one on a host that is this machine.
 */

/** The limits of one run: what is sent, what comes back, how long a run waits for the lock. */
export const RUN_LIMITS: Readonly<{
  maxBytes: number;
  maxFiles: number;
  downloadBytes: number;
  lockWaitSeconds: number;
}> = {
  maxBytes: 64 * 1024 * 1024,
  maxFiles: 20_000,
  downloadBytes: 64 * 1024 * 1024,
  lockWaitSeconds: 1800,
};

/** Forwarded into the run whenever they are set on this machine. */
const DEFAULT_ENV_ALLOW = ["CI", "NODE_OPTIONS"] as const;

/** Names a run never takes from here: the container's own and the engine's. */
const RESERVED_ENV =
  /^(PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|HOSTNAME|TERM|FACTORY_.*|GATEWAY_.*|HQ_.*)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The mass-deletion guard: refused when at least this many tracked files are gone… */
const DELETION_MIN = 20;
/** …and they are more than this share of the tracked files. */
const DELETION_SHARE = 0.25;

interface TreeFile {
  path: string;
  size: number;
  kind: "file" | "symlink";
}

export interface TreePlan {
  /** The top of the work tree. */
  root: string;
  files: TreeFile[];
  bytes: number;
  /** Files in git's index. */
  tracked: number;
  /** Tracked files that are not on the disk: the run does not have them. */
  deleted: string[];
  /** Listed by git but not sent (a submodule's folder). */
  skipped: string[];
  /** Why the tree is not sent; empty when it is. */
  refusals: string[];
}

function gitList(root: string, args: string[]): string[] {
  const raw = execFileSync("git", ["-C", root, "ls-files", ...args, "-z"], {
    maxBuffer: 512 * 1024 * 1024,
  });
  const names: string[] = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== 0) continue;
    const bytes = raw.subarray(start, i);
    start = i + 1;
    const name = bytes.toString("utf8");
    if (!Buffer.from(name, "utf8").equals(bytes))
      throw new ActionNeededError(
        `pod run: a file name in ${root} is not UTF-8 (${JSON.stringify(name)}); rename it`,
      );
    names.push(name);
  }
  return names;
}

/** The top of the work tree `dir` is in. */
function workTreeTop(dir: string): string {
  try {
    return execFileSync(
      "git",
      ["-C", path.resolve(dir), "rev-parse", "--show-toplevel"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  } catch {
    throw new ActionNeededError(
      `pod run: ${path.resolve(dir)} is not in a git work tree (pod run sends what git lists there; --dir names another folder)`,
    );
  }
}

/** What `pod run` would send from `dir`, and whether it may. Reads only. */
export function planTree(
  dir: string,
  opts: {
    allowLarge?: boolean;
    allowDeletions?: boolean;
    limits?: Partial<typeof RUN_LIMITS>;
  } = {},
): TreePlan {
  const limits = { ...RUN_LIMITS, ...opts.limits };
  const root = workTreeTop(dir);
  const tracked = new Set(gitList(root, ["--cached"]));
  const others = gitList(root, ["--others", "--exclude-standard"]);
  const files: TreeFile[] = [];
  const deleted: string[] = [];
  const skipped: string[] = [];
  let bytes = 0;
  for (const name of [...new Set([...tracked, ...others])].sort()) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(root, name));
    } catch {
      deleted.push(name);
      continue;
    }
    if (st.isSymbolicLink())
      files.push({ path: name, size: 0, kind: "symlink" });
    else if (st.isFile()) {
      files.push({ path: name, size: st.size, kind: "file" });
      bytes += st.size;
    } else skipped.push(name);
  }
  const refusals: string[] = [];
  if (!opts.allowLarge) {
    if (bytes > limits.maxBytes)
      refusals.push(
        `the tree is ${mib(bytes)}, over the limit of ${mib(limits.maxBytes)} (${largest(files)}); --allow-large sends it anyway`,
      );
    if (files.length > limits.maxFiles)
      refusals.push(
        `the tree has ${files.length} files, over the limit of ${limits.maxFiles}; --allow-large sends it anyway`,
      );
  }
  if (
    !opts.allowDeletions &&
    deleted.length >= DELETION_MIN &&
    deleted.length > tracked.size * DELETION_SHARE
  )
    refusals.push(
      `${deleted.length} of ${tracked.size} tracked files are deleted here (${deleted.slice(0, 5).join(", ")}${deleted.length > 5 ? ", …" : ""}): the run would not have them; --allow-deletions sends the tree anyway`,
    );
  return {
    root,
    files,
    bytes,
    tracked: tracked.size,
    deleted,
    skipped,
    refusals,
  };
}

const mib = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MiB`;

function largest(files: readonly TreeFile[]): string {
  const top = [...files].sort((a, b) => b.size - a.size).slice(0, 3);
  return `largest: ${top.map((f) => `${f.path} ${mib(f.size)}`).join(", ")}`;
}

/** The tree's files, read, for `packTree`. */
export function treeEntries(plan: TreePlan): TarEntry[] {
  return plan.files.map((f) => {
    const abs = path.join(plan.root, f.path);
    if (f.kind === "symlink")
      return {
        path: f.path,
        kind: "symlink",
        mode: 0o777,
        target: fs.readlinkSync(abs),
      };
    const mode = fs.statSync(abs).mode & 0o111 ? 0o755 : 0o644;
    return { path: f.path, kind: "file", mode, data: fs.readFileSync(abs) };
  });
}

/**
 * The variables a run takes from here: the default names and `--env`'s (an exact name, or a
 * prefix `PREFIX_*`), each only when it is set. Answers the names, and the `export NAME='value'` lines the run reads from its stdin.
 */
export function forwardedEnv(
  env: NodeJS.ProcessEnv,
  allow: readonly string[],
): { names: string[]; text: string } {
  for (const a of allow) {
    const prefix = a.endsWith("*") ? a.slice(0, -1) : null;
    if (!ENV_NAME.test(prefix ?? a))
      throw new ActionNeededError(
        `pod run: --env \`${a}\` is not a variable name (NAME, or a prefix PREFIX_*)`,
      );
    // A prefix is refused when a name it matches would be reserved (`HQ_*`, `FACTORY*`).
    if (RESERVED_ENV.test(prefix === null ? a : `${prefix}X`))
      throw new ActionNeededError(
        `pod run: --env \`${a}\` names a variable the container or the engine sets itself`,
      );
  }
  const patterns = [...DEFAULT_ENV_ALLOW, ...allow];
  const matches = (n: string) =>
    patterns.some((p) =>
      p.endsWith("*") ? n.startsWith(p.slice(0, -1)) : n === p,
    );
  const names = Object.keys(env)
    .filter(
      (n) =>
        ENV_NAME.test(n) &&
        !RESERVED_ENV.test(n) &&
        env[n] !== undefined &&
        matches(n),
    )
    .sort();
  return {
    names,
    text: names.map((n) => `export ${n}=${shellQuote(env[n]!)}\n`).join(""),
  };
}

/** A path or glob of `--download` / `--junit`: relative to the run folder, never out of it. */
export function checkRunGlob(flag: string, g: string): string {
  if (
    g === "" ||
    g.startsWith("/") ||
    /[\n\r\0]/.test(g) ||
    g.split("/").some((s) => s === "..")
  )
    throw new ActionNeededError(
      `pod run: --${flag} \`${g}\` must be a path or glob inside the run folder (relative, no ..)`,
    );
  return g;
}

/** `20261217T233000Z-1a2b`: sortable, and unique enough for one person's runs. */
export function newRunId(now: Date, rand: Buffer = randomBytes(2)): string {
  const t = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${t}-${rand.toString("hex")}`;
}

/**
 * Where the runs are: in a pod, `/workspace/.runs` on the volume every member mounts, so the pod
 * has one run lock whichever member runs; in a single container, `.runs` beside the clone.
 */
export const runsDirOf = (
  input: VerbInput,
  t: Pick<ShellTarget, "dir">,
): string =>
  isPodInput(input)
    ? `${POD_WORKSPACE_DIR}/.runs`
    : `${path.posix.dirname(t.dir)}/.runs`;

const MARK = "::hq-run::";

const base64Lines = (b: Buffer): string =>
  (b.toString("base64").match(/.{1,76}/g) ?? []).join("\n");

/**
 * In the container, as the repository's user, before anything is sent: the runs folder and its
 * lock made by that user, never by root, and refused when either is a symbolic link or belongs to
 * someone else (a planted `.runs -> /etc` is refused, not followed); then the run's own folder.
 */
const PREPARE_INNER = `runs=$1; d=$2
refuse() { echo "::error::pod run: $1"; exit 4; }
me=$(id -u)
[ -L "$runs" ] && refuse "$runs is a symbolic link; a run never follows one (remove it)"
[ -e "$runs" ] || mkdir -m 0700 -- "$runs" 2>/dev/null || [ -d "$runs" ] || refuse "cannot make $runs"
[ -L "$runs" ] && refuse "$runs is a symbolic link; a run never follows one (remove it)"
[ -d "$runs" ] || refuse "$runs is not a folder"
[ "$(stat -c %u -- "$runs")" = "$me" ] || refuse "$runs belongs to uid $(stat -c %u -- "$runs"), not to the run's user (uid $me)"
lock="$runs/.lock"
[ -L "$lock" ] && refuse "$lock is a symbolic link; a run never follows one (remove it)"
[ -e "$lock" ] || (umask 077; set -C; : > "$lock") 2>/dev/null || true
[ -L "$lock" ] && refuse "$lock is a symbolic link; a run never follows one (remove it)"
[ -f "$lock" ] || refuse "$lock is not a file"
[ "$(stat -c %u -- "$lock")" = "$me" ] || refuse "$lock belongs to uid $(stat -c %u -- "$lock"), not to the run's user (uid $me)"
(umask 077; mkdir -- "$d") || refuse "cannot make $d"`;

/**
 * In the container, as the repository's user, as the leader of a session of its own (`setsid`), so
 * every process of the run is in one process group: its id is written to `<run>.pid`. Its stdin is
 * the transport's: the first line is the variables (base64), and the stdin then stays open for as
 * long as the transport lives. When it closes (the engine stopped, the transport cut) the whole group
 * is stopped, a run still waiting for the lock included. The lock's descriptor is closed for the
 * command, so nothing it leaves behind holds the lock; whatever it leaves running is stopped when it
 * ends. `--install` runs the member's `updateContentCommand` first, in the run folder.
 */
const RUN_INNER = `d=$1; lock=$2; pidf=$3; wait=$4; envf=$5; n=$6; shift 6
installs=("\${@:1:n}"); shift "$n"
echo "$$" > "$pidf" || exit 125
IFS= read -r envline || exit 125
( cat >/dev/null 2>&1; trap '' TERM; kill -TERM -- "-$$"; sleep 1; chmod -R u+w -- "$d" 2>/dev/null; rm -rf -- "$d" "$pidf"; kill -KILL -- "-$$" ) </dev/stdin >/dev/null 2>&1 &
finish() { trap '' TERM; kill -TERM -- "-$$" 2>/dev/null; exit "$1"; }
cd -- "$d" || finish 125
exec 9<"$lock"
if ! flock -n 9; then
  echo "pod run: another run holds this pod's lock; waiting up to $wait s"
  flock -w "$wait" 9 || { echo "${MARK}lock-timeout"; finish 125; }
fi
if [ -n "$envf" ] && [ -f "$envf" ]; then set -a; . "$envf"; set +a; fi
if [ -n "$envline" ]; then set -a; eval "$(printf '%s' "$envline" | base64 -d)"; set +a; fi
echo "${MARK}started"
for i in "\${installs[@]}"; do
  echo "pod run: install: \${i#?:}"
  ( eval "\${i#?:}" ) 9>&- </dev/null
  rc=$?
  if [ "$rc" -ne 0 ]; then
    if [ "\${i%%:*}" = 1 ]; then echo "${MARK}install-failed=$rc"; finish "$rc"; fi
    echo "pod run: install: exit $rc (not fatal)"
  fi
done
echo "${MARK}command"
"$@" 9>&- </dev/null
finish $?`;

/** In the container, as the repository's user: the run's process group stopped, then its folder removed. */
const STOP_INNER = `d=$1; pidf=$2
p=$(cat -- "$pidf" 2>/dev/null || true)
case "$p" in ''|*[!0-9]*) ;; *)
  kill -TERM -- "-$p" 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 -- "-$p" 2>/dev/null || break; sleep 0.25; done
  kill -KILL -- "-$p" 2>/dev/null ;;
esac
chmod -R u+w -- "$d" 2>/dev/null
rm -rf -- "$d" "$pidf"`;

/** In the container, as the repository's user: the folder of a run that ended, removed. */
const REMOVE_INNER = `chmod -R u+w -- "$1" 2>/dev/null; rm -rf -- "$1" "$2"`;

/** How often the host script shows it is still read: a cut transport is found within this. */
const HEARTBEAT_SECONDS = 10;

/** In the container, as the repository's user: the files to bring back, as base64 between markers. */
const COLLECT_INNER = `d=$1; max=$2; shift 2
cd -- "$d" || exit 1
shopt -s globstar nullglob
IFS=
declare -A seen=()
files=(); junit=(); mode=download
for g in "$@"; do
  if [ "$g" = "::junit::" ]; then mode=junit; continue; fi
  for f in $g; do
    { [ -f "$f" ] && [ ! -L "$f" ]; } || continue
    case "$f" in *$'\\n'*) continue ;; esac
    [ "$mode" = junit ] && junit+=("$f")
    [ -n "\${seen[$f]+x}" ] && continue
    seen[$f]=1
    files+=("$f")
  done
done
[ "\${#files[@]}" -gt 0 ] || { echo "${MARK}downloaded=0"; exit 0; }
total=0
for f in "\${files[@]}"; do total=$((total + $(stat -c %s -- "$f"))); done
if [ "$total" -gt "$max" ]; then echo "${MARK}download-refused=$total"; exit 0; fi
for f in "\${junit[@]}"; do printf '${MARK}junit=%s\\n' "$f"; done
echo "${MARK}payload-begin"
printf '%s\\0' "\${files[@]}" | tar -czf - --null --no-recursion -T - 2>/dev/null | base64 -w 76
echo "${MARK}payload-end"`;

export interface RunScriptInput {
  target: ShellTarget;
  /** What wakes the pod when it sleeps (sleep.ts `wakeLine`); absent: a single container, which never does. */
  wake?: string | undefined;
  /** The runs folder in the container (`runsDirOf`). */
  runs: string;
  id: string;
  tree: Buffer;
  /** The variables as `export NAME='value'` lines, read by the run from its stdin; empty: none. */
  envText: string;
  command: readonly string[];
  downloads: readonly string[];
  junit: readonly string[];
  keep: boolean;
  /** The member's env file in the container (the one every hook sources); absent: none. */
  envFile?: string | undefined;
  /** `--install`: the member's `updateContentCommand`, run in the run folder before the command. */
  install?: readonly { run: string; fatal: boolean }[] | undefined;
  lockWaitSeconds?: number;
  downloadBytes?: number;
}

/**
 * The one script `pod run` sends to the host: check the container, make the run folder and send
 * the tree into it, run the command under the lock with the variables on its stdin, report its exit code,
 * bring back the files asked for, remove the folder. Everything it prints is on stdout, in order.
 *
 * Nothing of it runs as root in the container: every step is the repository's user, who owns the
 * folders it writes. A signal to the script (the engine stopped it), its own death (the fifo that
 * is the run's stdin closes) or a cut transport (the heartbeat cannot be written) stops the run's
 * process group in the container and removes its folder.
 */
export function runScript(r: RunScriptInput): string {
  const q = shellQuote;
  const runs = r.runs;
  const dir = `${runs}/${r.id}`;
  const globs = [
    ...r.downloads,
    ...(r.junit.length ? ["::junit::", ...r.junit] : []),
  ];
  const installs = (r.install ?? []).map((h) => `${h.fatal ? 1 : 0}:${h.run}`);
  const envLine = Buffer.from(r.envText, "utf8").toString("base64");
  const lines = [
    "set -euo pipefail",
    "exec 2>&1",
    `C=${q(r.target.container)}`,
    `U=${q(r.target.user)}`,
    `RUNS=${q(runs)}`,
    `DIR=${q(dir)}`,
    `PIDF=${q(`${dir}.pid`)}`,
    ...(r.wake ? [r.wake.trimEnd()] : []),
    `if ! docker ps --quiet --filter "name=^$C$" | grep -q .; then`,
    `  echo "::error::container $C is not running: provision the pod first"`,
    "  exit 3",
    "fi",
    `docker exec -u "$U" "$C" bash -c ${q(PREPARE_INNER)} hq-prepare "$RUNS" "$DIR" || exit 4`,
    'T=$(mktemp -d); XPID=""; HB=""',
    "stop() {",
    "  trap - INT TERM HUP EXIT",
    "  trap '' PIPE",
    '  [ -z "$HB" ] || kill "$HB" 2>/dev/null || true',
    "  exec 4>&-",
    '  [ -z "$XPID" ] || kill -TERM "$XPID" 2>/dev/null || true',
    `  docker exec -u "$U" "$C" bash -c ${q(STOP_INNER)} hq-stop "$DIR" "$PIDF" >/dev/null 2>&1 || true`,
    '  rm -rf "$T"',
    `  echo "${MARK}stopped" 2>/dev/null || true`,
    "  exit 130",
    "}",
    "trap stop INT TERM HUP EXIT",
    `echo "pod run ${r.id}: ${r.tree.length} bytes into $DIR in $C"`,
    `base64 -d <<'__HQ_RUN_TREE__' | docker exec -i -u "$U" "$C" tar -xzf - --no-same-owner -C "$DIR"`,
    base64Lines(r.tree),
    "__HQ_RUN_TREE__",
    // The run's stdin: a fifo this script holds open, so it closes when this script ends, however.
    'mkfifo "$T/in"',
    'exec 4<>"$T/in"',
    "set +e",
    `docker exec -i -u "$U" "$C" setsid -w bash -lc ${q(RUN_INNER)} hq-run "$DIR" "$RUNS/.lock" "$PIDF" ${r.lockWaitSeconds ?? RUN_LIMITS.lockWaitSeconds} ${q(r.envFile ?? "")} ${installs.length}${installs.length ? ` ${installs.map(q).join(" ")}` : ""} ${r.command.map(q).join(" ")} <"$T/in" 4>&- &`,
    "XPID=$!",
    // The heartbeat: a transport that was cut cannot be written to, and this script then stops the run.
    `( trap '' PIPE; while sleep ${HEARTBEAT_SECONDS} </dev/null >/dev/null 2>&1; do kill -0 $$ 2>/dev/null || exit 0; echo "${MARK}alive" || break; done; kill -TERM $$ 2>/dev/null ) 4>&- &`,
    "HB=$!",
    // The variables: one line of base64 (empty: none), never an argument; the fifo then stays open.
    "cat >&4 <<'__HQ_RUN_ENV__'",
    envLine,
    "__HQ_RUN_ENV__",
    'wait "$XPID"',
    "RC=$?",
    'kill "$HB" 2>/dev/null; wait "$HB" 2>/dev/null',
    'HB=""; XPID=""',
    "exec 4>&-",
    'rm -f "$T/in"',
    "set -e",
    `echo "${MARK}exit=$RC"`,
  ];
  if (globs.length)
    lines.push(
      `docker exec -u "$U" "$C" bash -c ${q(COLLECT_INNER)} hq-collect "$DIR" ${r.downloadBytes ?? RUN_LIMITS.downloadBytes} ${globs.map(q).join(" ")} || echo "${MARK}collect-failed"`,
    );
  lines.push(
    "trap - INT TERM HUP EXIT",
    'rm -rf "$T"',
    r.keep
      ? `docker exec -u "$U" "$C" rm -f -- "$PIDF" || true; echo "${MARK}kept=$DIR"`
      : `docker exec -u "$U" "$C" bash -c ${q(REMOVE_INNER)} hq-remove "$DIR" "$PIDF" || echo "${MARK}remove-failed"`,
    "exit 0",
  );
  return `${lines.join("\n")}\n`;
}

/** What the script's output says, read from the last exit marker on (a command cannot forge it). */
export interface RunOutput {
  started: boolean;
  lockTimeout: boolean;
  /** `--install`: the code of the install command that failed (the command then never ran). */
  installFailed?: number;
  /** The run was stopped before it ended (a signal, a cut transport). */
  stopped: boolean;
  exitCode: number | null;
  payload?: Buffer;
  junit: string[];
  downloadRefused?: number;
  collectFailed: boolean;
  /** The run folder could not be removed (it stays in the container). */
  removeFailed: boolean;
}

export function parseRunOutput(output: string): RunOutput {
  const lines = output.split("\n");
  const started = lines.includes(`${MARK}started`);
  let last = -1;
  lines.forEach((l, i) => {
    if (/^::hq-run::exit=\d+$/.test(l)) last = i;
  });
  // The install's verdict counts only when the command never began: once it has, what it prints is its own.
  const commandBegan = lines.includes(`${MARK}command`);
  const installFailed = commandBegan
    ? undefined
    : lines.find((l) => /^::hq-run::install-failed=\d+$/.test(l));
  const r: RunOutput = {
    started,
    lockTimeout: !started && lines.includes(`${MARK}lock-timeout`),
    ...(installFailed !== undefined
      ? {
          installFailed: Number(
            installFailed.slice(`${MARK}install-failed=`.length),
          ),
        }
      : {}),
    stopped: lines.includes(`${MARK}stopped`),
    exitCode:
      last === -1 ? null : Number(lines[last]!.slice(`${MARK}exit=`.length)),
    junit: [],
    collectFailed: false,
    removeFailed: false,
  };
  if (last === -1) return r;
  let payload: string[] | null = null;
  for (const l of lines.slice(last + 1)) {
    if (l === `${MARK}payload-begin`) payload = [];
    else if (l === `${MARK}payload-end` && payload) {
      r.payload = Buffer.from(payload.join(""), "base64");
      payload = null;
    } else if (payload) payload.push(l.trim());
    else if (l.startsWith(`${MARK}junit=`))
      r.junit.push(l.slice(`${MARK}junit=`.length));
    else if (l.startsWith(`${MARK}download-refused=`))
      r.downloadRefused = Number(l.slice(`${MARK}download-refused=`.length));
    else if (l === `${MARK}collect-failed`) r.collectFailed = true;
    else if (l === `${MARK}remove-failed`) r.removeFailed = true;
  }
  return r;
}

/**
 * The lines a person sees while the run streams: everything but the script's own markers and the
 * base64 of the files coming back.
 */
export function displayFilter(
  show: (line: string) => void,
): (line: string) => void {
  let phase: RunStreamPhase = runStreamMachine.initial;
  return (line) => {
    const next = runStreamNext(phase, line);
    phase = next.phase;
    if (next.show) show(line);
  };
}

export interface JunitTotals {
  files: string[];
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  /** Seconds, summed over the cases. */
  time: number;
  /** `classname.name` of the failed and errored cases, at most 20. */
  failed: string[];
}

const XML_ENTITY: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};
const unxml = (s: string): string =>
  s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITY[e]!);
const attr = (attrs: string, name: string): string | undefined => {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? unxml(m[2] ?? m[3] ?? "") : undefined;
};

/**
 * The totals of JUnit XML reports, counted from their `<testcase>` elements (the attribute totals of
 * `<testsuite>` differ between tools and nest): a case with `<failure>` failed, one with `<error>`
 * errored, one with `<skipped>` was skipped.
 */
export function junitTotals(
  reports: readonly { file: string; xml: string }[],
): JunitTotals {
  const t: JunitTotals = {
    files: reports.map((r) => r.file),
    tests: 0,
    failures: 0,
    errors: 0,
    skipped: 0,
    time: 0,
    failed: [],
  };
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase\s*>)/g;
  for (const { xml } of reports)
    for (const m of xml.matchAll(re)) {
      const attrs = m[1] ?? "";
      const body = m[2] ?? "";
      t.tests++;
      t.time += Number(attr(attrs, "time") ?? 0) || 0;
      const name = [attr(attrs, "classname"), attr(attrs, "name")]
        .filter(Boolean)
        .join(".");
      if (/<failure\b/.test(body)) t.failures++;
      else if (/<error\b/.test(body)) t.errors++;
      else if (/<skipped\b/.test(body)) t.skipped++;
      else continue;
      if (/<(failure|error)\b/.test(body) && t.failed.length < 20)
        t.failed.push(name || "(unnamed)");
    }
  t.time = Math.round(t.time * 1000) / 1000;
  return t;
}

/** What `.hq/runs/<id>.json` holds, and what `pod run --json` prints. */
export interface RunRecord {
  version: 1;
  id: string;
  host: string;
  user: string;
  member: string;
  container: string;
  /** The work tree sent. */
  dir: string;
  command: string[];
  files: number;
  bytes: number;
  /** The variables forwarded, by name. */
  env: string[];
  startedAt: string;
  finishedAt: string;
  exitCode: number;
  /** `--install`: the member's `updateContentCommand`, run before the command (empty: none). */
  install: string[];
  /** An install command failed: the command never ran, and `exitCode` is the install's. */
  installFailed: boolean;
  /** Files brought back, relative to `.hq/runs/<id>/`. */
  downloaded: string[];
  junit: JunitTotals | null;
  /** The run folder in the container, when `--keep` left it there. */
  kept: string | null;
  /** One paragraph for a person or a board. */
  summary: string;
}

function runSummary(r: Omit<RunRecord, "summary">): string {
  const parts = [
    r.installFailed
      ? `pod run ${r.id} in ${r.member} (host ${r.host}): the install failed (exit ${r.exitCode}); \`${r.command.join(" ")}\` did not run.`
      : `pod run ${r.id} in ${r.member} (host ${r.host}): \`${r.command.join(" ")}\` exited ${r.exitCode}${r.install.length ? " (after the install)" : ""}.`,
  ];
  if (r.junit) {
    const j = r.junit;
    parts.push(
      `JUnit (${j.files.length} file${j.files.length === 1 ? "" : "s"}): ${j.tests} tests, ${j.failures} failed, ${j.errors} errors, ${j.skipped} skipped, ${j.time} s.`,
    );
    if (j.failed.length) parts.push(`Failed: ${j.failed.join(", ")}.`);
  }
  if (r.downloaded.length)
    parts.push(
      `${r.downloaded.length} file(s) brought back to .hq/runs/${r.id}/.`,
    );
  return parts.join(" ");
}

/**
 * THE call to the host. Every step of a run is one script on the host transport's exec path
 * (transport/ssh.ts, transport/local.ts): stdout and stderr stream through `log` line by line, and
 * the script itself reports the command's exit code (the transport answers only success or not).
 * A direct exec client (the kube transport's) replaces this one function.
 */
function hostExec(
  deps: Pick<ContainerDeps, "ssh">,
  target: SshTarget,
  script: string,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  return deps.ssh.run(target, script, { log, signal });
}

/**
 * An abort signal for the length of a run: the caller's (an MCP cancel), and this process's own
 * SIGINT, SIGTERM and SIGHUP, which then stop the run in the pod instead of leaving it behind.
 */
function stopSignal(outer: AbortSignal | undefined): {
  signal: AbortSignal;
  done: () => void;
} {
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, abort);
  if (outer?.aborted) abort();
  else outer?.addEventListener("abort", abort, { once: true });
  return {
    signal: ctl.signal,
    done: () => {
      for (const s of signals) process.off(s, abort);
      outer?.removeEventListener("abort", abort);
    },
  };
}

export interface PodRunOptions {
  /** A folder in the work tree to send. */
  dir: string;
  command: string[];
  /** `--env`: names or `PREFIX_*`. */
  env: string[];
  downloads: string[];
  junit: string[];
  keep: boolean;
  allowLarge: boolean;
  allowDeletions: boolean;
  /** The command's own output, line by line. */
  show: (line: string) => void;
  /** Where the engine reads its env from (the forwarded values). */
  processEnv: NodeJS.ProcessEnv;
  /** `--install`: the member's `updateContentCommand` runs in the run folder first. */
  install?: boolean;
  /** Stops the run (in the pod too) when it aborts. */
  signal?: AbortSignal | undefined;
  /** Tests fix the id. */
  id?: string;
}

/** The member's `updateContentCommand` (its `hooks.sync`), for `--install`; refused when it has none. */
export function installCommands(
  manifest: Pick<ResolvedManifest, "hooks">,
  label: string,
): { run: string; fatal: boolean }[] {
  const hooks = manifest.hooks.sync.map((h) =>
    typeof h === "string"
      ? { run: h, fatal: true }
      : { run: h.run, fatal: h.fatal },
  );
  if (!hooks.length)
    throw new ActionNeededError(
      `pod run --install: ${label} declares no \`updateContentCommand\` (the command that installs its dependencies when its content changes); add one to its devcontainer.json, or run the install in the command`,
    );
  return hooks;
}

/** The member's env file in the container: `env.file`, absolute or under the clone. */
const envFileOf = (manifest: Pick<ResolvedManifest, "env" | "repo">): string =>
  manifest.env.file.startsWith("/")
    ? manifest.env.file
    : path.posix.join(manifest.repo.path, manifest.env.file);

/** `.hq/runs`: made with a `.gitignore` that ignores everything in it. */
function runsFolder(root: string): string {
  const dir = path.join(root, "runs");
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, ".gitignore");
  if (!fs.existsSync(ignore))
    fs.writeFileSync(
      ignore,
      "# pod run records and the files they brought back (hq pod run)\n*\n",
    );
  return dir;
}

export async function podRun(
  input: VerbInput,
  deps: ContainerDeps,
  opts: PodRunOptions,
): Promise<RunRecord> {
  if (!opts.command.length)
    throw new ActionNeededError(
      "pod run needs a command after `--` (pod run … -- pnpm test)",
    );
  const downloads = opts.downloads.map((g) => checkRunGlob("download", g));
  const junit = opts.junit.map((g) => checkRunGlob("junit", g));
  const plan = planTree(opts.dir, {
    allowLarge: opts.allowLarge,
    allowDeletions: opts.allowDeletions,
  });
  if (plan.refusals.length)
    throw new ActionNeededError(`pod run: ${plan.refusals.join("; ")}`);
  const env = forwardedEnv(opts.processEnv, opts.env);
  const { target: t, manifest } = shellMember(input);
  const install = opts.install ? installCommands(manifest, t.label) : [];
  const runsIn = runsDirOf(input, t);
  const id = opts.id ?? newRunId(deps.now());
  const tree = packTree(treeEntries(plan));
  const { spec, user } = input;

  const opened = await openHostStack(spec, deps);
  const converge = targetFromOutputs(spec, await opened.stack.outputs());
  const { target } = await resolveSshTarget(
    spec,
    deps,
    opened.secrets,
    converge,
  );

  const startedAt = deps.now();
  deps.log(
    `pod run ${id}: ${plan.files.length} files (${mib(plan.bytes)}) from ${plan.root} to ${t.label} in ${t.container}${env.names.length ? `, with ${env.names.join(", ")}` : ""}`,
  );
  const stop = stopSignal(opts.signal);
  let output: string;
  try {
    output = await hostExec(
      deps,
      target,
      runScript({
        target: t,
        ...(isPodInput(input)
          ? {
              wake: wakeLine(
                podPaths(spec, input.pod.project),
                input.pod.project,
                "pod run",
              ),
            }
          : {}),
        runs: runsIn,
        id,
        tree,
        envText: env.text,
        envFile: envFileOf(manifest),
        install,
        command: opts.command,
        downloads,
        junit,
        keep: opts.keep,
      }),
      displayFilter(opts.show),
      stop.signal,
    );
  } catch (e) {
    if (stop.signal.aborted)
      throw new ActionNeededError(
        `pod run ${id}: stopped; its processes in ${t.container} were stopped and its folder removed`,
      );
    throw e;
  } finally {
    stop.done();
  }
  const finishedAt = deps.now();
  const out = parseRunOutput(output);
  const ending = runEnding(out);
  switch (ending.kind) {
    case "stopped":
      throw new ActionNeededError(
        `pod run ${id}: stopped before it ended (the transport was cut); its processes in ${t.container} were stopped and its folder removed`,
      );
    case "lock-timeout":
      throw new ActionNeededError(
        `pod run ${id}: another run held the pod's lock for ${RUN_LIMITS.lockWaitSeconds} s; the command did not run`,
      );
    case "not-started":
      throw new Error(
        `pod run ${id}: the command did not start in ${t.container}`,
      );
    case "install-failed":
    case "exited":
      break;
    default: {
      const unreachable: never = ending;
      throw new Error(`pod run ${id}: unhandled ending ${String(unreachable)}`);
    }
  }

  const runs = runsFolder(deps.root);
  let downloaded: string[] = [];
  if (out.downloadRefused !== undefined)
    deps.log(
      `warning: pod run ${id}: the files to bring back are ${mib(out.downloadRefused)}, over ${mib(RUN_LIMITS.downloadBytes)}; none came back`,
    );
  if (out.collectFailed)
    deps.log(
      `warning: pod run ${id}: the files to bring back could not be read`,
    );
  if (out.removeFailed)
    deps.log(
      `warning: pod run ${id}: the run folder ${runsIn}/${id} could not be removed; it stays in ${t.container}`,
    );
  if (out.payload)
    downloaded = unpackFiles(
      out.payload,
      path.join(runs, id),
      RUN_LIMITS.downloadBytes,
    );
  const reports = out.junit
    .filter((f) => downloaded.includes(f))
    .map((f) => ({
      file: f,
      xml: fs.readFileSync(path.join(runs, id, ...f.split("/")), "utf8"),
    }));
  const record: Omit<RunRecord, "summary"> = {
    version: 1,
    id,
    host: spec.id,
    user,
    member: t.label,
    container: t.container,
    dir: plan.root,
    command: [...opts.command],
    files: plan.files.length,
    bytes: plan.bytes,
    env: env.names,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    exitCode: ending.code,
    install: install.map((h) => h.run),
    installFailed: ending.kind === "install-failed",
    downloaded,
    junit: junit.length ? junitTotals(reports) : null,
    kept: opts.keep ? `${runsIn}/${id}` : null,
  };
  const full: RunRecord = { ...record, summary: runSummary(record) };
  fs.writeFileSync(
    path.join(runs, `${id}.json`),
    `${JSON.stringify(full, null, 2)}\n`,
  );
  return full;
}

/** The records under `.hq/runs`, newest first: one by id, or the last `limit`. */
export function readRuns(
  root: string,
  opts: { id?: string; limit?: number } = {},
): RunRecord[] {
  const dir = path.join(root, "runs");
  if (opts.id) {
    if (!/^[0-9TZ]+-[0-9a-f]+$/.test(opts.id))
      throw new ActionNeededError(`pod runs: \`${opts.id}\` is not a run id`);
    const file = path.join(dir, `${opts.id}.json`);
    if (!fs.existsSync(file))
      throw new ActionNeededError(`pod runs: no run ${opts.id} in ${dir}`);
    return [JSON.parse(fs.readFileSync(file, "utf8")) as RunRecord];
  }
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .slice(0, opts.limit ?? 20)
    .map(
      (f) =>
        JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RunRecord,
    );
}

export function renderRuns(runs: readonly RunRecord[]): string {
  if (!runs.length) return "no pod runs recorded here (.hq/runs)";
  return runs
    .map((r) => {
      const j = r.junit
        ? `, junit ${r.junit.tests - r.junit.failures - r.junit.errors - r.junit.skipped}/${r.junit.tests} passed`
        : "";
      return `${r.id}  ${r.member}  exit ${r.exitCode}${j}  ${r.command.join(" ")}`;
    })
    .join("\n");
}

/** `pod run --plan`: the file list and the verdict, nothing sent. */
export function renderTreePlan(p: TreePlan, env: readonly string[]): string {
  const lines = [
    `pod run --plan: ${p.files.length} files, ${mib(p.bytes)} from ${p.root}`,
    ...p.files.map(
      (f) =>
        `  ${f.kind === "symlink" ? "link" : String(f.size).padStart(9)}  ${f.path}`,
    ),
  ];
  if (p.deleted.length)
    lines.push(`  ${p.deleted.length} tracked file(s) deleted here, not sent`);
  if (p.skipped.length)
    lines.push(`  not sent (not a file): ${p.skipped.join(", ")}`);
  lines.push(`  env: ${env.length ? env.join(", ") : "none"}`);
  lines.push(
    p.refusals.length
      ? `refused: ${p.refusals.join("; ")}`
      : "ok: pod run would send this tree",
  );
  return lines.join("\n");
}
