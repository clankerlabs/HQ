import * as crypto from "node:crypto";
import { shellQuote as q } from "../../host/shell.js";
import type { EmbeddedFile, InPlaceModel, InPlaceRepo } from "./model.js";
import {
  postgresFunctions,
  recordFunctions,
  serviceFunctions,
} from "./parts.js";

/**
 * THE IN-PLACE SCRIPT: the model of a sandbox (`model.ts`) as ONE idempotent bash script, the setup
 * script of the platform the sandbox runs on. Where a pod is a stage of resources a provider applies,
 * here the sandbox is the machine, there is no stack to declare into, and the script IS the runtime:
 * it clones the fleet's repositories, runs the Features' own `install.sh` with their options (embedded
 * in it, so it needs nothing beside itself), starts Postgres from the system's package archive and the
 * fleet's redis and object store (`parts.ts`), writes each repository's env file, installs its
 * dependencies from its lockfile and runs its lifecycle hooks.
 *
 * Idempotent by markers, never by timestamps: a step that is done leaves a file named for it (and for
 * the hash of its Feature's files and options) under the state folder, and the next run skips it, so
 * a second run touches nothing and the same text always renders to the same bytes.
 *
 * No step decides for the next: each repository is set up on its own from what is there (cloned, its
 * secrets set), one that is not ready is left for later, one that fails is named at the end, and the
 * script exits 0 unless a setup failed, so a platform whose session needs the script to pass still
 * starts it. What happened is left in a record under the state folder, which `hq status --brief` and
 * `hq doctor` read. A platform keeps a sandbox's files and not its processes, so `--start` starts the
 * services again and does nothing else.
 *
 * Pure: model in, text out.
 */

/** The platforms the verb knows where a setup script goes on; each is told, never written. */
export const SANDBOX_PLATFORMS = [
  "claude-code",
  "codex",
  "antigravity",
  "github-actions",
] as const;
export type SandboxPlatform = (typeof SANDBOX_PLATFORMS)[number];

const slug = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, "_");

const hashOf = (value: unknown): string =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 12);

/** A heredoc delimiter that no embedded file contains. */
function delimiterFor(files: readonly EmbeddedFile[]): string {
  let d = "HQ_EMBEDDED_FILE";
  while (files.some((f) => f.content.split("\n").includes(d))) d += "_X";
  return d;
}

/** The script's first words, for a fleet and for one repository on its own. */
const USAGE_LINES: readonly string[] = [
  "#   bash <this file> --start                                  start the services again",
  "#   bash <this file> --in <repository> <command>              run a command there, with its env file",
  "#   bash <this file> --up <repository> [--but <process>] [process ...]   start its Procfile's processes (all, all",
  "#                                                             but one, or the named)",
  "#   bash <this file> --down <repository> [process ...]        stop what --up started (all, or the named)",
];

const HQ_HEADER: readonly string[] = [
  "# The setup script of a sandbox that has no container runtime, rendered by `hq sandbox setup`",
  "# from the fleet and from each repository's own dev-container file. Run it as root (the",
  "# platform's setup script does), or with sudo; a second run changes nothing.",
  "#",
  "#   bash <this file> [<folder holding .hq/factory.yml>]     (default: the folder this file is in)",
  ...USAGE_LINES,
  "#",
  "# What it does: clones the repositories next to the HQ folder, installs the HQ's own command (pnpm hq),",
  "# links the siblings' skills and writes the pointer files of the folder above, runs the Features' install.sh",
  "# with their options, starts PostgreSQL from the system's package archive and the redis and object store the",
  "# repositories declare (a pod's images where a container runtime answers, else the same releases natively),",
  "# writes each repository's env file (mode 0600), installs its dependencies from its pnpm lockfile and runs its",
  "# postClone and provision hooks. A platform keeps a sandbox's files and not its processes, hence `--start`;",
  "# `--in` starts them too, so it is the way to run a repository's command (no env file is ever read by hand).",
  "# What happened is in <state>/last.json, with its log beside it. The env file holds the plain entries, the",
  "# secrets this environment holds, a value made once for each `env.minted` name and, as a pod's does, a token",
  "# for each credential of another host (`egress.proxy.secrets`): the platform's proxy holds that value.",
  "# A repository that is not cloned, or whose secrets this environment does not hold, is left for later",
  "# and the rest goes on: `hq status --brief` says what is left and what makes it. What it does not do:",
];

const aloneHeader = (devcontainer: string): readonly string[] => [
  `# Sets a cloud agent's sandbox up for this repository, from ${devcontainer}: rendered by`,
  "# `hq setup repo --script whole --write`, and again after an edit of that file. Run it as root (a platform's setup script",
  "# does), or with sudo; a second run changes nothing.",
  "#",
  "#   bash <this file>                                          set the sandbox up",
  ...USAGE_LINES,
  "#",
  "# What it does: runs the Features' install.sh, starts the services the file declares (PostgreSQL from the",
  "# system's package archive, redis and the object store from a container runtime where one answers, else",
  "# natively), writes the repository's env file (mode 0600, and never over one a person wrote), installs its",
  "# dependencies from its lockfile and runs its postClone and provision hooks. A platform keeps a sandbox's",
  "# files and not its processes, hence `--start`; `--in` starts the services too. What happened is in",
  "# <state>/last.json, with its log beside it. What it does not do:",
];

/** The first line of an env file the script writes: how it knows its own. */
const ENV_HEADER =
  "# Written by the in-place setup script of hq, and again whenever it changes. Do not edit it by hand.";

function envFunction(repo: InPlaceRepo, n: number): string[] {
  const out = [`env_${n}() {`];
  out.push(`  printf '%s\\n' ${q(ENV_HEADER)}`);
  for (const [name, value] of repo.env)
    out.push(`  printf '%s=%s\\n' ${q(name)} "$(sq ${q(value)})"`);
  for (const name of repo.secrets)
    out.push(`  printf '%s=%s\\n' ${q(name)} "$(sq "\${${name}}")"`);
  for (const s of repo.swapped)
    out.push(`  printf '%s=%s\\n' ${q(s.name)} "$(sq ${q(s.token)})"`);
  for (const name of repo.minted)
    out.push(
      `  printf '%s=%s\\n' ${q(name)} "$(sq "$(minted_value ${q(slug(repo.name))} ${q(name)})")"`,
    );
  for (const name of repo.optionalSecrets)
    out.push(
      `  if [ -n "\${${name}:-}" ]; then printf '%s=%s\\n' ${q(name)} "$(sq "\${${name}}")"; fi`,
    );
  for (const [name, db] of repo.postgresExports)
    out.push(`  printf '%s=%s\\n' ${q(name)} "$(sq "$(pg_url ${q(db)})")"`);
  for (const c of repo.computed)
    out.push(
      `  computed_env "$DIR_${n}" ${q(c.script)} ${q(c.exports.join(" "))}${c.pass.map((p) => ` ${q(p)}`).join("")} || return 1`,
    );
  for (const [name, value] of repo.serviceExports)
    out.push(`  printf '%s=%s\\n' ${q(name)} "$(sq ${q(value)})"`);
  for (const [name, secret] of repo.serviceMinted)
    out.push(
      `  printf '%s=%s\\n' ${q(name)} "$(sq "$(minted_value _services ${secret})")"`,
    );
  out.push("}");
  return out;
}

function hookCalls(
  repo: InPlaceRepo,
  n: number,
  which: "postClone" | "provision",
) {
  // A hook's text is a literal for bash to run later, so what looks like an expansion in it is meant.
  // Each call is a line of a repository's setup function: a fatal hook that fails ends it.
  return repo.hooks[which].flatMap((h) => [
    "  # shellcheck disable=SC2016",
    `  run_hook ${q(repo.name)} "$DIR_${n}" "$ENV_${n}" ${h.fatal} ${q(h.name)} ${q(h.run)} || return 1`,
  ]);
}

/** The fleet's part: the repositories cloned next to the HQ, and the HQ's own command. */
function addSiblings(
  model: InPlaceModel,
  add: (...lines: string[]) => void,
): void {
  add("# ---- the repositories ----");
  add(
    "clone_repo() { # name path url ref",
    '  local dir; dir="$(repo_dir "$2")"',
    '  if [ -d "$dir/.git" ]; then log "$1: already cloned"; return 0; fi',
    '  if [ -e "$dir" ]; then warn "$1: $dir is there and is not a git checkout: move it away, then run this script again"; return 0; fi',
    '  log "$1: clone"',
    '  as_dev mkdir -p "$(dirname "$dir")"',
    '  if ! as_dev env GIT_TERMINAL_PROMPT=0 git clone -- "$3" "$dir"; then warn "$1: the clone of $3 failed"; return 0; fi',
    '  if [ -n "$4" ]; then as_dev git -C "$dir" checkout "$4" --; fi',
    "}",
    "",
  );
  model.repos.forEach((r, n) => {
    add(
      `DIR_${n}="$(repo_dir ${q(r.path)})"`,
      `clone_repo ${q(r.name)} ${q(r.path)} ${q(r.url)} ${q(r.ref ?? "")}`,
    );
  });
  add("mark repositories", "");

  // The HQ's own command. Its pnpm is the one its package.json names (corepack reads it in the HQ's
  // folder), so the command runs there; what fails here is said, and `hq status --brief` says it again.
  add(
    "# ---- the HQ's own command: its dependencies, the siblings' skills linked, the pointer files of the folder above ----",
    "# A platform clones the selected repository shallow and without tags; the HQ's checks (`pnpm run verify`) read the history and the release tags.",
    "deepen_hq() {",
    '  if [ "$(as_dev git -C "$HQ_ROOT" rev-parse --is-shallow-repository)" = true ]; then',
    '    log "the HQ: fetch its history and tags"',
    '    as_dev env GIT_TERMINAL_PROMPT=0 git -C "$HQ_ROOT" fetch --unshallow --tags || warn "the HQ\'s history was not fetched: its checks that read the release tags fail until it is (git fetch --unshallow --tags)"',
    "  fi",
    "}",
    "setup_hq() {",
    "  deepen_hq",
    '  hq_cmd install --frozen-lockfile || { warn "pnpm install failed in $HQ_ROOT: pnpm hq is not usable until it succeeds"; return 0; }',
    '  hq_cmd hq skills sync || warn "the siblings\' skills were not linked (pnpm hq skills sync says why)"',
    '  hq_cmd hq sandbox pointers --dir "$(dirname "$HQ_ROOT")" || warn "the pointer files of $(dirname "$HQ_ROOT") were not written"',
    "}",
    "setup_hq",
    "mark hq",
    "",
  );
}

/** The script. */
export function renderSetupScript(model: InPlaceModel): string {
  const L: string[] = [];
  const add = (...lines: string[]): void => void L.push(...lines);

  add(
    "#!/usr/bin/env bash",
    ...(model.alone ? aloneHeader(model.alone) : HQ_HEADER),
    ...model.limits.map((l) => `#   - ${l.replace(/\n/g, " ")}`),
    "",
    "set -euo pipefail",
    "",
    'STATE_DIR="${HQ_SANDBOX_STATE:-/var/lib/hq-sandbox}"',
    'FEATURES_DIR=""',
    "",
    "log() { printf '==> %s\\n' \"$*\"; }",
    'warn() { WARNINGS+=("$*"); printf \'warning: %s\\n\' "$*" >&2; }',
    'die() { ERROR="$*"; printf \'error: %s\\n\' "$*" >&2; exit 1; }',
    "# A value as a single-quoted shell word, for the env files (they are sourced).",
    "sq() { printf \"'%s'\" \"${1//\\'/\\'\\\\\\'\\'}\"; }",
    "",
    'cleanup() { if [ -n "$FEATURES_DIR" ]; then rm -rf "$FEATURES_DIR"; fi; }',
    "",
  );
  add(...recordFunctions());
  add(
    "# ---- who runs it, and where the HQ is ----",
    'if [ "$(id -u)" != 0 ]; then',
    '  if [ -r "$0" ] && command -v sudo >/dev/null 2>&1; then exec sudo -E bash "$0" "$@"; fi',
    '  die "run this as root (a platform\'s setup script does), or with sudo"',
    "fi",
    'DEV_USER="${SUDO_USER:-root}"',
    "as_dev() {",
    '  if [ "$DEV_USER" = root ]; then "$@"; else runuser -u "$DEV_USER" -- "$@"; fi',
    "}",
    "MODE=full",
    'IN_REPO=""',
    'case "${1:-}" in',
    "  --start) MODE=start; shift ;;",
    "  --in)",
    '    [ "$#" -ge 3 ] || die "say which repository and what to run: bash $0 --in <repository> <command>"',
    '    MODE=run; IN_REPO="$2"; shift 2 ;;',
    "  --up)",
    '    [ "$#" -ge 2 ] || die "say which repository: bash $0 --up <repository> [process ...]"',
    '    MODE=up; IN_REPO="$2"; shift 2 ;;',
    "  --down)",
    '    [ "$#" -ge 2 ] || die "say which repository: bash $0 --down <repository> [process ...]"',
    '    MODE=down; IN_REPO="$2"; shift 2 ;;',
    "esac",
    "# With --in, --up and --down, every word that is left is theirs: the HQ is the folder this script is in.",
    'case "$MODE" in run | up | down) HQ_ROOT="${HQ_ROOT:-}" ;; *) HQ_ROOT="${1:-${HQ_ROOT:-}}" ;; esac',
    ...(model.alone
      ? [
          "# The repository is the folder above this script's own.",
          'if [ -z "$HQ_ROOT" ]; then HQ_ROOT="$(dirname "$0")/.."; fi',
        ]
      : [
          'if [ -z "$HQ_ROOT" ] && [ -f "$(dirname "$0")/factory.yml" ]; then HQ_ROOT="$(dirname "$0")/.."; fi',
          'if [ -z "$HQ_ROOT" ] && [ -f "$PWD/.hq/factory.yml" ]; then HQ_ROOT="$PWD"; fi',
          '[ -n "$HQ_ROOT" ] || die "say where the HQ folder is: bash $0 <folder holding .hq/factory.yml>, or set HQ_ROOT"',
        ]),
    '[ -d "$HQ_ROOT" ] || die "$HQ_ROOT is not a folder"',
    'HQ_ROOT="$(cd "$HQ_ROOT" && pwd -P)"',
    'repo_dir() { realpath -m "$HQ_ROOT/$1"; }',
    "# A long-running program, apart from this script: its own session, its output in its own log.",
    'spawn() { local out="$1"; shift; setsid nohup "$@" >> "$out" 2>&1 < /dev/null 9>&- & }',
    'mkdir -p "$STATE_DIR"',
    ...(model.alone
      ? []
      : [
          'hq_cmd() { (cd "$HQ_ROOT" && as_dev env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm "$@"); }',
        ]),
    "take_lock",
    "start_record",
    "",
    "# A value only a repository's own services share (`env.minted`, and the secrets of the sandbox's own",
    "# services): made at random once, kept (0600, in a 0700 folder) under the state folder, so a second run",
    "# writes the same one and a purged state makes a new one.",
    "minted_value() { # repo name",
    '  local dir="$STATE_DIR/minted/$1" f="$STATE_DIR/minted/$1/$2"',
    '  if [ ! -s "$f" ]; then',
    '    install -d -m 0700 "$dir"',
    "    (umask 077; head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\\n' > \"$f.tmp\") && mv -f \"$f.tmp\" \"$f\"",
    "  fi",
    '  cat "$f"',
    "}",
    "",
  );

  const pg = model.postgres;
  if (pg) add(...postgresFunctions(pg));
  const services = model.redis !== undefined || model.s3 !== undefined;
  if (services) add(...serviceFunctions(model));
  const starts = [
    ...(pg
      ? ["if command -v pg_lsclusters >/dev/null 2>&1; then setup_postgres; fi"]
      : []),
    ...(services ? ["start_services"] : []),
  ];
  const withEnv = model.repos.flatMap((r) =>
    r.envFile === undefined ? [] : [r.name],
  );
  add(
    "# ---- --start: the services again, and nothing else ----",
    'if [ "$MODE" = start ]; then',
    ...starts.map((l) => `  ${l}`),
    "  log 'services started'",
    "  exit 0",
    "fi",
    "",
    "# ---- what --up started: a pid file each, believed only while that very process runs ----",
    "# A snapshot keeps the files and not the processes, so a pid can be another program's by now: the process",
    "# carries its own name in its environment, and nothing else is taken for it or stopped.",
    "proc_pid() { # id: prints the pid while the process runs",
    '  local pid file="$STATE_DIR/procs/$1.pid"',
    '  [ -s "$file" ] || return 1',
    '  pid="$(cat "$file")"',
    '  [ -r "/proc/$pid/environ" ] && tr \'\\0\' \'\\n\' < "/proc/$pid/environ" 2>/dev/null | grep -xF "HQ_SANDBOX_PROC=$1" >/dev/null || return 1',
    "  printf '%s' \"$pid\"",
    "}",
    "running_procs() { # dir: the names of its processes that run",
    "  local file id",
    '  for file in "$STATE_DIR/procs/${1##*/}"-*.pid; do',
    '    [ -e "$file" ] || continue',
    '    id="$(basename "$file" .pid)"',
    '    if proc_pid "$id" >/dev/null; then printf \'%s\\n\' "${id#"${1##*/}"-}"; fi',
    "  done",
    "}",
    "down_repo() { # path [process ...]",
    "  local dir name id pid names=()",
    '  dir="$(repo_dir "$1")"; shift',
    '  if [ "$#" = 0 ]; then mapfile -t names < <(running_procs "$dir"); set -- "${names[@]}"; fi',
    '  if [ "$#" = 0 ]; then log "nothing that --up started is running"; return 0; fi',
    '  for name in "$@"; do',
    '    id="${dir##*/}-$name"',
    '    if ! pid="$(proc_pid "$id")"; then log "$name: not running"; continue; fi',
    "    # It leads its own process group (setsid): the whole group is asked to end, then made to.",
    '    kill -TERM -- "-$pid" 2>/dev/null || true',
    '    for _ in $(seq 1 50); do kill -0 -- "-$pid" 2>/dev/null || break; sleep 0.1; done',
    '    kill -KILL -- "-$pid" 2>/dev/null || true',
    '    rm -f "$STATE_DIR/procs/$id.pid"',
    '    log "$name: stopped"',
    "  done",
    "}",
    "# A test lane that reuses a running server would test the one --up started, on the environment's own database.",
    "warn_of_procs() { # dir command ...",
    '  local running; running="$(running_procs "$1" | paste -sd " " -)"; shift',
    '  if [ -z "$running" ]; then return 0; fi',
    '  case "$*" in *test* | *e2e* | *verify*) warn "$IN_REPO: --up has these running: $running. A test lane that starts its own server meets them (the same ports, the same database). To stop them: bash $0 --down $IN_REPO" ;; esac',
    "}",
    "# ---- --in: a repository's command with its env file, as a pod's shell has it ----",
    "in_repo() { # path env-file command ...",
    '  local dir; dir="$(repo_dir "$1")"',
    '  local file="$dir/$2"; shift 2',
    '  [ -f "$file" ] || die "$file is not written yet: run this script with no arguments first"',
    '  warn_of_procs "$dir" "$@"',
    "  # shellcheck disable=SC2016",
    '  as_dev bash -c \'cd "$1" && set -a && . "$2" && set +a && shift 2 && exec "$@"\' in "$dir" "$file" "$@"',
    "}",
    "# ---- --up: a repository's long-running processes, as a pod's windows run them ----",
    "up_repo() { # path env-file procfile [--but process] [process ...]",
    "  local dir file list name cmd id pid log but=' ' names=() as=()",
    '  dir="$(repo_dir "$1")"; file="$dir/$2"; list="$dir/$3"; shift 3',
    '  while [ "${1:-}" = --but ]; do [ "$#" -ge 2 ] || die "--but names a process"; but="$but$2 "; shift 2; done',
    '  [ -f "$file" ] || die "$file is not written yet: run this script with no arguments first"',
    '  [ -f "$list" ] || die "$list is not there"',
    '  if [ "$#" = 0 ]; then mapfile -t names < <(sed -n \'s/^\\([A-Za-z0-9_-]*\\):.*/\\1/p\' "$list"); set -- "${names[@]}"; fi',
    '  if [ "$DEV_USER" != root ]; then as=(runuser -u "$DEV_USER" --); fi',
    '  mkdir -p "$STATE_DIR/procs"',
    '  for name in "$@"; do',
    '    case "$but" in *" $name "*) printf \'==> %s: not started (name it to start it)\\n\' "$name"; continue ;; esac',
    '    cmd="$(sed -n "s/^$name: *//p" "$list" | head -n 1)"',
    '    [ -n "$cmd" ] || die "$list has no process $name"',
    '    id="${dir##*/}-$name"; pid="$STATE_DIR/procs/$id.pid"; log="$STATE_DIR/procs/$id.log"',
    '    if proc_pid "$id" >/dev/null; then printf \'==> %s: already running (its log is %s)\\n\' "$name" "$log"; continue; fi',
    '    (umask 077; : > "$log")',
    "    # shellcheck disable=SC2016",
    '    spawn "$log" env "HQ_SANDBOX_PROC=$id" "${as[@]}" bash -c \'cd "$1" && set -a && . "$2" && set +a && exec bash -c "$3"\' up "$dir" "$file" "$cmd"',
    '    echo "$!" > "$pid"',
    "    # It carries its name only once it runs: wait for that, so that a second --up finds it.",
    '    for _ in $(seq 1 50); do if proc_pid "$id" >/dev/null || ! kill -0 "$!" 2>/dev/null; then break; fi; sleep 0.1; done',
    '    printf \'==> %s: started (its log is %s)\\n\' "$name" "$log"',
    "  done",
    "}",
    'if [ "$MODE" = down ]; then',
    '  case "$IN_REPO" in',
    ...model.repos.flatMap((r) =>
      r.envFile === undefined
        ? []
        : [`    ${q(r.name)}) down_repo ${q(r.path)} "$@" ;;`],
    ),
    `    *) die "no repository of that name has an env file (${withEnv.join(", ")})" ;;`,
    "  esac",
    "  exit",
    "fi",
    'if [ "$MODE" = run ] || [ "$MODE" = up ]; then',
    ...(starts.length > 0
      ? ["  {", ...starts.map((l) => `    ${l}`), "  } >&2"]
      : []),
    "  # The services are up: what runs from here on may take as long as it likes.",
    "  release_lock",
    '  case "$MODE:$IN_REPO" in',
    ...model.repos.flatMap((r) =>
      r.envFile === undefined
        ? []
        : [
            `    ${q(`run:${r.name}`)}) in_repo ${q(r.path)} ${q(r.envFile)} "$@" ;;`,
            `    ${q(`up:${r.name}`)}) up_repo ${q(r.path)} ${q(r.envFile)} ${q(r.procfile ?? "Procfile.dev")} "$@" ;;`,
          ],
    ),
    `    *) die "no repository of that name has an env file (${withEnv.join(", ")})" ;;`,
    "  esac",
    "  exit",
    "fi",
    "",
  );

  add(
    model.alone
      ? "# ---- what is left for later and what failed: said at the end ----"
      : "# ---- what is left for later and what failed: said at the end, and `hq status --brief` says it again ----",
    "LATER=()",
    "FAILED=()",
    'later() { LATER+=("$1"); note "$1" left "$2"; log "$1: left for later, $2"; }',
    "# Whether a repository can be set up now: cloned, and every secret its env file names set in this",
    "# environment (read by name, never written anywhere else). Else it is left for later, and 1.",
    "ready() { # name dir [secret-name ...]",
    '  local name="$1" dir="$2"; shift 2',
    `  if [ ! -d "$dir/.git" ]; then later "$name" "${model.alone ? "this is not a git checkout" : "not cloned: add it to the session (or select every repository of the fleet), then run this script again"}"; return 1; fi`,
    "  local missing=() s",
    '  for s in "$@"; do if [ -z "${!s:-}" ]; then missing+=("$s"); fi; done',
    '  if [ "${#missing[@]}" -gt 0 ]; then later "$name" "these secrets are not set in this environment: ${missing[*]} (set them as the environment\'s own variables, never in a conversation, then run this script again)"; return 1; fi',
    "}",
    "",
  );

  // The prerequisites.
  add(
    "# ---- prerequisites ----",
    "to_install=()",
    'need() { if ! command -v "$1" >/dev/null 2>&1; then to_install+=("$2"); fi; }',
    "need git git",
    "need curl curl",
    "need jq jq",
    "need runuser util-linux",
    ...(model.alone
      ? []
      : [
          "# ssh-keygen: the HQ's own tests mint host keys with it.",
          "need ssh-keygen openssh-client",
        ]),
    "if [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then to_install+=(ca-certificates); fi",
  );
  for (const p of model.apt) add(`need ${q(p)} ${q(p)}`);
  if (model.postgres) {
    add("need pg_lsclusters postgresql", "need psql postgresql-client");
  }
  add(
    'if [ "${#to_install[@]}" -gt 0 ]; then',
    '  command -v apt-get >/dev/null 2>&1 || die "this sandbox needs ${to_install[*]} and has no apt-get: install them, then run this again"',
    "  export DEBIAN_FRONTEND=noninteractive",
    "  apt-get update -qq",
    '  apt-get install -y --no-install-recommends "${to_install[@]}"',
    "fi",
    "",
  );

  // Node and pnpm: the HQ's own command needs them on every fleet; the Features that install with
  // pnpm also need the pnpm the base image pins, activated through corepack.
  if (!model.alone)
    add(
      "# ---- Node and pnpm: the HQ's own command (pnpm hq), and the Features that install with pnpm ----",
      'command -v node >/dev/null 2>&1 || die "this script needs Node 18 or later (the HQ\'s own command runs on it) and this sandbox has none: install Node (corepack comes with it), then run this again"',
      'if [ "$(node -p \'Number(process.versions.node.split(".")[0])\')" -lt 18 ]; then die "Node 18 or later is needed, this sandbox has $(node --version)"; fi',
      "if ! command -v pnpm >/dev/null 2>&1; then",
      '  command -v corepack >/dev/null 2>&1 || die "pnpm is needed and this sandbox has none, and no corepack (it comes with Node) to get it: install pnpm, then run this again"',
      "  corepack enable --install-directory /usr/local/bin pnpm",
      "fi",
    );
  if (model.node)
    add(
      `PNPM_VERSION=${q(model.pnpm)}`,
      "# The Features install with the pnpm the base image pins (their flags are that version's), so a",
      "# pnpm of another version is not used: the pinned one is activated through corepack.",
      'have_pnpm="$(COREPACK_ENABLE_NETWORK=0 pnpm --version 2>/dev/null || true)"',
      'if [ "$have_pnpm" != "$PNPM_VERSION" ]; then',
      '  command -v corepack >/dev/null 2>&1 || die "pnpm $PNPM_VERSION is needed and this sandbox has ${have_pnpm:-none}, and no corepack (it comes with Node) to get it: install pnpm $PNPM_VERSION, then run this again"',
      '  log "pnpm $PNPM_VERSION, through corepack"',
      '  corepack prepare "pnpm@$PNPM_VERSION" --activate',
      '  have_pnpm="$(COREPACK_ENABLE_NETWORK=0 pnpm --version 2>/dev/null || true)"',
      '  [ "$have_pnpm" = "$PNPM_VERSION" ] || die "pnpm is ${have_pnpm:-not working} after corepack activated $PNPM_VERSION"',
      "fi",
    );
  add("");

  // Clone.
  if (model.alone)
    model.repos.forEach((r, n) => {
      add(`DIR_${n}="$(repo_dir ${q(r.path)})"`, "");
    });
  else addSiblings(model, add);

  // Features.
  if (model.steps.length > 0) {
    const d = delimiterFor(model.files);
    add(
      "# ---- the Features: their own install.sh, from the folders embedded below ----",
      "unpack_features() {",
      '  if [ -n "$FEATURES_DIR" ]; then return 0; fi',
      '  FEATURES_DIR="$(mktemp -d)"',
    );
    const dirs = [
      ...new Set(
        model.files.map((f) => f.path.split("/").slice(0, -1).join("/")),
      ),
    ].filter((x) => x !== "");
    for (const dir of dirs) add(`  mkdir -p "$FEATURES_DIR/${dir}"`);
    for (const f of model.files) {
      add(
        `  cat > "$FEATURES_DIR/${f.path}" <<'${d}'`,
        f.content.endsWith("\n") ? f.content.slice(0, -1) : f.content,
        d,
      );
    }
    add(
      "}",
      "install_feature() { # name hash [option=value ...]",
      '  local name="$1" hash="$2"; shift 2',
      '  local marker="$STATE_DIR/feature-$name-$hash"',
      '  if [ -e "$marker" ]; then log "feature $name: already installed"; return 0; fi',
      '  log "feature $name"',
      "  unpack_features",
      '  FEATURE_USER="$DEV_USER" bash "$FEATURES_DIR/install-feature.sh" "$FEATURES_DIR/src/$name" "$@"',
      '  : > "$marker"',
      "}",
    );
    for (const s of model.steps)
      add(`install_feature ${[s.name, s.hash, ...s.words].map(q).join(" ")}`);
    add("mark features", "");
  }
  for (const s of model.skipped)
    add(`log ${q(`feature ${s.feature}: skipped, ${s.why}`)}`);
  if (model.skipped.length > 0) add("");

  // The services.
  if (pg || services)
    add(
      "# ---- PostgreSQL, redis and the object store ----",
      ...(pg ? ["setup_postgres"] : []),
      ...(services ? ["start_services"] : []),
      "mark services",
      "",
    );

  // Env files and hooks.
  add(
    "# ---- each repository's env file, then its hooks ----",
    "write_env() { # function file",
    ...(model.alone
      ? [
          "  # A file a person wrote is theirs: it is used as it is.",
          `  if [ -s "$2" ] && [ "$(head -n 1 "$2")" != ${q(ENV_HEADER)} ]; then log "$2 is not this script's: used as it is"; return 0; fi`,
        ]
      : []),
    '  local tmp; tmp="$(mktemp)"',
    '  "$1" > "$tmp" || { rm -f "$tmp"; return 1; }',
    '  if ! cmp -s "$tmp" "$2"; then',
    '    log "env file $2"',
    '    install -D -m 0600 -o "$DEV_USER" -g "$(id -gn "$DEV_USER")" "$tmp" "$2" || return 1',
    "  fi",
    '  rm -f "$tmp"',
    "}",
    "# `env.computed`, where the fleet grants it, as a pod's runner runs it: the repository's script in an",
    "# environment that holds only what the grant passes, and its NAME=value lines for its exports alone.",
    "computed_env() { # dir script exports [passed-name ...]",
    '  local dir="$1" script="$2" exports=" $3 " out line name seen=" " pass',
    '  local keep=("PATH=$PATH" "HOME=$HOME" LANG=C.UTF-8)',
    "  shift 3",
    '  for pass in "$@"; do if [ -n "${!pass:-}" ]; then keep+=("$pass=${!pass}"); fi; done',
    '  out="$(cd "$dir" && as_dev env -i "${keep[@]}" bash "$script")" || { WHY="its env.computed script $script failed"; return 1; }',
    "  while IFS= read -r line; do",
    "    case \"$line\" in '' | '#'*) continue ;; esac",
    '    name="${line%%=*}"',
    '    case "$exports" in *" $name "*) ;; *) WHY="$script printed $name, which is not in its exports"; return 1 ;; esac',
    '    seen="$seen$name "',
    '    printf \'%s=%s\\n\' "$name" "$(sq "${line#*=}")"',
    '  done <<< "$out"',
    '  for name in $exports; do case "$seen" in *" $name "*) ;; *) WHY="$script did not print $name"; return 1 ;; esac; done',
    "}",
    "run_hook() { # repo dir envfile fatal name command",
    '  log "$1: $5"',
    "  # shellcheck disable=SC2016",
    '  if as_dev bash -c \'cd "$1" && set -a && . "$2" && set +a && exec bash -c "$3"\' hook "$2" "$3" "$6"; then return 0; fi',
    '  if [ "$4" = true ]; then WHY="the hook \'$5\' failed"; printf \'error: %s\\n\' "$1: $WHY" >&2; return 1; fi',
    "  warn \"$1: the hook '$5' failed (it is not fatal)\"",
    "}",
    "# The links at the top of a checkout that lead nowhere.",
    'dangling() { find "$1" -mindepth 1 -maxdepth 1 -xtype l 2>/dev/null | sort; }',
    "# A postClone hook that links into an image leaves a link that leads nowhere here: that is a failure.",
    "links_resolve() { # repo dir links-that-were-already-dangling",
    '  local new; new="$(comm -13 <(printf \'%s\\n\' "$3") <(dangling "$2") | sed \'/^$/d\')"',
    '  if [ -z "$new" ]; then return 0; fi',
    "  WHY=\"a postClone hook left a link that leads nowhere: ${new//$'\\n'/, }\"",
    "  printf 'error: %s\\n' \"$1: $WHY\" >&2",
    "  return 1",
    "}",
    "once() { # marker file, then the command: run it once, and only a success is kept",
    '  local marker="$1"; shift',
    '  if [ -e "$marker" ]; then return 0; fi',
    '  "$@" || return 1',
    '  : > "$marker"',
    "}",
    "# A marker of one checkout lives in its git folder, so a fresh clone does the step again.",
    'marker_of() { printf \'%s/hq-%s\' "$(as_dev git -C "$1" rev-parse --absolute-git-dir)" "$2"; }',
    "# A repository's dependencies, from its lockfile (a pod takes them from its image). A private git dependency",
    "# that names ssh is fetched over https, as the image build does.",
    "from_lockfile() { # dir command ...",
    '  local dir="$1" n="${GIT_CONFIG_COUNT:-0}"; shift',
    '  (cd "$dir" && as_dev env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=$((n + 2)) \\',
    '    "GIT_CONFIG_KEY_$n=url.https://github.com/.insteadOf" "GIT_CONFIG_VALUE_$n=git@github.com:" \\',
    '    "GIT_CONFIG_KEY_$((n + 1))=url.https://github.com/.insteadOf" "GIT_CONFIG_VALUE_$((n + 1))=ssh://git@github.com/" \\',
    '    "$@")',
    "}",
    "install_deps() { # repo dir",
    '  local dir="$2" lock="" out=node_modules tool sum marker cmd=()',
    "  for lock in pnpm-lock.yaml package-lock.json yarn.lock uv.lock ''; do",
    '    if [ -n "$lock" ] && [ -f "$dir/$lock" ]; then break; fi',
    "  done",
    '  case "$lock" in',
    "    pnpm-lock.yaml) cmd=(pnpm install --frozen-lockfile --config.confirmModulesPurge=false) ;;",
    "    package-lock.json) cmd=(npm ci --no-audit --no-fund) ;;",
    "    yarn.lock) cmd=(yarn install --immutable)",
    "      if grep -q '^# yarn lockfile v1' \"$dir/yarn.lock\"; then cmd=(yarn install --frozen-lockfile); fi ;;",
    "    uv.lock) cmd=(uv sync --frozen); out=.venv ;;",
    "    *) return 0 ;;",
    "  esac",
    '  if [ "$out" = node_modules ] && [ ! -f "$dir/package.json" ]; then return 0; fi',
    "  # A link into an image that is not here is not an install.",
    '  if [ -L "$dir/$out" ]; then',
    '    if [ -e "$dir/$out" ]; then return 0; fi',
    '    rm -f "$dir/$out"',
    "  fi",
    '  sum="$(cat "$dir/$lock" "$dir/package.json" 2>/dev/null | sha256sum | cut -c1-12)"',
    '  marker="$(marker_of "$dir" "dependencies-$sum")"',
    '  if [ -e "$marker" ] && [ -d "$dir/$out" ]; then return 0; fi',
    '  tool="${cmd[0]}"',
    '  if ! command -v "$tool" >/dev/null 2>&1; then',
    '    case "$tool" in',
    '      pnpm | yarn) if command -v corepack >/dev/null 2>&1; then corepack enable --install-directory /usr/local/bin "$tool"; fi ;;',
    "    esac",
    '    if ! command -v "$tool" >/dev/null 2>&1; then WHY="$lock needs $tool and this sandbox has none"; printf \'error: %s\\n\' "$1: $WHY" >&2; return 1; fi',
    "  fi",
    '  log "$1: dependencies, from its lockfile"',
    '  if ! from_lockfile "$dir" "${cmd[@]}"; then WHY="${cmd[*]} failed"; printf \'error: %s\\n\' "$1: $WHY" >&2; return 1; fi',
    '  : > "$marker"',
    "}",
    "",
  );
  // Each repository on its own: one that is not ready is left for later, one whose setup fails is
  // named at the end, and neither stops the next.
  model.repos.forEach((r, n) => {
    const ready = ["ready", q(r.name), `"$DIR_${n}"`, ...r.secrets.map(q)].join(
      " ",
    );
    if (r.envFile === undefined) {
      add(`if ${ready}; then note ${q(r.name)} cloned ''; fi`, "");
      return;
    }
    add(...envFunction(r, n));
    add(`ENV_${n}="$DIR_${n}/${r.envFile}"`);
    const post = hookCalls(r, n, "postClone");
    if (post.length > 0)
      add(
        `post_clone_${n}() {`,
        `  local before; before="$(dangling "$DIR_${n}")"`,
        ...post,
        `  links_resolve ${q(r.name)} "$DIR_${n}" "$before" || return 1`,
        "}",
      );
    add(
      `setup_${n}() {`,
      `  write_env env_${n} "$ENV_${n}" || { WHY="its env file was not written"; return 1; }`,
      `  install_deps ${q(r.name)} "$DIR_${n}" || return 1`,
      ...(post.length > 0
        ? [
            `  once "$(marker_of "$DIR_${n}" ${q(`postclone-${hashOf(r.hooks.postClone)}`)})" post_clone_${n} || return 1`,
          ]
        : []),
      ...hookCalls(r, n, "provision"),
      "}",
      `if ${ready}; then`,
      '  WHY=""',
      `  if setup_${n}; then note ${q(r.name)} ok ''; else FAILED+=(${q(r.name)}); note ${q(r.name)} failed "$WHY"; fi`,
      "fi",
      `mark ${q(slug(r.name))}`,
      "",
    );
  });
  add(
    `if [ "\${#LATER[@]}" -gt 0 ]; then log "left for later: \${LATER[*]}${model.alone ? "" : " (hq status --brief says what makes each)"}"; fi`,
    'if [ "${#FAILED[@]}" -gt 0 ]; then die "not set up: ${FAILED[*]} (read the log above, then run this script again)"; fi',
    "log 'done'",
    "",
  );
  return L.join("\n");
}

/** The limits, as the lines a person reads after the script is made. */
export function renderLimits(model: InPlaceModel): string[] {
  return [
    "This sandbox is set up in place, and so:",
    ...model.limits.map((l) => `  - ${l}`),
  ];
}

const SCRIPT_PATH = ".hq/sandbox-setup.sh";

/** The same script for one repository on its own (`setup repo`). */
export const STARTER_SCRIPT = ".devcontainer/sandbox-setup.sh";

/**
 * The environment file Antigravity's remote agents read from the repository they start in:
 * the setup script before the session, and a terminal for each repository's processes.
 */
export function antigravityEnvironment(
  model: InPlaceModel,
  script: string = SCRIPT_PATH,
): string {
  return `${JSON.stringify(
    {
      install: `bash ${script}`,
      terminals: model.repos
        .filter((r) => r.envFile !== undefined)
        .map((r) => ({
          name: r.name,
          // The process of the default port is the app's own server. A test lane starts it itself and would take one
          // that is up already for its own, so the agent starts it, by name, when it wants it.
          command: `bash ${script} --up ${r.name}${r.server ? ` --but ${r.server}` : ""}`,
        })),
    },
    null,
    2,
  )}\n`;
}

export const ANTIGRAVITY_FILE = ".agents/environment.json";

/** What the environment needs besides the script: its hosts and the values the platform holds for it. */
export interface PlatformNeeds {
  hosts: readonly { host: string }[];
  secrets: readonly {
    repo: string;
    name: string;
    hosts: readonly string[];
    headers: readonly string[];
  }[];
}

/** A comma-separated list on lines of a readable width. */
function wrapped(words: readonly string[], indent: string): string[] {
  const lines: string[] = [];
  for (const w of words) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + w.length + 2 <= 110)
      lines[lines.length - 1] = `${last} ${w},`;
    else lines.push(`${indent}${w},`);
  }
  if (lines.length > 0)
    lines[lines.length - 1] = lines.at(-1)!.replace(/,$/, "");
  return lines;
}

function hostLines(needs: PlatformNeeds | undefined, say: string): string[] {
  if (!needs || needs.hosts.length === 0) return [];
  return [
    `  ${say}`,
    ...wrapped(
      needs.hosts.map((h) => h.host),
      "    ",
    ),
  ];
}

/**
 * Where the script goes on a platform, in words. The platforms keep their settings in their own
 * place and the engine never writes it: this prints what to put there, and what each one runs the
 * script as and from where. Wording is hedged on what a platform decides (a product's settings move).
 */
export function platformGuidance(
  platform: SandboxPlatform,
  out?: string,
  needs?: PlatformNeeds,
): string[] {
  const file = out ?? SCRIPT_PATH;
  switch (platform) {
    case "claude-code":
      return [
        "Claude Code on the web: put it in the environment's setup script.",
        `  Save this script in the HQ repository (for example as ${file}), then set the environment's setup script to`,
        `    bash */${file} || true`,
        "  The platform runs a setup script as root, in the folder it clones the selected repositories into, before the",
        "  session starts; the script finds its HQ from its own path. A setup script that fails stops the session from",
        "  starting, hence `|| true`: what the script left for later, `hq status --brief` says again in the session.",
        "  A repository's credentials for other hosts (`egress.proxy.secrets`) are not variables: its env file holds a token and",
        "  Claude Code's own proxy swaps the real value in. Save each as the environment's network secret for its host",
        "  (`hq doctor` lists the host and the header; the agent asks for it with its credential form, never in the",
        "  conversation). A secret that has no host is the environment's own variable, set in the same place; this script reads it by name.",
        ...(needs && needs.secrets.length > 0
          ? [
              "  Network secrets to save (the host, the header its key goes in, the name in the env file):",
              ...needs.secrets.flatMap((x) =>
                x.hosts.map(
                  (h) =>
                    `    ${h}  ${x.headers.join(", ") || "Authorization: Bearer"}  ${x.name} (${x.repo})`,
                ),
              ),
            ]
          : []),
        ...hostLines(
          needs,
          "Hosts the environment's network access has to allow (compare them with its allowed list):",
        ),
        "  A session starts with the files of that snapshot and no processes: the HQ's SessionStart hook runs",
        `  \`bash ${file} --start\` (elsewhere, run it first).`,
      ];
    case "codex":
      return [
        "Codex cloud: the environment's Install script and Start skill (the hand-written setup and maintenance scripts are legacy).",
        `  Save this script in the HQ repository (for example as ${file}), select every repository of the fleet, and set`,
        `    Install script:  bash ./${file}`,
        `    Start skill:     bash ./${file} --start`,
        "  (run from the HQ repository's checkout). On the legacy flow, the install line is both the setup and the maintenance",
        "  script: a second run changes nothing.",
        "  There is no Docker daemon, so redis and the object store run natively; and no proxy that swaps a token for a",
        "  credential: a repository's credentials for other hosts (`egress.proxy.secrets`) stay tokens here, which those hosts",
        `  refuse${needs && needs.secrets.length > 0 ? ` (${needs.secrets.map((x) => x.name).join(", ")})` : ""}. Use Claude Code on the web or a pod for work that needs them.`,
        ...hostLines(
          needs,
          "Domains the environment's internet access has to allow:",
        ),
      ];
    case "antigravity":
      return [
        `Antigravity remote agents: commit ${ANTIGRAVITY_FILE} beside the script (\`--platform antigravity --out ${ANTIGRAVITY_FILE}\` writes it).`,
        `  It runs ${file} before the session and gives each repository's processes a terminal (\`--up\`), all but its server,`,
        "  which a test lane starts itself: `--up <repository> <process>` starts it, `--down` stops it.",
        "  Add every repository of the fleet to the project (they are under one GitHub owner), and set the project's",
        "  setup script to the same line. No proxy swaps a token for a credential there either.",
        ...hostLines(needs, "Hosts its network access has to allow:"),
      ];
    case "github-actions":
      return [
        "GitHub Actions: a step after the checkout of the HQ repository.",
        `  Save this script in the HQ repository (for example as ${file}), check out the fleet's other repositories`,
        "  next to it or let the script clone them, and add",
        `    - run: sudo -E bash ./${file} "$GITHUB_WORKSPACE"`,
        "  with the secrets the fleet reads in that step's `env:`. A runner is a fresh machine every time, so the script",
        "  runs in full each run (a cache of the tools folder is the only thing that shortens it). A runner has no proxy that",
        "  swaps a token for a credential: a repository's credentials for other hosts (`egress.proxy.secrets`) stay tokens.",
      ];
  }
}
