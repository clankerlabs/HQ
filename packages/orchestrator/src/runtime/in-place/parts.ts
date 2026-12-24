import { shellQuote as q } from "../../host/shell.js";
import {
  REDIS_REST_PORT,
  REDIS_URL,
  S3_ACCESS_KEY_ID,
  S3_PORT,
  S3_REGION,
} from "../../container/env.js";
import {
  REDIS_COMMAND,
  s3RootCredentialEnv,
  s3ServerScript,
} from "../../pod/build.js";
import type { InPlaceModel } from "./model.js";
import { servicePins } from "./pins.js";

/**
 * The parts of the setup script that are the same shape on every fleet (`render.ts` places them): the
 * record of a run, PostgreSQL, and the redis and object store a repository declares. The services are
 * the ones a pod runs, from the same constants: its images where a container runtime answers, else the
 * same releases natively.
 */

const REDIS_PORT = Number(new URL(REDIS_URL).port);

/** Compose reads `$` as an interpolation; a literal one is written twice. */
const literal = (s: string): string => s.replace(/\$/g, "$$$$");

/** The record of a run: what `hq status --brief` and `hq doctor` read, and the log beside it. */
export function recordFunctions(): string[] {
  return [
    "# ---- the record of this run: <state>/last.json and its log ----",
    "REPOS=()",
    "TIMES=()",
    "WARNINGS=()",
    'ERROR=""',
    'WHY=""',
    "LAST_MARK=0",
    'RUN_LOG=""',
    "TEES=()",
    "# A value as a JSON string.",
    "json_str() {",
    "  local s",
    "  s=\"$(printf '%s' \"$1\" | tr '\\000-\\037' ' ')\"",
    '  s="${s//\\\\/\\\\\\\\}"',
    '  s="${s//\\"/\\\\\\"}"',
    '  printf \'"%s"\' "$s"',
    "}",
    "json_list() { local IFS=,; printf '%s' \"$*\"; }",
    'note() { REPOS+=("{\\"name\\":$(json_str "$1"),\\"state\\":\\"$2\\",\\"why\\":$(json_str "$3")}"); }',
    'SCRIPT_SUM=""',
    "# A step has ended: the record says so while the run goes on, so a session that waits can tell how far it is.",
    'mark() { TIMES+=("$(json_str "$1"):$((SECONDS - LAST_MARK))"); LAST_MARK=$SECONDS; record running; }',
    "record() { # running | ok | failed",
    "  local warnings=() w",
    '  for w in "${WARNINGS[@]}"; do warnings+=("$(json_str "$w")"); done',
    '  printf \'{"version":1,"status":"%s","script":"%s","pid":%s,"error":%s,"started":"%s","updated":"%s","seconds":%s,"steps":{%s},"log":%s,"repos":[%s],"warnings":[%s]}\\n\' \\',
    '    "$1" "$SCRIPT_SUM" "$$" "$(json_str "$ERROR")" "$STARTED" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$SECONDS" "$(json_list "${TIMES[@]}")" \\',
    '    "$(json_str "$RUN_LOG")" "$(json_list "${REPOS[@]}")" "$(json_list "${warnings[@]}")" > "$STATE_DIR/last.json.tmp"',
    '  chmod 0644 "$STATE_DIR/last.json.tmp"',
    '  mv -f "$STATE_DIR/last.json.tmp" "$STATE_DIR/last.json"',
    "}",
    "# One run at a time: a session hook, a terminal for each repository and a person can all start this at once.",
    "take_lock() {",
    "  command -v flock >/dev/null 2>&1 || return 0",
    '  exec 9> "$STATE_DIR/lock"',
    "  if ! flock -n 9; then",
    "    printf '==> another run of this script is working: waiting for it\\n' >&2",
    "    flock -w 900 9 || die 'another run of this script held the lock for 15 minutes'",
    "  fi",
    "}",
    "# Unlocked outright: a program this run left behind (a database, a daemon) may still hold the file open.",
    "release_lock() { flock -u 9 2>/dev/null || true; }",
    "# However the script ends, the record says how, and the log is complete.",
    "on_exit() {",
    "  local code=$?",
    "  set +e",
    "  cleanup",
    '  if [ -z "$RUN_LOG" ]; then release_lock; return 0; fi',
    '  if [ "$code" = 0 ]; then record ok; else record failed; fi',
    "  release_lock",
    "  # Close the log's pipes and give it a moment to write the last lines.",
    "  exec >/dev/null 2>&1",
    "  local _ pid",
    "  for _ in $(seq 1 50); do",
    '    for pid in "${TEES[@]}"; do if kill -0 "$pid" 2>/dev/null; then sleep 0.1; continue 2; fi; done',
    "    break",
    "  done",
    "}",
    "start_record() {",
    "  trap on_exit EXIT",
    '  if [ "$MODE" != full ]; then return 0; fi',
    '  mkdir -p "$STATE_DIR/runs"',
    "  # Which text of this script ran: a session compares it with the file, and runs it again when it changed.",
    '  if [ -f "$0" ] && [ -r "$0" ]; then SCRIPT_SUM="$(sha256sum < "$0" | cut -c1-64)"; fi',
    '  STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
    "  # The newest ten logs are kept.",
    "  find \"$STATE_DIR/runs\" -name '*.log' | sort -r | tail -n +10 | xargs -r rm -f --",
    '  RUN_LOG="$STATE_DIR/runs/$(date -u +%Y%m%dT%H%M%SZ)-$$.log"',
    '  (umask 077; : > "$RUN_LOG")',
    '  chown "$DEV_USER" "$RUN_LOG"',
    "  record running",
    '  exec 2> >(tee -a "$RUN_LOG" >&2)',
    "  TEES+=($!)",
    '  exec > >(tee -a "$RUN_LOG")',
    "  TEES+=($!)",
    "}",
    "",
  ];
}

export function postgresFunctions(
  pg: NonNullable<InPlaceModel["postgres"]>,
): string[] {
  return [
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
    ...(pg.major !== undefined
      ? [
          `  [ "$major" = ${q(String(pg.major))} ] || die "postgres: ${pg.usedBy.join(", ")} asks for major ${pg.major} and this sandbox's package archive carries $major"`,
        ]
      : []),
    '  if [ "$port" != "$PG_PORT" ]; then',
    '    log "postgres: port $PG_PORT"',
    '    pg_conftool "$major" main set port "$PG_PORT"',
    '    if [ "$status" = online ]; then pg_ctlcluster "$major" main restart 9>&-; status=online; fi',
    "  fi",
    '  if [ "$status" != online ]; then',
    '    log "postgres: start"',
    '    pg_ctlcluster "$major" main start 9>&-',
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
    "",
  ];
}

/** The compose project of the services, as JSON (which Compose reads as YAML). */
export function composeProject(model: InPlaceModel): Record<string, unknown> {
  const services: Record<string, unknown> = {};
  const volumes: Record<string, unknown> = {};
  const always = { network_mode: "host", restart: "unless-stopped" };
  if (model.redis) {
    services.redis = {
      image: "${HQ_REDIS_IMAGE}",
      command: [...REDIS_COMMAND],
      volumes: ["redis-data:/data"],
      ...always,
    };
    volumes["redis-data"] = {};
    if (model.redis.restShim !== undefined)
      services["redis-rest"] = {
        image: "${HQ_REDIS_REST_IMAGE}",
        environment: {
          SRH_MODE: "env",
          SRH_CONNECTION_STRING: REDIS_URL,
          SRH_PORT: String(REDIS_REST_PORT),
          SRH_TOKEN: "${HQ_REDIS_REST_TOKEN}",
        },
        ...always,
      };
  }
  if (model.s3) {
    services.s3 = {
      image: "${HQ_S3_IMAGE}",
      entrypoint: ["/bin/sh", "-c", literal(s3ServerScript())],
      environment: s3RootCredentialEnv("${HQ_S3_SECRET}"),
      volumes: ["s3-data:/data"],
      ...always,
    };
    volumes["s3-data"] = {};
  }
  return { services, volumes };
}

/** Start the redis and the object store the fleet declares, and make the buckets. */
export function serviceFunctions(model: InPlaceModel): string[] {
  const rest = model.redis?.restShim;
  const wanted: [string, number][] = [
    ...(model.redis ? [["redis", REDIS_PORT] as [string, number]] : []),
    ...(rest !== undefined
      ? [["redis-rest", REDIS_REST_PORT] as [string, number]]
      : []),
    ...(model.s3 ? [["s3", S3_PORT] as [string, number]] : []),
  ];
  const L: string[] = [
    "# ---- redis and the object store: a pod's images where a container runtime answers, else natively ----",
    'SERVICES_DIR="$STATE_DIR/services"',
    'listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }',
    'wait_for() { local _; for _ in $(seq 1 60); do if listening "$1"; then return 0; fi; sleep 0.5; done; return 1; }',
    "apt_install() {",
    '  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$@" >/dev/null 2>&1 && return 0',
    '  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends "$@" >/dev/null',
    "}",
    "docker_answers() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }",
    "# A sandbox often has Docker installed and no daemon running: start it, without an init script.",
    "start_docker() {",
    "  docker_answers && return 0",
    "  command -v docker >/dev/null 2>&1 && command -v dockerd >/dev/null 2>&1 || return 1",
    '  log "docker: start the daemon"',
    '  spawn "$SERVICES_DIR/dockerd.log" dockerd',
    "  local pid=$! _",
    "  for _ in $(seq 1 30); do",
    "    if docker_answers; then return 0; fi",
    '    kill -0 "$pid" 2>/dev/null || break',
    "    sleep 1",
    "  done",
    '  log "docker: no daemon here ($SERVICES_DIR/dockerd.log)"',
    "  return 1",
    "}",
    model.alone
      ? "# The images and the release are the pod's, as the engine that rendered this pins them."
      : "# The images and the release are the pod's, asked of the engine when needed: one place pins them.",
    "read_pins() {",
    ...(model.alone
      ? servicePins().map(([name, value]) => `  ${name}=${q(value)}`)
      : [
          "  local pins",
          // Emptied first: a failed ask must leave nothing unset. The release is read only by `native_s3`.
          `  HQ_REDIS_IMAGE='' HQ_REDIS_REST_IMAGE='' HQ_S3_IMAGE=''${model.s3 ? " S3_VERSION='' S3_SUM_x86_64='' S3_SUM_arm64=''" : ""}`,
          '  if pins="$(hq_cmd --silent hq sandbox setup --pins)"; then eval "$pins"',
          "  else warn 'the engine did not say which images the services run (pnpm hq sandbox setup --pins)'; fi",
        ]),
    "}",
    "compose_up() { # service ...",
    '  [ -n "$HQ_REDIS_IMAGE" ] && docker compose version >/dev/null 2>&1 || return 1',
    "  cat > \"$SERVICES_DIR/compose.json\" <<'HQ_COMPOSE'",
    JSON.stringify(composeProject(model), null, 2),
    "HQ_COMPOSE",
    '  HQ_REDIS_IMAGE="$HQ_REDIS_IMAGE" HQ_REDIS_REST_IMAGE="$HQ_REDIS_REST_IMAGE" HQ_S3_IMAGE="$HQ_S3_IMAGE" \\',
    '    HQ_REDIS_REST_TOKEN="$REST_TOKEN" HQ_S3_SECRET="$S3_SECRET" docker compose -p hq-sandbox -f "$SERVICES_DIR/compose.json" up -d --quiet-pull --no-deps "$@"',
    "}",
  ];
  if (model.redis)
    L.push(
      "native_redis() {",
      "  command -v redis-server >/dev/null 2>&1 || apt_install redis-server || return 1",
      '  mkdir -p "$SERVICES_DIR/redis"',
      `  ${REDIS_COMMAND.map(q).join(" ")} --port ${REDIS_PORT} --daemonize yes --dir "$SERVICES_DIR/redis" --logfile "$SERVICES_DIR/redis.log" < /dev/null > /dev/null`,
      "}",
    );
  if (rest !== undefined)
    L.push(
      "native_redis_rest() {",
      "  cat > \"$SERVICES_DIR/redis-rest.mjs\" <<'HQ_REDIS_REST'",
      rest.replace(/\n$/, ""),
      "HQ_REDIS_REST",
      `  (export SRH_TOKEN="$REST_TOKEN" SRH_PORT=${REDIS_REST_PORT}; spawn "$SERVICES_DIR/redis-rest.log" node "$SERVICES_DIR/redis-rest.mjs")`,
      "}",
    );
  if (model.s3)
    L.push(
      "# The object store's own release binary, checked against the pinned SHA-256.",
      "native_s3() {",
      "  local arch sum tmp ok=0",
      '  case "$(uname -m)" in',
      '    x86_64) arch=x86_64; sum="$S3_SUM_x86_64" ;;',
      '    aarch64 | arm64) arch=arm64; sum="$S3_SUM_arm64" ;;',
      '    *) warn "s3: no release binary for $(uname -m)"; return 1 ;;',
      "  esac",
      '  [ -n "$sum" ] || { warn "s3: no pinned release to download"; return 1; }',
      '  local bin="$SERVICES_DIR/versitygw-$S3_VERSION"',
      '  if [ ! -x "$bin" ]; then',
      '    tmp="$(mktemp -d)"',
      '    { curl -fsSL -o "$tmp/release.tar.gz" "https://github.com/versity/versitygw/releases/download/v$S3_VERSION/versitygw_v${S3_VERSION}_Linux_$arch.tar.gz" &&',
      '      printf \'%s  %s\\n\' "$sum" "$tmp/release.tar.gz" | sha256sum -c --quiet - &&',
      '      tar -xzf "$tmp/release.tar.gz" -C "$tmp" --strip-components=1 &&',
      '      install -m 0755 "$tmp/versitygw" "$bin"; } || ok=1',
      '    rm -rf -- "$tmp"',
      '    if [ "$ok" != 0 ]; then warn "s3: the release binary was not downloaded from github.com"; return 1; fi',
      "  fi",
      '  mkdir -p "$SERVICES_DIR/s3-data"',
      `  (export ROOT_ACCESS_KEY_ID=${q(S3_ACCESS_KEY_ID)} ROOT_SECRET_ACCESS_KEY="$S3_SECRET"; spawn "$SERVICES_DIR/s3.log" "$bin" --port=127.0.0.1:${S3_PORT} --region=${q(S3_REGION)} posix "$SERVICES_DIR/s3-data")`,
      "}",
      "make_buckets() {",
      "  local bucket code",
      `  local buckets=(${model.s3.buckets.map(q).join(" ")})`,
      '  for bucket in "${buckets[@]}"; do',
      `    code="$(printf 'user = "%s:%s"\\n' ${q(S3_ACCESS_KEY_ID)} "$S3_SECRET" | curl -sS -K - --noproxy '*' --aws-sigv4 ${q(`aws:amz:${S3_REGION}:s3`)} -o /dev/null -w '%{http_code}' -X PUT "http://127.0.0.1:${S3_PORT}/$bucket" || true)"`,
      '    case "$code" in 200 | 409) ;; *) warn "s3: the bucket $bucket was not made (HTTP $code)" ;; esac',
      "  done",
      "}",
    );
  L.push(
    "start_services() {",
    "  local want=() name",
    '  mkdir -p "$SERVICES_DIR"',
    '  REST_TOKEN="$(minted_value _services redis-rest-token)"',
    '  S3_SECRET="$(minted_value _services s3-secret)"',
    "  read_pins",
    ...wanted.map(
      ([name, port]) => `  listening ${port} || want+=(${q(name)})`,
    ),
    "  # Each image on its own: one whose registry this sandbox refuses does not take the others with it.",
    '  if [ "${#want[@]}" -gt 0 ] && start_docker; then',
    '    for name in "${want[@]}"; do',
    '      if ! compose_up "$name"; then log "$name: its image was not started, so it runs natively"; continue; fi',
    '      case "$name" in',
    ...wanted.map(
      ([name, port]) => `        ${name}) wait_for ${port} || true ;;`,
    ),
    "      esac",
    "    done",
    "  fi",
    ...wanted.map(
      ([name, port]) =>
        `  listening ${port} || native_${name.replace("-", "_")} || true`,
    ),
    ...wanted.map(
      ([name, port]) =>
        `  wait_for ${port} || warn "${name} did not start on port ${port} (its log is in $SERVICES_DIR)"`,
    ),
    ...(model.s3 ? [`  if listening ${S3_PORT}; then make_buckets; fi`] : []),
    "}",
    "",
  );
  return L;
}
