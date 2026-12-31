import { FRONT_LABEL, TRAEFIK_CONTAINER } from "../container/front-network.ts";
import { sharedMasker } from "../providers/secrets/mask.ts";
import { usernsProbe } from "../runtime/compose/engine.ts";
import type { ContainerEngineId, HostSpec } from "../schema/host.ts";
import type { HostEngineDeps } from "./deps.ts";
import { HOST_FIREWALL_TABLE, HOST_FIREWALL_UNIT } from "./host-firewall.ts";
import { withHostShell } from "./host-shell.ts";

/** The read-only report of `host diagnostics`; the one line that differs by engine is the user-id remapping. */
const hostDiagnosticsScript = (engine: ContainerEngineId | undefined): string =>
  [
    "# orchestrator host diagnostics: read-only; no service changes",
    "set -uo pipefail",
    "echo 'Log window: last 24 hours; filtered output; sensitive fields redacted'",
    // What the host exposes: the kernel knobs the converge pins, every TCP
    // listener bound to a public address (the Hetzner firewall is not visible
    // from the box, so this is the list an operator checks the rules against),
    // and whether the tailnet is up. Addresses only, never a credential.
    "echo '--- host surface ---'",
    'echo "mptcp=$(sysctl -n net.mptcp.enabled 2>/dev/null || echo n/a)"',
    // The root filesystem and what Docker holds on it: a full disk takes the
    // gateway's SQLite down while /healthz still answers.
    'df -Pm / 2>/dev/null | awk \'NR==2{print "disk-root-free-mb=" $4 " disk-root-used=" $5}\'',
    "docker system df 2>/dev/null | sed 's/^/docker-df: /'",
    // Whether the engine remaps user ids (`security.userns`): `docker info` lists `name=userns` when it does.
    `echo "docker-userns=$(${usernsProbe(engine)})"`,
    "echo \"public-tcp-listeners=$(ss -tlnH 2>/dev/null | awk '{print $4}' | grep -E '^(0\\.0\\.0\\.0|\\*|\\[::\\]):' | sed -E 's/^.*://' | sort -un | tr '\\n' ',' | sed 's/,$//')\"",
    'echo "tailscale=$(tailscale status --json 2>/dev/null | jq -r \'.BackendState // "unknown"\' 2>/dev/null || echo unknown) tailscale-ssh=$(tailscale status --json 2>/dev/null | jq -r \'(.Self.CapMap // {}) | has("ssh") | if . then "on" else "off" end\' 2>/dev/null || echo unknown)"',
    // What a reboot must bring back with no converge run (the reboot drill): the host's own firewall table and the unit that loads
    // it, Traefik on every project's own network, and each pod's two chains,
    // which its `net` container installs again at every start.
    "echo '--- isolation: what a restart must bring back on its own ---'",
    'echo "boot=$(uptime -s 2>/dev/null || echo unknown)"',
    `fw_enabled=$(systemctl is-enabled ${HOST_FIREWALL_UNIT} 2>/dev/null | head -n 1)`,
    `fw_active=$(systemctl is-active ${HOST_FIREWALL_UNIT} 2>/dev/null | head -n 1)`,
    `echo "host-firewall unit=\${fw_enabled:-absent}/\${fw_active:-unknown} table-lines=$(nft list table inet ${HOST_FIREWALL_TABLE} 2>/dev/null | wc -l)"`,
    `traefik_nets=" $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' ${TRAEFIK_CONTAINER} 2>/dev/null || true)"`,
    `for n in $(docker network ls --filter label=${FRONT_LABEL}=1 --format '{{.Name}}' 2>/dev/null); do`,
    '  case "$traefik_nets" in *" $n "*) echo "front-network=$n traefik=joined" ;; *) echo "front-network=$n traefik=MISSING" ;; esac',
    "done",
    "for c in $(docker ps -a --format '{{.Names}}' | grep -E -- '-net-1$'); do",
    "  ssh_rules=$(docker exec \"$c\" iptables -S FACTORY_SSH_IN 2>/dev/null | grep -c -- '-A FACTORY_SSH_IN' || true)",
    "  egress_rules=$(docker exec \"$c\" iptables -S FACTORY_EGRESS 2>/dev/null | grep -c -- '-A FACTORY_EGRESS' || true)",
    '  echo "pod-net=$c state=$(docker inspect -f \'{{.State.Status}}\' "$c" 2>/dev/null || echo unknown) started=$(docker inspect -f \'{{.State.StartedAt}}\' "$c" 2>/dev/null || echo unknown) ssh-guard-rules=${ssh_rules:-0} egress-rules=${egress_rules:-0}"',
    "done",
    "docker ps -a --format 'container={{.Names}} status={{.Status}}' 2>/dev/null | sort || true",
    "for c in traefik cloudflared gateway; do",
    '  docker inspect --format \'container={{.Name}} status={{.State.Status}} restarts={{.RestartCount}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}\' "$c" 2>/dev/null || echo "container=$c status=not-found"',
    "done",
    "emit_filtered_logs() {",
    '  c="$1"',
    '  pattern="$2"',
    '  if ! docker inspect "$c" >/dev/null 2>&1; then echo "container=$c status=not-found"; return; fi',
    '  echo "--- $c matching logs (last 24h) ---"',
    '  docker logs --since 24h --timestamps "$c" 2>&1 | grep -Ei "$pattern" | sed -E \'/\\/broker\\/git-credential\\?(probe=1&)?repo=[^& "]+/{s#(/broker/git-credential)\\?(probe=1&)?repo=([^& "]+)[^ "]* HTTP/#\\1?\\2repo=\\3 HTTP/#g; b redact;}; s#(/broker/git-credential)\\?[^ "]+#\\1?[redacted]#g; :redact; s/"(subject|repo|token|authorization|clientaddr|clienthost)"[[:space:]]*:[[:space:]]*"[^"]*"/"\\1":"[redacted]"/gI; s/^([0-9]{4}-[0-9]{2}-[0-9]{2}T[^ ]+ )[0-9a-fA-F:.]+ /\\1[client-redacted] /; s/(Bearer )[A-Za-z0-9._~+\\/-]+/\\1[redacted]/gI\' | tail -n 80 || true',
    "}",
    "emit_filtered_logs traefik 'broker/git-credential|502|error|failed'",
    "emit_filtered_logs cloudflared 'ERR|error|failed|origin|dial|timeout|502'",
    "emit_filtered_logs gateway 'broker|app|github|error|failed|502'",
    "echo '--- gateway broker decisions (repo/scope/outcome only) ---'",
    'docker logs --since 24h --timestamps gateway 2>&1 | grep -F \'"broker":"credential"\' | sed -nE \'s/^([^ ]+) \\{"broker":"credential","subject":"[^"]*","repo":"([^"]*)","scope":"([^"]*)","outcome":"([^"]*)"\\}$/\\1 broker=credential repo=\\2 scope=\\3 outcome=\\4/p; s/^([^ ]+) \\{"broker":"credential","subject":"[^"]*","repo":null,"scope":"([^"]*)","outcome":"([^"]*)"\\}$/\\1 broker=credential repo=- scope=\\2 outcome=\\3/p\' | tail -n 80 || true',
    // The egress boundary: per pod, whether net's lockdown chain is
    // in place, and the proxy's last decisions — hosts and verdicts only; a
    // proxy token or a bearer in a log line is redacted.
    "echo '--- pod egress: lockdown chain and the last proxy decisions (last 24h) ---'",
    "for c in $(docker ps --format '{{.Names}}' | grep -E -- '-net-1$'); do",
    "  chain=$(docker exec \"$c\" iptables -S FACTORY_EGRESS 2>/dev/null | grep -c -- '-A FACTORY_EGRESS' || true)",
    '  echo "net=$c egress-lockdown-rules=${chain:-0}"',
    "done",
    "for c in $(docker ps -a --format '{{.Names}}' | grep -E -- '-egress-1$'); do",
    '  echo "--- egress proxy $c ($(docker inspect --format \'{{.State.Status}}\' "$c" 2>/dev/null || echo unknown)) ---"',
    // Per host, what the proxy decided (allowed / refused / upstream status),
    // then the last refusals and non-2xx answers in full — the allowed traffic
    // is the bulk of the log and would push a refusal out of the tail.
    // The non-JSON lines (startup, errors) follow.
    "  docker logs --since 24h \"$c\" 2>&1 | grep '^{' | jq -r 'select(.audit != null) | \"\\(.audit.host) \\(.audit.action) \\(.audit.status_code // \"-\")\"' 2>/dev/null | sort | uniq -c | sort -rn | sed 's/^/egress-decisions: /' | head -n 40 || true",
    "  echo '--- refused or non-2xx (last 40) ---'",
    '  docker logs --since 24h "$c" 2>&1 | grep \'^{\' | jq -c \'select(.audit != null and ((.audit.action != "allow") or ((.audit.status_code // 0) >= 400))) | {t: .time, host: .audit.host, method: .audit.method, path: (.audit.path // "" | .[0:120]), action: .audit.action, status: .audit.status_code, refused_by: [(.request_transforms // [])[] | select(.action != "allow") | .name]}\' 2>/dev/null | tail -n 40 || true',
    "  docker logs --since 24h --timestamps \"$c\" 2>&1 | grep -v -E '^[^ ]+ \\{' | grep -Ei 'error|secret|rewrit|fatal' | sed -E 's/proxy-[a-z0-9-]+-[0-9a-f]{24}/proxy-[redacted]/g; s/(Bearer )[A-Za-z0-9._~+\\/-]+/\\1[redacted]/gI' | tail -n 20 || true",
    "done",
    "echo '--- signed read-only probes from live pod member broker.env files ---'",
    "for c in $(docker ps -a --format '{{.Names}}'); do",
    "  if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$c\" 2>/dev/null | grep '^FACTORY_POD_ROLE=repo$' >/dev/null; then continue; fi",
    '  service=$(docker inspect --format \'{{index .Config.Labels "com.docker.compose.service"}}\' "$c" 2>/dev/null || echo unknown)',
    "  state=$(docker inspect --format '{{.State.Status}}' \"$c\" 2>/dev/null || echo unknown)",
    "  attempts=0",
    '  while [ "$state" = restarting ] && [ "$attempts" -lt 60 ]; do',
    "    sleep 1",
    "    state=$(docker inspect --format '{{.State.Status}}' \"$c\" 2>/dev/null || echo unknown)",
    "    attempts=$((attempts + 1))",
    "  done",
    '  echo "--- pod member service=$service container=$c state=$state ---"',
    '  if [ "$state" != running ]; then echo broker-probe=skipped-state; continue; fi',
    "  docker exec -u 0 -i \"$c\" sh -s 2>/dev/null <<'FACTORY_BROKER_PROBE' || echo 'broker-probe=exec-failed'",
    "set -eu",
    'f="${FACTORY_BROKER_FILE:-/run/factory/broker.env}"',
    'if [ ! -r "$f" ]; then echo broker-env=missing; exit 0; fi',
    '. "$f"',
    'case "${FACTORY_BROKER_SECRET:-}" in ""|*[!A-Fa-f0-9]*) echo broker-env=invalid-secret; exit 0;; esac',
    'case "${FACTORY_BROKER_SUBJECT:-}" in ""|*[!A-Za-z0-9._:-]*) echo broker-env=invalid-subject; exit 0;; esac',
    'case "${FACTORY_BROKER_REPOS:-}" in ""|*[!A-Za-z0-9_./,-]*|,*|*,|*,,*) echo broker-env=invalid-repos; exit 0;; esac',
    'if [ -z "${FACTORY_BROKER_URL:-}" ]; then echo broker-env=missing-url; exit 0; fi',
    'case "${FACTORY_BROKER_EXPIRY:-}" in *[!0-9a-f.]*) FACTORY_BROKER_EXPIRY="" ;; esac',
    'case "${FACTORY_BROKER_ACCESS_ID:-}${FACTORY_BROKER_ACCESS_SECRET:-}" in *[!A-Za-z0-9._-]*) FACTORY_BROKER_ACCESS_ID="" ;; esac',
    "old_ifs=$IFS; IFS=,; set -- $FACTORY_BROKER_REPOS; IFS=$old_ifs",
    "body_file=$(mktemp)",
    "for repo do",
    ': > "$body_file"',
    "  if response=$({",
    '    printf \'header = "authorization: Bearer %s"\\n\' "$FACTORY_BROKER_SECRET"',
    '    printf \'header = "x-factory-subject: %s"\\n\' "$FACTORY_BROKER_SUBJECT"',
    '    printf \'header = "x-factory-repos: %s"\\n\' "$FACTORY_BROKER_REPOS"',
    '    if [ -n "${FACTORY_BROKER_EXPIRY:-}" ]; then printf \'header = "x-factory-expiry: %s"\\n\' "$FACTORY_BROKER_EXPIRY"; fi',
    '    if [ -n "${FACTORY_BROKER_ACCESS_ID:-}" ] && [ -n "${FACTORY_BROKER_ACCESS_SECRET:-}" ]; then',
    '      printf \'header = "CF-Access-Client-Id: %s"\\n\' "$FACTORY_BROKER_ACCESS_ID"',
    '      printf \'header = "CF-Access-Client-Secret: %s"\\n\' "$FACTORY_BROKER_ACCESS_SECRET"',
    "    fi",
    '  } | curl -sS -m 10 -D - -o "$body_file" -w \'\\n%{http_code}\\n\' -X POST --config - "${FACTORY_BROKER_URL}?probe=1&repo=${repo}" 2>/dev/null); then',
    "    status=$(printf '%s\\n' \"$response\" | tail -n 1)",
    '    stage=$(printf \'%s\\n\' "$response" | awk \'tolower($1) == "x-factory-broker-stage:" { gsub(/\\r/, "", $2); print $2 }\' | tail -n 1)',
    '    detail=$(printf \'%s\\n\' "$response" | awk \'tolower($1) == "x-factory-broker-detail:" { sub(/^[^:]*: */, ""); gsub(/\\r/, ""); print }\' | tail -n 1)',
    '    printf \'repo=%s status=%s stage=%s\\n\' "$repo" "$status" "${stage:-none}"',
    '    if [ -n "$detail" ]; then printf \'  detail=%s\\n\' "$detail"; fi',
    '    if [ "$status" != 204 ]; then',
    '      ctype=$(printf \'%s\\n\' "$response" | awk \'tolower($1) == "content-type:" { gsub(/\\r/, "", $2); print $2 }\' | tail -n 1)',
    "      printf '  content-type=%s body=%s\\n' \"${ctype:-none}\" \"$(head -c 300 \"$body_file\" | tr -c '[:print:]' ' ')\"",
    "    fi",
    "  else",
    "    printf 'repo=%s status=000 stage=none\\n' \"$repo\"",
    "  fi",
    "done",
    "FACTORY_BROKER_PROBE",
    "done",
    "echo '--- read-only pod member branch and gateway wiring ---'",
    "for c in $(docker ps -a --format '{{.Names}}'); do",
    "  if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$c\" 2>/dev/null | grep '^FACTORY_POD_ROLE=repo$' >/dev/null; then continue; fi",
    '  service=$(docker inspect --format \'{{index .Config.Labels "com.docker.compose.service"}}\' "$c" 2>/dev/null || echo unknown)',
    "  state=$(docker inspect --format '{{.State.Status}}' \"$c\" 2>/dev/null || echo unknown)",
    '  echo "--- pod member service=$service container=$c state=$state ---"',
    '  if [ "$state" != running ]; then echo member-check=skipped-state; continue; fi',
    "  docker exec -i \"$c\" sh -s 2>/dev/null <<'FACTORY_COORD_CHECK' || echo 'member-check=exec-failed'",
    "set -eu",
    'manifest="${FACTORY_MANIFEST:-}"',
    'if [ -z "$manifest" ] || [ ! -r "$manifest" ]; then echo member-manifest=missing; exit 0; fi',
    "repo_name=$(jq -r '.repo.name // empty' \"$manifest\")",
    "repo_path=$(jq -r '.repo.path // empty' \"$manifest\")",
    "repo_user=$(jq -r '.repo.user // empty' \"$manifest\")",
    'manifest_coordination=$(jq -r \'if .coordination? then "enabled" else "disabled" end\' "$manifest")',
    'if [ -n "$repo_path" ] && [ -n "$repo_user" ] && sudo -u "$repo_user" git -C "$repo_path" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
    '  branch=$(sudo -u "$repo_user" git -C "$repo_path" branch --show-current 2>/dev/null || true)',
    '  [ -n "$branch" ] || branch=detached',
    '  printf \'member=%s branch=%s manifest-coordination=%s\\n\' "${repo_name:-unknown}" "$branch" "$manifest_coordination"',
    "else",
    '  printf \'member=%s branch=missing manifest-coordination=%s\\n\' "${repo_name:-unknown}" "$manifest_coordination"',
    "fi",
    'f="${FACTORY_POD_FILE:-}"',
    'if [ -z "$f" ] || [ ! -r "$f" ]; then echo coordination-record=missing; exit 0; fi',
    "space=$(jq -r '.coordination.space // empty' \"$f\")",
    "repo=$(jq -r '.coordination.path // empty' \"$f\")",
    'if [ -z "$space" ] || [ -z "$repo" ]; then echo coordination=not-configured; exit 0; fi',
    'if [ ! -d "$repo/.git" ]; then echo coordination-repo=missing; fi',
    // What the member's agents will start: the gateway server the shared
    // root's .mcp.json names (never a token: the broker mints one per start).
    "mcp=$(jq -r '.mcpServers.gateway.command // empty' \"${FACTORY_WORKSPACES_DIR:-/workspace}/.mcp.json\" 2>/dev/null || true)",
    "if command -v factory-gateway >/dev/null 2>&1; then client=present; else client=absent; fi",
    'printf \'gateway-workspace=%s mcp=%s client=%s\\n\' "$space" "${mcp:-absent}" "$client"',
    // The coordination servers and skills the agents will see: the shared
    // root's .mcp.json, the agent's user scope and the root's skill links.
    // NAMES only, never a
    // command line or a value.
    'root="${FACTORY_WORKSPACES_DIR:-/workspace}"',
    'home=$(getent passwd "$repo_user" | cut -d: -f6)',
    'root_servers=$(jq -r \'[(.mcpServers // {}) | keys[]] | join(",")\' "$root/.mcp.json" 2>/dev/null || echo unreadable)',
    'user_servers=$(jq -r \'[.. | objects | select(has("mcpServers")) | .mcpServers | objects | keys[]] | unique | join(",")\' "$home/.claude.json" 2>/dev/null || echo none)',
    "skills=$(ls -1 \"$root/.claude/skills\" 2>/dev/null | tr '\\n' ',' || true)",
    'printf \'root-mcp-servers=%s user-mcp-servers=%s root-skills=%s\\n\' "${root_servers:-none}" "${user_servers:-none}" "${skills%,}"',
    // The chat agents (factory-start's windows `chat` (Claude Code), `chat-codex` and `chat-antigravity`; one set per pod): which are there, and each one's last lines -- the
    // runner prints its id, what it answers and why it stopped, never a secret; tokens are redacted anyway.
    "chats=$(sudo -u \"$repo_user\" tmux list-windows -a -F '#S:#W' 2>/dev/null | grep -E ':chat(-codex|-antigravity)?$' || true)",
    'if [ -n "$chats" ]; then',
    "  for chat in $chats; do",
    "    printf 'chat-window=%s\\n' \"$chat\"",
    "    sudo -u \"$repo_user\" tmux capture-pane -p -J -S -40 -t \"$chat\" 2>/dev/null | grep -v '^[[:space:]]*$' | tail -n 15 | sed -E 's/(Bearer )[A-Za-z0-9._~+\\/-]+/\\1[redacted]/gI; s/cbt_[A-Za-z0-9_-]+/cbt_[redacted]/g; s/^/chat| /' || true",
    "  done",
    "else",
    "  echo chat-window=absent",
    "fi",
    "FACTORY_COORD_CHECK",
    "done",
    "echo '--- filtered coordination startup markers (last 24h) ---'",
    "for c in $(docker ps -a --format '{{.Names}}'); do",
    "  if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \"$c\" 2>/dev/null | grep '^FACTORY_POD_ROLE=repo$' >/dev/null; then continue; fi",
    "  markers=$(docker logs --since 24h \"$c\" 2>&1 | tr '[:upper:]' '[:lower:]' | grep -Eo 'coordination ready|coordination setup failed|not in this image; skipping coordination|is not a gateway agent label' | sort -u | tr '\\n' ',' || true)",
    '  if [ -n "$markers" ]; then printf \'container=%s coordination-log-markers=%s\\n\' "$c" "${markers%,}"; else echo "container=$c coordination-log-markers=none"; fi',
    "done",
  ].join("\n");

/** The report as a Docker host gets it (the tests read it). */
export const HOST_DIAGNOSTICS_SCRIPT = hostDiagnosticsScript(undefined);

/** Read-only host diagnostics: the script above, its output logged (masked). */
export async function hostDiagnostics(
  spec: HostSpec,
  deps: HostEngineDeps,
): Promise<void> {
  await withHostShell(spec, deps, "host diagnostics", (target) =>
    deps.ssh.run(target, hostDiagnosticsScript(target.containerEngine), {
      log: sharedMasker.wrapLog(deps.log),
    }),
  );
}
