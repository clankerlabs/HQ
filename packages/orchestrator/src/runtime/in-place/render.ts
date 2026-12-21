import * as crypto from "node:crypto";
import { shellQuote as q } from "../../host/shell.js";
import type { EmbeddedFile, InPlaceModel, InPlaceRepo } from "./model.js";

/**
 * THE IN-PLACE SCRIPT: the model of a sandbox (`model.ts`) as ONE idempotent bash script, the setup
 * script of the platform the sandbox runs on. Where a pod is a stage of resources a provider applies,
 * here the sandbox is the machine, there is no stack to declare into, and the script IS the runtime:
 * it clones the fleet's repositories, runs the Features' own `install.sh` with their options (embedded
 * in it, so it needs nothing beside itself), starts Postgres from the system's package archive, writes each
 * repository's env file and runs its lifecycle hooks.
 *
 * Idempotent by markers, never by timestamps: a step that is done leaves a file named for it (and for
 * the hash of its Feature's files and options) under the state folder, and the next run skips it, so
 * a second run touches nothing and the same text always renders to the same bytes.
 *
 * No step decides for the next: each repository is set up on its own from what is there (cloned, its
 * secrets set), one that is not ready is left for later, one that fails is named at the end, and the
 * script exits 0 unless a setup failed, so a platform whose session needs the script to pass still
 * starts it. What was left is read again, from the disk and the environment, by `hq status --brief`.
 *
 * Pure: model in, text out.
 */

/** The platforms the verb knows where a setup script goes on; each is told, never written. */
export const SANDBOX_PLATFORMS = [
  "claude-code",
  "codex",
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

function envFunction(repo: InPlaceRepo, n: number): string[] {
  const out = [`env_${n}() {`];
  out.push(
    `  printf '%s\\n' '# Written by the in-place setup script of hq, and again whenever it changes. Do not edit it by hand.'`,
  );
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

/** The script. */
export function renderSetupScript(model: InPlaceModel): string {
  const L: string[] = [];
  const add = (...lines: string[]): void => void L.push(...lines);

  add(
    "#!/usr/bin/env bash",
    "# The setup script of a sandbox that has no container runtime, rendered by `hq sandbox setup`",
    "# from the fleet and from each repository's own dev-container file. Run it as root (the",
    "# platform's setup script does), or with sudo; a second run changes nothing.",
    "#",
    "#   bash <this file> [<folder holding .hq/factory.yml>]     (default: the folder this file is in)",
    "#",
    "# What it does: clones the repositories next to the HQ folder, installs the HQ's own command (pnpm hq),",
    "# links the siblings' skills and writes the pointer files of the folder above, runs the Features' install.sh",
    "# with their options, starts PostgreSQL from the system's package archive, writes each repository's env",
    "# file (mode 0600) and runs its postClone and provision hooks. The env file holds the plain entries, the",
    "# secrets this environment holds, a value made once for each `env.minted` name and, as a pod's does, a token",
    "# for each credential of another host (`egress.proxy.secrets`): the platform's proxy holds that value.",
    "# A repository that is not cloned, or whose secrets this environment does not hold, is left for later",
    "# and the rest goes on: `hq status --brief` says what is left and what makes it. What it does not do:",
    ...model.limits.map((l) => `#   - ${l.replace(/\n/g, " ")}`),
    "",
    "set -euo pipefail",
    "",
    'STATE_DIR="${HQ_SANDBOX_STATE:-/var/lib/hq-sandbox}"',
    'FEATURES_DIR=""',
    "",
    "log() { printf '==> %s\\n' \"$*\"; }",
    "warn() { printf 'warning: %s\\n' \"$*\" >&2; }",
    "die() { printf 'error: %s\\n' \"$*\" >&2; exit 1; }",
    "# A value as a single-quoted shell word, for the env files (they are sourced).",
    "sq() { printf \"'%s'\" \"${1//\\'/\\'\\\\\\'\\'}\"; }",
    "",
    'cleanup() { if [ -n "$FEATURES_DIR" ]; then rm -rf "$FEATURES_DIR"; fi; }',
    "trap cleanup EXIT",
    "",
    "# ---- who runs it, and where the HQ is ----",
    'if [ "$(id -u)" != 0 ]; then',
    '  if [ -r "$0" ] && command -v sudo >/dev/null 2>&1; then exec sudo -E bash "$0" "$@"; fi',
    '  die "run this as root (a platform\'s setup script does), or with sudo"',
    "fi",
    'DEV_USER="${SUDO_USER:-root}"',
    "as_dev() {",
    '  if [ "$DEV_USER" = root ]; then "$@"; else runuser -u "$DEV_USER" -- "$@"; fi',
    "}",
    'HQ_ROOT="${1:-${HQ_ROOT:-}}"',
    'if [ -z "$HQ_ROOT" ] && [ -f "$(dirname "$0")/factory.yml" ]; then HQ_ROOT="$(dirname "$0")/.."; fi',
    'if [ -z "$HQ_ROOT" ] && [ -f "$PWD/.hq/factory.yml" ]; then HQ_ROOT="$PWD"; fi',
    '[ -n "$HQ_ROOT" ] || die "say where the HQ folder is: bash $0 <folder holding .hq/factory.yml>, or set HQ_ROOT"',
    '[ -d "$HQ_ROOT" ] || die "$HQ_ROOT is not a folder"',
    'HQ_ROOT="$(cd "$HQ_ROOT" && pwd -P)"',
    'repo_dir() { realpath -m "$HQ_ROOT/$1"; }',
    "",
  );

  add(
    "# ---- what is left for later and what failed: said at the end, and `hq status --brief` says it again ----",
    "LATER=()",
    "FAILED=()",
    'later() { LATER+=("$1"); log "$1: left for later, $2"; }',
    "# Whether a repository can be set up now: cloned, and every secret its env file names set in this",
    "# environment (read by name, never written anywhere else). Else it is left for later, and 1.",
    "ready() { # name dir [secret-name ...]",
    '  local name="$1" dir="$2"; shift 2',
    '  if [ ! -d "$dir/.git" ]; then later "$name" "not cloned: add it to the session (or select every repository of the fleet), then run this script again"; return 1; fi',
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
    "# ssh-keygen: the HQ's own tests mint host keys with it.",
    "need ssh-keygen openssh-client",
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
    'mkdir -p "$STATE_DIR"',
    "",
  );

  // Node and pnpm: the HQ's own command needs them on every fleet; the Features that install with
  // pnpm also need the pnpm the base image pins, activated through corepack.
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
  add("");

  // The HQ's own command. Its pnpm is the one its package.json names (corepack reads it in the HQ's
  // folder), so the command runs there; what fails here is said, and `hq status --brief` says it again.
  add(
    "# ---- the HQ's own command: its dependencies, the siblings' skills linked, the pointer files of the folder above ----",
    'hq_cmd() { (cd "$HQ_ROOT" && as_dev env COREPACK_ENABLE_DOWNLOAD_PROMPT=0 pnpm "$@"); }',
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
    "",
  );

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
    add("");
  }
  for (const s of model.skipped)
    add(`log ${q(`feature ${s.feature}: skipped, ${s.why}`)}`);
  if (model.skipped.length > 0) add("");

  // Postgres.
  const pg = model.postgres;
  if (pg) {
    add(
      "# ---- PostgreSQL from the system's package archive, started natively ----",
      'PG_ROLE="${FACTORY_PG_ROLE:-factory}"',
      'PG_PASSWORD="${FACTORY_PG_PASSWORD:-factory}"',
      `PG_PORT=${pg.port}`,
      'case "$PG_ROLE$PG_PASSWORD" in *[!A-Za-z0-9_]*) die "FACTORY_PG_ROLE and FACTORY_PG_PASSWORD are letters, digits and underscores" ;; esac',
      'pg_url() { printf \'postgresql://%s:%s@localhost:%s/%s\' "$PG_ROLE" "$PG_PASSWORD" "$PG_PORT" "$1"; }',
      'pg_sql() { runuser -u postgres -- psql -p "$PG_PORT" -tAqX "$@"; }',
      "# Whether a query answers 1 (a role or a database is there).",
      'pg_has() { [ "$(pg_sql -c "$1")" = 1 ]; }',
      "setup_postgres() {",
      "  local major port status",
      "  read -r major port status < <(pg_lsclusters -h | awk '$2 == \"main\" { print $1, $3, $4; exit }')",
      '  [ -n "${major:-}" ] || die "postgres: the system made no cluster named main"',
    );
    if (pg.major !== undefined)
      add(
        `  [ "$major" = ${q(String(pg.major))} ] || die "postgres: ${pg.usedBy.join(", ")} asks for major ${pg.major} and this sandbox's package archive carries $major"`,
      );
    add(
      '  if [ "$port" != "$PG_PORT" ]; then',
      '    log "postgres: port $PG_PORT"',
      '    pg_conftool "$major" main set port "$PG_PORT"',
      '    if [ "$status" = online ]; then pg_ctlcluster "$major" main restart; status=online; fi',
      "  fi",
      '  if [ "$status" != online ]; then',
      '    log "postgres: start"',
      '    pg_ctlcluster "$major" main start',
      "  fi",
      "  for _ in $(seq 1 30); do",
      '    if pg_isready -q -h localhost -p "$PG_PORT"; then break; fi',
      "    sleep 1",
      "  done",
      '  pg_isready -q -h localhost -p "$PG_PORT" || die "postgres: the cluster did not come up on port $PG_PORT"',
      "  if ! pg_has \"SELECT 1 FROM pg_roles WHERE rolname='$PG_ROLE'\"; then",
      '    printf "CREATE ROLE %s WITH LOGIN PASSWORD \'%s\' CREATEDB;\\n" "$PG_ROLE" "$PG_PASSWORD" | pg_sql >/dev/null',
      "  fi",
      "  # The role may predate this run: its password is always the one the env file carries.",
      '  printf "ALTER ROLE %s WITH LOGIN PASSWORD \'%s\' CREATEDB;\\n" "$PG_ROLE" "$PG_PASSWORD" | pg_sql >/dev/null',
      "  local db",
      `  for db in ${pg.databases.map(q).join(" ")}; do`,
      "    if ! pg_has \"SELECT 1 FROM pg_database WHERE datname='$db'\"; then",
      '      pg_sql -c "CREATE DATABASE \\"$db\\" OWNER $PG_ROLE;" >/dev/null',
      "    fi",
      "  done",
      "}",
      "setup_postgres",
      "",
    );
  }

  // Env files and hooks.
  add(
    "# ---- each repository's env file, then its hooks ----",
    "write_env() { # function file",
    '  local tmp; tmp="$(mktemp)"',
    '  "$1" > "$tmp"',
    '  if ! cmp -s "$tmp" "$2"; then',
    '    log "env file $2"',
    '    install -D -m 0600 -o "$DEV_USER" -g "$(id -gn "$DEV_USER")" "$tmp" "$2" || return 1',
    "  fi",
    '  rm -f "$tmp"',
    "}",
    "run_hook() { # repo dir envfile fatal name command",
    '  log "$1: $5"',
    "  # shellcheck disable=SC2016",
    '  if as_dev bash -c \'cd "$1" && set -a && . "$2" && set +a && exec bash -c "$3"\' hook "$2" "$3" "$6"; then return 0; fi',
    "  if [ \"$4\" = true ]; then printf 'error: %s\\n' \"$1: the hook '$5' failed\" >&2; return 1; fi",
    "  warn \"$1: the hook '$5' failed (it is not fatal)\"",
    "}",
    "# A value only a repository's own services share (`env.minted`): made at random once, kept (0600, in a",
    "# 0700 folder) under the state folder, so a second run writes the same one and a purged state makes a new one.",
    "minted_value() { # repo name",
    '  local dir="$STATE_DIR/minted/$1" f="$STATE_DIR/minted/$1/$2"',
    '  if [ ! -s "$f" ]; then',
    '    install -d -m 0700 "$dir"',
    "    (umask 077; head -c 24 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\\n' > \"$f.tmp\") && mv -f \"$f.tmp\" \"$f\"",
    "  fi",
    '  cat "$f"',
    "}",
    "once() { # marker name, then the command: run it once, and only a success is kept",
    '  local marker="$STATE_DIR/$1"; shift',
    '  if [ -e "$marker" ]; then return 0; fi',
    '  "$@" || return 1',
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
      add(`${ready} || :`, "");
      return;
    }
    add(...envFunction(r, n));
    add(`ENV_${n}="$DIR_${n}/${r.envFile}"`);
    const post = hookCalls(r, n, "postClone");
    if (post.length > 0) add(`post_clone_${n}() {`, ...post, "}");
    add(
      `setup_${n}() {`,
      `  write_env env_${n} "$ENV_${n}" || return 1`,
      ...(post.length > 0
        ? [
            `  once ${q(`postclone-${slug(r.name)}-${hashOf(r.hooks.postClone)}`)} post_clone_${n} || return 1`,
          ]
        : []),
      ...hookCalls(r, n, "provision"),
      "}",
      `if ${ready} && ! setup_${n}; then FAILED+=(${q(r.name)}); fi`,
      "",
    );
  });
  add(
    'if [ "${#LATER[@]}" -gt 0 ]; then log "left for later: ${LATER[*]} (hq status --brief says what makes each)"; fi',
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

/**
 * Where the script goes on a platform, in words. The platforms keep their settings in their own
 * place and the engine never writes it: this prints what to put there, and what each one runs the
 * script as and from where. Wording is hedged on what a platform decides (a product's settings move).
 */
export function platformGuidance(
  platform: SandboxPlatform,
  out?: string,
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
        "  (`hq status --brief` lists the host and the header; the agent asks for it with its credential form, never in the",
        "  conversation). A secret that has no host is the environment's own variable, set in the same place; this script reads it by name.",
      ];
    case "codex":
      return [
        "Codex cloud: put it in the environment's setup script.",
        `  Save this script in the HQ repository (for example as ${file}) and set the environment's setup script to`,
        `    bash ./${file}`,
        "  (run from the HQ repository's checkout). Codex re-runs a separate maintenance script on a cached container: the same",
        "  command is right there, because a second run changes nothing.",
        "  The environment's secrets are available to the setup script; this script reads the ones the fleet names. Codex has no",
        "  proxy that swaps a token for a credential: a repository's credentials for other hosts (`egress.proxy.secrets`) stay",
        "  tokens here, and its calls to those hosts are refused by the host until the platform offers one.",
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
