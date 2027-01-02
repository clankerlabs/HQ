import { FRONT_LABEL, TRAEFIK_CONTAINER } from "../container/front-network.ts";
import {
  JOIN_NETWORK,
  sysboxRefusal,
  usernsProbe,
} from "../runtime/compose/engine.ts";
import {
  machineEgressScript,
  type ProvisionMachineEgress,
} from "../container/machine-egress.ts";
import { usesPrivateNetwork } from "../providers/access/index.ts";
import { tailnetRemoval } from "../providers/ingress/tailnet.ts";
import type { ContainerEngineId, HostSpec } from "../schema/host.ts";
import { hostGatewayImage, hostImageSigner } from "../replica/replica.ts";
import { isMachineImage } from "../schema/safe.ts";
import { SIGNED_IMAGE_FUNCTION, signedImageCall } from "./signed-images.ts";
import {
  GATEWAY_CLUSTER_BIND_VAR,
  gatewayAccessLog,
  gatewaySecretFiles,
  renderAppRoute,
  renderGatewayCompose,
  renderGatewayEnvFile,
  renderGatewayRoute,
  renderRemoteGatewayRoute,
  type GatewayEnv,
} from "./gateway.ts";
import {
  CHECK_CACHE_CONTAINER,
  CHECK_CACHE_NAME_BEFORE,
  checkCacheNameGone,
  checkCacheSecretFiles,
  renderCheckCacheSection,
  withCheckCacheServices,
} from "./check-cache.ts";
import {
  TOOLS_CONTAINERS,
  TOOLS_NAME_BEFORE,
  renderToolsSection,
  toolsNameGone,
  withToolsServices,
} from "./tools.ts";
import {
  GATEWAY_APP_PORT,
  GATEWAY_CLUSTER_DEFAULT_PORT,
  GATEWAY_COMPOSE_PROJECT,
  GATEWAY_DATA_VOLUME,
  GATEWAY_UID,
  appHostname,
  appRoutedByTraefik,
  hostServesApp,
} from "../schema/gateway-config.ts";
import { declaresComposeRuntime } from "../runtime/compose/names.ts";
import { ENGINE_SOURCES } from "../egress/sources.ts";
import { shellQuote } from "./shell.ts";
import {
  CHECK_TAILSCALE_VERSION,
  UPDATE_TAILSCALE_TO_MINIMUM,
} from "./apt-sources.ts";
import { renderHostFirewallSection } from "./host-firewall.ts";
import { ingressProvider } from "../providers/ingress/index.ts";
import { machineProvider } from "../providers/machine/index.ts";
import {
  ENGINE_IMAGE_LABEL,
  hostDir,
  hostUserns,
  tailscaleHostname,
  USERNS_BASE_PROBE,
} from "./layout.ts";

/**
 * The idempotent SSH CONVERGE — everything about a host that is not its
 * first boot. Runs on `orchestrator host up` (after the apply) and `orchestrator
 * host converge`; re-running it on a converged host is a no-op except where an
 * input changed. It carries the Traefik and sysbox install steps and the tunnel +
 * tailscale join, which live here rather than in cloud-init because
 * cloud-init cannot be re-run and every edit to it replaces the server
 * (cloud-init.ts).
 *
 * SECRETS TRAVEL INSIDE THE SCRIPT, over stdin (`ssh root@host bash -s <
 * script`). Not as `ssh … "TOKEN=… bash"`: that string is the sshd child's
 * command line and shows in `ps` on the host for as long as the session
 * runs. On the host they land in a 0600 env file (cloudflared), in 0400
 * credential files (the gateway service) and in tailscaled's state (a single-use key — nothing to keep).
 */
export interface ConvergeInput {
  spec: HostSpec;
  /** `packages/orchestrator/host/traefik.yml` — the ONE Traefik definition. */
  traefikYml: string;
  /** `packages/orchestrator/host/docker-compose.traefik.yml`. */
  traefikCompose: string;
  /** `packages/orchestrator/host/traefik.direct.yml` + its compose — used when `ingress.provider` is `direct`. */
  traefikDirectYml: string;
  traefikDirectCompose: string;
  /** `packages/orchestrator/host/docker-compose.gateway.yml` — rendered only when `spec.gateway` is set. */
  gatewayCompose: string;
  /** `packages/orchestrator/host/traefik.gateway.yml` — the route template; `GATEWAY_HOST` is substituted. */
  gatewayRoute: string;
  /** `packages/orchestrator/host/traefik.gateway.remote.yml` — the route template of a host whose gateway runs elsewhere (`gateway.remote`). */
  gatewayRemoteRoute: string;
  /** `packages/orchestrator/host/traefik.app.yml` — the web app's route template; rendered only when the host serves the app (`gateway.app.serve: host`). */
  appRoute: string;
  /** `packages/orchestrator/host/docker-compose.tools.yml` — the tools server's services; added to the gateway's file only on a host that has one (`gateway.tools`, host/tools.ts). */
  toolsCompose: string;
  /** `packages/orchestrator/host/docker-compose.check-cache.yml`: the check cache's service, added the same way (`gateway.checkCache`, host/check-cache.ts). */
  checkCacheCompose: string;
  /** The key of the check cache: REQUIRED when `gateway.checkCache` is set. */
  checkCacheToken?: string | undefined;
  /** gateway's env values (host/gateway.ts). REQUIRED when `spec.gateway` is set, REFUSED otherwise. */
  gatewayEnv?: GatewayEnv;
  /**
   * The machine's proxy and CA (`provisionMachineEgress`), for a gateway that dials out through
   * them. Its files are written on the host before the gateway starts; absent = none.
   */
  machine?: ProvisionMachineEgress;
  /** GHCR read token for the private gateway image (`image.pull.tokenFrom`) — used in a throwaway `DOCKER_CONFIG`, never persisted on the host. */
  pullToken?: string;
  /** cloudflared's tunnel token (`ingress.cloudflare-tunnel`), fetched on the runner from the tunnel id. Absent for `ingress: none`. */
  tunnelToken?: string;
  /**
   * The token of the tunnel a gateway cluster shares (`gateway.cluster`), for the second tunnel client
   * this host runs. REQUIRED on a host with a cluster, REFUSED on every other (`gatewayTunnelRole`).
   */
  gatewayTunnelToken?: string;
  /** A tagged, single-use, pre-authorised key minted on the runner — ONLY when the host still needs to join (converge probes first). */
  tailscaleAuthKey?: string;
  /** Install sysbox-runc (opt-in: the installer edits /etc/docker/daemon.json). */
  sysbox?: boolean;
  /**
   * The host's own firewall table and sshd drop-in (host/host-firewall.ts): `apply` carries
   * the rules, `remove` takes them out. Absent leaves the host as it is (a converge reached
   * over the public address, inside `host up`'s bootstrap, must not load a table that drops it).
   * Placed LAST so little time passes between the load and its confirmation.
   */
  hostFirewall?: { apply: string } | { remove: true };
}

/** Single-quoted heredoc delimiter that cannot appear in a YAML file. */
const EOF_MARK = "FACTORY_FILE_EOF";

/**
 * `/etc/sysctl.d/90-factory.conf` — the kernel settings every orchestrator host
 * pins (exported so `host diagnostics` and the tests name the same keys).
 * Only what has a concrete reason:
 *   - `net.mptcp.enabled = 0`: multipath TCP is unused here and has been the
 *     subject of remotely reachable kernel bugs on any open TCP port.
 *   - the `fs.inotify.*` counts: every pod's developer is the SAME uid on the
 *     host, and the kernel counts file watchers per uid, not per container.
 *     At the stock values (128 instances) the watchers of a few dozen pods'
 *     dev servers and editors fail together with "no space left on device".
 *   - `kernel.pid_max`: one pid space for every container; each member may
 *     hold thousands of processes (`pod.limits.pids`).
 *   - `net.netfilter.nf_conntrack_max`: every connection of every pod crosses
 *     the host's one tracking table (the bridges, the tunnel); a full table
 *     drops NEW connections for everyone.
 *   - the neighbour table thresholds: one entry per container address per
 *     bridge; the stock soft limit (512) is a few dozen pods.
 */
export const SYSCTL_CONF = `# orchestrator host: written by \`orchestrator host converge\`; edits are overwritten.
net.mptcp.enabled = 0
fs.inotify.max_user_instances = 8192
fs.inotify.max_user_watches = 2097152
fs.inotify.max_queued_events = 65536
kernel.pid_max = 4194304
net.netfilter.nf_conntrack_max = 1048576
net.ipv4.neigh.default.gc_thresh1 = 4096
net.ipv4.neigh.default.gc_thresh2 = 8192
net.ipv4.neigh.default.gc_thresh3 = 16384
net.ipv6.neigh.default.gc_thresh1 = 4096
net.ipv6.neigh.default.gc_thresh2 = 8192
net.ipv6.neigh.default.gc_thresh3 = 16384
`;

/**
 * `/etc/docker/daemon.json`: what a host that holds many pods needs of its
 * container engine, merged over whatever the file already says (a runtime the
 * inner-Docker install registered stays).
 *   - `default-address-pools`: every pod takes one bridge network of its own
 *     (`<project>-front`). The engine's built-in pools hold about thirty
 *     networks in all, so the thirtieth pod could not be created. A /16 cut
 *     into /26 is 1024 networks; a front network holds three addresses.
 *     `192.168.0.0/16` is the block the built-in pools reach last, so a host
 *     that already has networks does not hold part of it; the proxy networks
 *     are `172.16.0.0/16` (container/egress.ts) and the tailnet `100.64.0.0/10`.
 *   - `log-opts`: a container's output is kept to a size and a file count. The
 *     default keeps everything, on the disk every pod shares.
 *   - `live-restore`: containers keep running while the daemon restarts (a
 *     package update of the engine no longer stops every developer's pod).
 */
export const DOCKER_DAEMON_SETTINGS = {
  "default-address-pools": [{ base: "192.168.0.0/16", size: 26 }],
  "log-driver": "json-file",
  "log-opts": { "max-size": "20m", "max-file": "3" },
  "live-restore": true,
} as const;

/**
 * What the daemon reports when it remaps user ids: `docker info --format '{{.SecurityOptions}}'`
 * lists `name=userns`. The converge of a server (Docker's) reads this line; the engine of this
 * machine answers through `usernsProbe` (runtime/compose/engine.ts).
 */
const USERNS_INFO_PROBE = usernsProbe("docker");

/**
 * Traefik's one published port, where the machine says (`webBind`): on someone's own machine it answers on
 * the loopback alone, whatever the ingress's file says.
 */
function bindWeb<T extends { compose: string }>(spec: HostSpec, traefik: T): T {
  const bind = machineProvider(spec).webBind(spec);
  if (bind === undefined) return traefik;
  const line = /- "(?:127\.0\.0\.1:)?80:80"/;
  if (!line.test(traefik.compose))
    throw new Error(
      `host ${spec.id}: the Traefik compose file has no \`- "80:80"\` line to publish on ${bind}`,
    );
  return {
    ...traefik,
    compose: traefik.compose.replace(line, `- "${bind}:80"`),
  };
}

/** A server the engine owns: wait for its first boot, then hold the container engine's settings. */
function renderServerPreflight(spec: HostSpec): string {
  return `# ── Preflight: cloud-init must have finished ──────────────────────────────────
# SSH is up seconds after boot; Docker lands 60-120 s later. A converge that
# raced it would fail on the first \`docker\` call with an error naming nothing.
if command -v cloud-init >/dev/null 2>&1; then
  cloud-init status --wait >/dev/null 2>&1 || true
  if cloud-init status 2>/dev/null | grep -q error; then
    echo "::error::cloud-init finished with errors — see /var/log/factory-init.log" >&2
    tail -n 40 /var/log/factory-init.log 2>/dev/null || true
    exit 1
  fi
fi
if ! docker version >/dev/null 2>&1; then
  echo "::error::Docker is not usable on this host — cloud-init did not finish, or this is not an orchestrator host" >&2
  exit 1
fi
${renderDockerDaemon(hostUserns(spec)).replace(/^\n/, "").replace(/\n$/, "")}
`;
}

/** A server the engine owns: the kernel settings every host carries. */
function renderServerKernel(): string {
  return `
# ── Kernel: the attack surface a stock Ubuntu exposes on every socket ─────────
# MPTCP (multipath TCP) is on by default in Ubuntu's kernel and has carried
# remotely reachable bugs on any listening TCP port; nothing on this host uses
# it. Pinned in sysctl.d so a kernel update or a reboot keeps it off, and
# applied now so the running kernel has it. Lives in the converge, not in
# cloud-init: \`userData\` is ForceNew, so an edit there replaces the host, and
# \`host up\` runs this script minutes after first boot anyway.
cat > /etc/sysctl.d/90-factory.conf <<'${EOF_MARK}'
${SYSCTL_CONF.replace(/\n$/, "")}
${EOF_MARK}
sysctl -q -p /etc/sysctl.d/90-factory.conf
if [ "$(sysctl -n net.mptcp.enabled 2>/dev/null || echo 0)" != "0" ]; then
  echo "::error::net.mptcp.enabled is still on after sysctl -p" >&2
  exit 1
fi
# Every other line is read back: a limit that did not take is a host that
# fails later, under load, for every pod at once.
while IFS='=' read -r SYSCTL_KEY SYSCTL_WANT; do
  SYSCTL_KEY=$(printf '%s' "$SYSCTL_KEY" | tr -d '[:space:]')
  SYSCTL_WANT=$(printf '%s' "$SYSCTL_WANT" | tr -d '[:space:]')
  case "$SYSCTL_KEY" in ''|'#'*|net.mptcp.enabled) continue ;; esac
  SYSCTL_HAVE=$(sysctl -n "$SYSCTL_KEY" 2>/dev/null | tr -d '[:space:]' || true)
  if [ "$SYSCTL_HAVE" != "$SYSCTL_WANT" ]; then
    echo "::error::$SYSCTL_KEY is '\${SYSCTL_HAVE:-unset}' after sysctl -p, not '$SYSCTL_WANT'" >&2
    exit 1
  fi
done < /etc/sysctl.d/90-factory.conf
`;
}

/** A server the engine owns: every image nothing uses goes. */
function renderServerDisk(): string {
  return `
# ── Disk: images nothing uses go; the root filesystem's headroom is logged ──
# A full root disk takes the gateway's SQLite down first (SQLITE_IOERR_SHMSIZE,
# every request a 500): each provision pulls a fresh pod image
# and the one it replaced stays behind as a dangling layer set, and every
# release leaves the previous base image tagged and unused. Dangling images
# older than an hour (a provision running right now keeps what it just
# pulled) and unused images older than a week; an image a container uses is
# never pruned.
docker image prune -f --filter "until=1h" >/dev/null 2>&1 || true
docker image prune -a -f --filter "until=168h" >/dev/null 2>&1 || true
DISK_FREE_MB=$(df -Pm / 2>/dev/null | awk 'NR==2{print $4}')
echo "disk: / has \${DISK_FREE_MB:-?} MB free"
if [ "\${DISK_FREE_MB:-0}" -lt 4096 ]; then
  echo "::warning::the root filesystem has under 4 GB free (\${DISK_FREE_MB:-?} MB) — the gateway's state and every pod image live there" >&2
fi
`;
}

/**
 * A machine someone also uses for other things (`transport.provider: local`): the engine checks the
 * container engine and changes none of its settings. A daemon that remaps user ids is refused,
 * since the engine's file ownership assumes it does not (`security.userns` is `off` there).
 */
function renderOwnersPreflight(engine: ContainerEngineId | undefined): string {
  return `# ── Preflight: this machine is its owner's; the engine checks and installs nothing ──
if ! docker version >/dev/null 2>&1; then
  echo "::error::Docker is not usable by $(id -un) on this machine: start it, and make this user able to use it (the docker group), or set transport.local.runAs: root" >&2
  exit 1
fi
USERNS_NOW=$(${usernsProbe(engine)})
if [ "$USERNS_NOW" != off ]; then
  echo "::error::this machine's Docker remaps user ids (userns-remap in its settings); the engine runs its containers without it and does not change the setting: take it out, or use a server" >&2
  exit 1
fi
USERNS_BASE=""
`;
}

/**
 * A machine someone also uses: only images the engine ships go (they carry the engine's image
 * label, host/layout.ts), never one the owner made or pulled. Headroom is read where the host's
 * folder is.
 */
function renderOwnersDisk(): string {
  return `
# ── Disk: only the engine's own images that nothing uses go ──────────────────
# An image without the engine's label is the owner's and is never pruned here.
docker image prune -f --filter "until=1h" --filter "label=${ENGINE_IMAGE_LABEL}" >/dev/null 2>&1 || true
docker image prune -a -f --filter "until=168h" --filter "label=${ENGINE_IMAGE_LABEL}" >/dev/null 2>&1 || true
DISK_FREE_MB=$(df -Pm "$DIR" 2>/dev/null | awk 'NR==2{print $4}')
echo "disk: $DIR has \${DISK_FREE_MB:-?} MB free"
if [ "\${DISK_FREE_MB:-0}" -lt 4096 ]; then
  echo "::warning::the filesystem of $DIR has under 4 GB free (\${DISK_FREE_MB:-?} MB) — the gateway's state and every pod image need room" >&2
fi
`;
}

/**
 * The daemon section: merge, check, install, restart ONCE. The address pools
 * and the log defaults are read at daemon start only, so a changed file is a
 * restart (containers come back through their restart policy; from then on
 * `live-restore` keeps them up). The merged file is checked by the daemon
 * itself BEFORE it replaces the one in use: a file the daemon would refuse
 * never reaches a restart. A file that already says all of it is left alone.
 *
 * `userns` is the host spec's `security.userns`. `remap` adds `userns-remap: default` to
 * the file; `off` takes it out. The engine's volumes, images and containers of one setting
 * are invisible to the other, so the setting only changes on a host that holds no container
 * and no volume (a host that was just created): anywhere else the converge stops, before it
 * writes anything, and says to `host down` and `host up`. After the section the daemon must
 * report the setting the spec asks for.
 */
export function renderDockerDaemon(userns: "remap" | "off" = "off"): string {
  const settings =
    userns === "remap"
      ? { ...DOCKER_DAEMON_SETTINGS, "userns-remap": "default" }
      : DOCKER_DAEMON_SETTINGS;
  // `off` takes a remap that an earlier setting left in the file out; `remap` keeps whatever else the file says.
  const merge =
    userns === "remap" ? ". * $want" : 'del(."userns-remap") * $want';
  return `
# ── Docker daemon: room for many pods, bounded logs, user ids (${userns}) ────────
DAEMON_JSON=/etc/docker/daemon.json
DAEMON_WANT=${shellQuote(JSON.stringify(settings))}
USERNS_WANT=${userns}
USERNS_HAVE=$(${USERNS_INFO_PROBE})
if [ "$USERNS_HAVE" != "$USERNS_WANT" ]; then
  if [ -n "$(docker ps -aq 2>/dev/null)" ] || [ -n "$(docker volume ls -q 2>/dev/null)" ]; then
    echo "::error::this host's container engine runs with user-id remapping $USERNS_HAVE and the host spec asks for $USERNS_WANT (security.userns); the containers and volumes it holds are invisible to the other setting, so it is not changed in place: run 'orchestrator host down', then 'orchestrator host up', or set security.userns back to $USERNS_HAVE" >&2
    exit 1
  fi
fi
if [ -f "$DAEMON_JSON" ] && ! jq empty "$DAEMON_JSON" >/dev/null 2>&1; then
  echo "::error::Docker daemon config is not valid JSON: $DAEMON_JSON" >&2
  exit 1
fi
DAEMON_NEW=$(mktemp)
if [ -f "$DAEMON_JSON" ]; then
  jq -S --argjson want "$DAEMON_WANT" ${shellQuote(merge)} "$DAEMON_JSON" > "$DAEMON_NEW"
else
  jq -S -n --argjson want "$DAEMON_WANT" '$want' > "$DAEMON_NEW"
fi
if [ -f "$DAEMON_JSON" ] && [ "$(jq -S -c . "$DAEMON_JSON")" = "$(jq -S -c . "$DAEMON_NEW")" ] && [ "$USERNS_HAVE" = "$USERNS_WANT" ]; then
  rm -f "$DAEMON_NEW"
  echo "docker-daemon=unchanged"
else
  if ! dockerd --validate --config-file "$DAEMON_NEW" >/dev/null 2>&1; then
    echo "::error::the Docker daemon refuses the merged settings (dockerd --validate); $DAEMON_JSON was left as it is" >&2
    dockerd --validate --config-file "$DAEMON_NEW" >&2 || true
    rm -f "$DAEMON_NEW"
    exit 1
  fi
  install -d -m 0755 /etc/docker
  install -o root -g root -m 0644 "$DAEMON_NEW" "$DAEMON_JSON"
  rm -f "$DAEMON_NEW"
  systemctl restart docker
  DAEMON_UP=0
  for _ in $(seq 1 60); do
    if docker version >/dev/null 2>&1; then DAEMON_UP=1; break; fi
    sleep 1
  done
  if [ "$DAEMON_UP" != 1 ]; then
    echo "::error::Docker did not come back within 60 s of the settings change" >&2
    journalctl -u docker --no-pager -n 40 >&2 || true
    exit 1
  fi
  echo "docker-daemon=applied"
fi
USERNS_NOW=$(${USERNS_INFO_PROBE})
if [ "$USERNS_NOW" != "$USERNS_WANT" ]; then
  echo "::error::the Docker daemon reports user-id remapping $USERNS_NOW after the settings change, and the host spec asks for $USERNS_WANT (security.userns); read docker info --format '{{.SecurityOptions}}' on the host" >&2
  exit 1
fi
echo "docker-userns=$USERNS_NOW"
# The first host id of the remapped range: what a container's root is on the host.
# Files a remapped container must read or write are given to it (the gateway's credentials, the edge proxy's data).
USERNS_BASE=""
if [ "$USERNS_NOW" = remap ]; then
  USERNS_BASE=$(${USERNS_BASE_PROBE})
  if [ -z "$USERNS_BASE" ]; then
    echo "::error::user-id remapping is on but /etc/subuid has no dockremap range" >&2
    exit 1
  fi
fi
`;
}

function assertNoDelimiter(name: string, text: string): void {
  if (text.includes(EOF_MARK))
    throw new Error(`${name} contains the heredoc delimiter ${EOF_MARK}`);
}

export { shellQuote };

export function renderConverge(input: ConvergeInput): string {
  const { spec } = input;
  const dir = hostDir(spec);
  const web = bindWeb(spec, ingressProvider(spec).traefik(spec, input));
  // A host that runs the gateway keeps request paths (hook secrets) and query strings (tickets) out of its log.
  const traefik = { ...web, yml: gatewayAccessLog(spec, web.yml) };
  assertNoDelimiter("traefik.yml", traefik.yml);
  assertNoDelimiter("docker-compose.traefik.yml", traefik.compose);
  assertNoDelimiter("docker-compose.gateway.yml", input.gatewayCompose);
  assertNoDelimiter("traefik.gateway.yml", input.gatewayRoute);
  assertNoDelimiter("traefik.gateway.remote.yml", input.gatewayRemoteRoute);
  assertNoDelimiter("traefik.app.yml", input.appRoute);
  if (spec.gateway?.remote && input.gatewayEnv) {
    throw new Error(
      `host ${spec.id}: \`gateway.remote\` runs no gateway, so no gateway env may be provided`,
    );
  }
  if (spec.gateway && !spec.gateway.remote && !input.gatewayEnv) {
    throw new Error(
      `host ${spec.id}: the spec has a \`gateway:\` block but converge was given no gateway env — the service would boot unconfigured`,
    );
  }
  if (!spec.gateway && input.gatewayEnv) {
    throw new Error(
      `host ${spec.id}: the spec has no \`gateway:\` block but a gateway env was provided`,
    );
  }
  if (!spec.gateway && input.pullToken) {
    throw new Error(
      `host ${spec.id}: a pull token was provided but nothing on this host pulls a private image`,
    );
  }
  ingressProvider(spec).checkConverge(spec, input.tunnelToken);
  ingressProvider(spec).checkGatewayConverge(spec, input.gatewayTunnelToken);
  if (!usesPrivateNetwork(spec) && input.tailscaleAuthKey) {
    throw new Error(
      `host ${spec.id}: access is ${spec.access.provider} but a Tailscale key was provided`,
    );
  }

  const owns = machineProvider(spec).ownsMachine;
  if (!owns && usesPrivateNetwork(spec)) {
    throw new Error(
      `host ${spec.id}: the engine does not join a machine it does not own to a tailnet (it would take over the tailnet identity the machine has)`,
    );
  }
  const noSysbox = input.sysbox
    ? sysboxRefusal(spec.containerEngine)
    : undefined;
  if (noSysbox) throw new Error(`host ${spec.id}: \`--sysbox\`: ${noSysbox}`);
  if (!owns && input.sysbox) {
    throw new Error(
      `host ${spec.id}: \`--sysbox\` installs a container runtime, and the engine installs nothing on a machine it does not own: install Sysbox yourself`,
    );
  }
  // A host whose runtime is declared as stage resources has Traefik in its stack: the converge leaves it alone.
  const declared = declaresComposeRuntime(spec);
  const traefikSection = `# ── Traefik: the ONE definition, file provider ────────────────────────────────
# Behind a tunnel TLS terminates at the edge and plain HTTP arrives on :80; a
# host serving the web itself runs the variant with its own certificates.
${traefik.prepare ?? ""}cat > "$DIR/traefik.yml" <<'${EOF_MARK}'
${traefik.yml.replace(/\n$/, "")}
${EOF_MARK}
cat > "$DIR/docker-compose.traefik.yml" <<'${EOF_MARK}'
${traefik.compose.replace(/\n$/, "")}
${EOF_MARK}
( cd "$DIR" && FACTORY_HOST_DIR="$DIR" docker compose -f docker-compose.traefik.yml up -d --remove-orphans )
# Every project has its own network with Traefik as its one other endpoint; a
# recreated Traefik has lost them, so it joins each again (none: nothing to do).
# A join that fails fails the converge: that project's names would not answer.
traefik_nets="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' ${TRAEFIK_CONTAINER})"
for n in $(docker network ls --filter label=${FRONT_LABEL}=1 --format '{{.Name}}'); do
  case " $traefik_nets " in
    *" $n "*) ;;
    *)
      ${JOIN_NETWORK} "$n" ${TRAEFIK_CONTAINER} \
        || { echo "::error::traefik could not join $n" >&2; exit 1; }
      ;;
  esac
done
`;
  const parts: string[] = [];
  parts.push(`#!/bin/bash
# Host converge (orchestrator host ${spec.id}) — idempotent; re-run freely.
set -euo pipefail
DIR=${shellQuote(dir)}

${owns ? renderServerPreflight(spec) : renderOwnersPreflight(spec.containerEngine)}mkdir -p "$DIR/dynamic"
${declared ? "" : "docker network inspect traefik-public >/dev/null 2>&1 || docker network create traefik-public\n"}${owns ? renderServerKernel() : ""}${owns ? renderServerDisk() : renderOwnersDisk()}
${declared ? "# Traefik, its network and its file are resources of the host's stack (runtime/compose/host.ts).\n" : traefikSection}`);

  const ingressScript = ingressProvider(spec).convergeScript(
    spec,
    input.tunnelToken,
  );
  if (ingressScript !== undefined) parts.push(ingressScript);
  // A spec that no longer declares a tailnet device takes the device of an earlier spec with it. Only a
  // host that is this machine can have had one (the schema refuses it elsewhere), so no other script changes.
  if (
    spec.transport.provider === "local" &&
    spec.ingress.provider !== "tailnet"
  )
    parts.push(tailnetRemoval());
  // A node of a gateway cluster runs a client of the shared tunnel beside the host's own.
  const gatewayTunnelScript = ingressProvider(spec).gatewayConvergeScript(
    spec,
    input.gatewayTunnelToken,
  );
  if (gatewayTunnelScript !== undefined) parts.push(gatewayTunnelScript);

  if (usesPrivateNetwork(spec)) {
    const name = tailscaleHostname(spec);
    parts.push(`
# ── Tailscale: a version with the hybrid post-quantum key exchange ─────────────
# Two devices that both run 1.106 or later protect their traffic with a hybrid
# ML-KEM-768 and X25519 key exchange. A host below it is updated from the stable
# repository here, and fails if that leaves it below.
${UPDATE_TAILSCALE_TO_MINIMUM}
${CHECK_TAILSCALE_VERSION}

# ── Tailscale: keep the exact host name, repair suffixed registrations ─────────
# A correctly named node is never re-upped. If an existing node drifted to a
# suffixed name, the runner mints a fresh key and this branch logs it out before
# joining under the exact name again.
TS_STATUS=$(tailscale status --json 2>/dev/null || echo '{}')
TS_STATE=$(printf '%s' "$TS_STATUS" | jq -r '.BackendState // "unknown"')
TS_HOST=$(printf '%s' "$TS_STATUS" | jq -r '(.Self.DNSName // .Self.HostName // "") | split(".")[0]')
if [ "$TS_STATE" = "Running" ] && [ "$TS_HOST" = ${shellQuote(name)} ]; then
  echo "tailscale: already joined as $TS_HOST"
else
${
  input.tailscaleAuthKey
    ? `  if [ "$TS_STATE" = "Running" ]; then
    tailscale logout || true
  fi
  printf '%s' ${shellQuote(input.tailscaleAuthKey)} | tailscale up --auth-key=file:/dev/stdin --hostname=${shellQuote(name)} --accept-routes --ssh=false
  echo "tailscale: joined as ${name} ($(tailscale ip -4 2>/dev/null || echo unknown))"`
    : `  echo "::error::tailscale is not joined as ${name} (state $TS_STATE, hostname $TS_HOST) and converge was given no auth key — re-run \`orchestrator host converge\`" >&2
  exit 1`
}
fi
# Tailscale SSH OFF: with it on, tailscaled answers port 22 for
# tailnet traffic itself and admits only what the tailnet's \`ssh\` ACL rules
# say — which is nothing by default — so the control plane's ssh to the
# host's tailnet address never reached sshd. Plain sshd answers on every
# interface; the cloud firewall is what keeps the public side closed.
# Idempotent, and no re-login: a host joined with --ssh earlier is fixed here.
tailscale set --ssh=false 2>/dev/null || true
`);
  }

  if (spec.gateway && input.gatewayEnv) {
    const servesApp = hostServesApp(spec);
    parts.push(machineEgressScript(input.machine));
    parts.push(
      renderGatewaySection({
        spec,
        compose: withCheckCacheServices(
          spec,
          withToolsServices(
            spec,
            renderGatewayCompose(
              input.gatewayCompose,
              hostGatewayImage(spec),
              servesApp,
              spec.gateway.cluster
                ? (spec.gateway.cluster.port ?? GATEWAY_CLUSTER_DEFAULT_PORT)
                : undefined,
              spec.gateway.identity !== undefined,
              input.machine?.model,
              spec.gateway.tools !== undefined,
            ),
            input.toolsCompose,
          ),
          input.checkCacheCompose,
        ),
        secretFiles: [
          ...gatewaySecretFiles(
            input.gatewayEnv,
            spec.gateway.cluster !== undefined,
            spec.gateway.identity !== undefined,
            spec.gateway.tools !== undefined,
          ),
          ...checkCacheSecretFiles(spec, input.checkCacheToken),
        ],
        route: renderGatewayRoute(spec, input.gatewayRoute),
        ...(appRoutedByTraefik(spec)
          ? { appRoute: renderAppRoute(spec, input.appRoute) }
          : {}),
        envFile: renderGatewayEnvFile(input.gatewayEnv),
        ...(input.pullToken !== undefined
          ? { pullToken: input.pullToken }
          : {}),
      }),
    );
  } else if (spec.gateway?.remote) {
    const route = renderRemoteGatewayRoute(spec, input.gatewayRemoteRoute);
    assertNoDelimiter("dynamic/gateway.yml", route);
    parts.push(`
# ── gateway: runs on another host — gate this host's pods through it ─────────
# \`gateway.remote\`: no gateway service, no credentials and no record of its name
# here. The route file keeps the pod gate and the sign-in callback pointed at
# ${spec.gateway.host}. A gateway that ran here before is removed; its DATA
# VOLUME stays (\`docker volume rm gateway_gateway-data\` does that, by hand).
rm -rf "$DIR/gateway-secrets" "$DIR/.gateway-next"
rm -f "$DIR/dynamic/app.yml" "$DIR/gateway.env" "$DIR/docker-compose.gateway.yml"
docker rm -f ${["gateway", ...TOOLS_CONTAINERS, CHECK_CACHE_CONTAINER].join(" ")} >/dev/null 2>&1 || true
${TOOLS_NAME_BEFORE}${CHECK_CACHE_NAME_BEFORE}cat > "$DIR/dynamic/gateway.yml.next" <<'${EOF_MARK}'
${route.replace(/\n$/, "")}
${EOF_MARK}
mv -f "$DIR/dynamic/gateway.yml.next" "$DIR/dynamic/gateway.yml"
${toolsNameGone(spec)}${checkCacheNameGone(spec)}`);
  } else {
    parts.push(`
# ── gateway: none declared — make sure none runs ───────────────────────────
# A host whose spec has no \`gateway:\` block runs no gateway; a block that
# was removed takes the service and its route with it. Its DATA VOLUME stays:
# removing a block is not deleting a workspace's history (\`docker volume rm
# gateway_gateway-data\` does that, by hand).
rm -rf "$DIR/gateway-secrets"
${TOOLS_NAME_BEFORE}${CHECK_CACHE_NAME_BEFORE}${toolsNameGone(spec)}${checkCacheNameGone(spec)}rm -f "$DIR/dynamic/gateway.yml" "$DIR/dynamic/app.yml" "$DIR/gateway.env" "$DIR/docker-compose.gateway.yml"
docker rm -f ${["gateway", ...TOOLS_CONTAINERS, CHECK_CACHE_CONTAINER].join(" ")} >/dev/null 2>&1 || true
`);
  }

  if (input.sysbox) {
    parts.push(renderSysboxInstall());
  }

  if (input.hostFirewall)
    parts.push(renderHostFirewallSection(input.hostFirewall, EOF_MARK));

  parts.push(`
date -u +%Y-%m-%dT%H:%M:%SZ > "$DIR/.factory-converged"
echo "=== orchestrator host ${spec.id}: converge complete ==="
`);
  return parts.join("");
}

/**
 * The gateway service. What lands on the host, and how:
 *
 *   - `gateway.env`: the PLAIN settings compose interpolates (image tag, the
 *     gate repositories, the public origin, lifetimes). Written 0600 anyway; no
 *     credential is in it.
 *   - `gateway-secrets/<name>`: one file per credential (the App's private
 *     key, the broker key), written under `umask 077` in a 0700 directory, then
 *     0400 and owned by the container's `gateway` user (uid ${GATEWAY_UID}):
 *     a file-based compose secret is a bind mount that keeps the host's
 *     ownership and mode, so that is what lets the non-root process read it and
 *     nobody else. The container's environment holds only `NAME_FILE` paths;
 *     gateway hands the two secrets to its workerd process's environment and
 *     never writes them to a file of its own.
 *   - `docker-compose.gateway.yml` (rendered from the declaration table) and
 *     the Traefik route: secret-free, 0644.
 *
 * STATE is the named volume `gateway_gateway-data` (one SQLite file per
 * workspace plus the token store), on this host's disk: back it up.
 *
 * The label on the container is the sha256 of the env file, the credential
 * files and the compose file TOGETHER; the pulled image id is compared with
 * the running container's, so a routine converge with nothing changed does
 * not restart gateway. The GHCR login for the private image uses a
 * THROWAWAY `DOCKER_CONFIG` removed right after the pull.
 */
export function renderGatewaySection(input: {
  spec: HostSpec;
  /** The compose file, ALREADY rendered (`renderGatewayCompose`). */
  compose: string;
  /** The credentials, one file each (`gatewaySecretFiles`). */
  secretFiles: readonly { name: string; content: string }[];
  route: string;
  /** The web app's route, ALREADY rendered (`renderAppRoute`): present exactly when the host serves the app. */
  appRoute?: string;
  envFile: string;
  pullToken?: string;
}): string {
  assertNoDelimiter("gateway env file", input.envFile);
  assertNoDelimiter("docker-compose.gateway.yml", input.compose);
  assertNoDelimiter("dynamic/gateway.yml", input.route);
  if (input.appRoute !== undefined)
    assertNoDelimiter("dynamic/app.yml", input.appRoute);
  if ((input.appRoute !== undefined) !== appRoutedByTraefik(input.spec))
    throw new Error(
      `host ${input.spec.id}: the app route is rendered exactly when \`gateway.app.serve\` is \`host\` and Traefik routes the app (not on a tailnet device, which serves it itself)`,
    );
  for (const f of input.secretFiles) {
    assertNoDelimiter(`secret ${f.name}`, f.content);
    if (!/^[a-z0-9_]+$/.test(f.name))
      throw new Error(
        `gateway secret file name \`${f.name}\` is not a plain name`,
      );
  }
  const host = input.spec.gateway!.host;
  const compose = `docker compose -p ${GATEWAY_COMPOSE_PROJECT} --env-file gateway.env -f docker-compose.gateway.yml`;
  // The pull runs against the STAGED files (the new tag), from the staging folder, and a refusal
  // is a result, not an exit: the staged copy is dropped and the running release is never touched.
  // An image built on this machine is never pulled: it is there, or the verb says how to make it.
  const machineImage = isMachineImage(hostGatewayImage(input.spec));
  const signedGateway = machineImage
    ? ""
    : signedImageCall(
        `${hostGatewayImage(input.spec)}:${input.spec.gateway!.imageTag}`,
        hostImageSigner(input.spec),
      );
  const pull = machineImage
    ? `if ! ( cd "$GW_NEXT" && docker image inspect "$(${compose} config --images gateway | head -n 1)" >/dev/null 2>&1 ); then
  GW_PULLED=no
fi
`
    : `# The release is pulled by its tag and run only if the digest the registry gave carries a
# signature from the image pipeline that built it (host/signed-images.ts); \`up\` never pulls,
# so the container runs the image that was checked.
${SIGNED_IMAGE_FUNCTION}${
        input.pullToken
          ? `# A private image: log in inside a throwaway config dir, so no GHCR credential
# is left on the box for the life of the host.
DOCKER_CONFIG=$(mktemp -d)
export DOCKER_CONFIG
if ! { printf '%s' ${shellQuote(input.pullToken)} | docker login ghcr.io -u factory --password-stdin >/dev/null && GW_SIGNED=$(${signedGateway}); }; then
  GW_PULLED=no
fi
rm -rf "$DOCKER_CONFIG"
unset DOCKER_CONFIG
`
          : `if ! GW_SIGNED=$(${signedGateway}); then
  GW_PULLED=no
fi
`
      }if [ -n "\${GW_SIGNED:-}" ]; then echo "gateway: the release is $GW_SIGNED"; fi
`;
  // Pulled with the gateway's own image, before anything is replaced. It is not of this image pipeline: its
  // digest is in the host spec's default, so what runs is what the engine was tried with.
  const tools = input.spec.gateway!.tools;
  const besides = [tools?.image, input.spec.gateway!.checkCache?.image];
  const besidesPull = besides
    .filter((image) => image !== undefined)
    .map(
      (image) =>
        `docker image inspect ${shellQuote(image)} >/dev/null 2>&1 || docker pull --quiet ${shellQuote(image)} || GW_PULLED=no
`,
    )
    .join("");
  const running = tools
    ? `$([ "$(docker inspect ${["gateway", ...TOOLS_CONTAINERS].join(" ")} --format '{{ .State.Running }}' 2>/dev/null | grep -c true)" = ${TOOLS_CONTAINERS.length + 1} ] && echo true || true)`
    : `$(docker inspect gateway --format '{{ .State.Running }}' 2>/dev/null || true)`;
  const secretWrites = input.secretFiles
    .map(
      (f) => `cat > "$GW_NEXT/gateway-secrets/${f.name}" <<'${EOF_MARK}'
${f.content}
${EOF_MARK}`,
    )
    .join("\n");
  // The credential files belong to the gateway's own user. Under user-id remapping that user is
  // the same number inside the container and an offset number on the host: the first id of the
  // remapped range (read by the daemon section) plus the user's own.
  const gatewayOwner =
    hostUserns(input.spec) === "remap"
      ? `GW_UID=$(( \${USERNS_BASE} + ${GATEWAY_UID} ))
chown -R "$GW_UID:$GW_UID" "$GW_NEXT/gateway-secrets"`
      : `chown -R ${GATEWAY_UID}:${GATEWAY_UID} "$GW_NEXT/gateway-secrets"`;
  const shaFiles = [
    '"$GW_NEXT/gateway.env"',
    '"$GW_NEXT/docker-compose.gateway.yml"',
    ...input.secretFiles.map((f) => `"$GW_NEXT/gateway-secrets/${f.name}"`),
  ].join(" ");
  // The wait for /healthz, used for the new release and again for a rollback.
  const waitHealthy = (var_: string) => `${var_}=no
for _ in $(seq 1 30); do
  if docker exec gateway node -e "fetch('http://127.0.0.1:8787/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; then
    ${var_}=yes
    break
  fi
  sleep 2
done`;
  return `
# ── gateway: the coordination server and its sign-in (${host}) ───────────────
# A ROLLOUT, not a rewrite (the \`gateway_rollout\` machine, host/gateway-rollout-lifecycle.ts):
# the new files are STAGED beside the live ones, the image is pulled, and only then do
# they replace the live ones. The previous release's files are kept until the new one answers,
# so a release that never does is replaced by the one that did.
# Credentials as 0400 files, never in the compose file, an environment entry,
# cloud-init or a stack output.
GW_NEXT="$DIR/.gateway-next"
GW_PREV="$DIR/.gateway-prev"
GW_SWAP="$DIR/.gateway-swapping"
umask 077
# A run that died while the live files were being replaced left this mark (below): the files
# of the release that was live are in $GW_PREV, so they go back before anything else happens.
if [ -f "$GW_SWAP" ]; then
  if [ -f "$GW_PREV/gateway.env" ] && [ -f "$GW_PREV/docker-compose.gateway.yml" ] && [ -d "$GW_PREV/gateway-secrets" ]; then
    rm -rf "$DIR/gateway-secrets"
    cp -a "$GW_PREV/gateway-secrets" "$DIR/gateway-secrets"
    cp -a "$GW_PREV/gateway.env" "$GW_PREV/docker-compose.gateway.yml" "$DIR/"
    echo "gateway: recovered the files of the release that was live (a swap was cut short)"
  fi
  rm -f "$GW_SWAP"
fi
rm -rf "$GW_NEXT"
install -d -m 0700 "$GW_NEXT" "$GW_NEXT/gateway-secrets"
cat > "$GW_NEXT/gateway.env" <<'${EOF_MARK}'
${input.envFile.replace(/\n$/, "")}
${EOF_MARK}
${secretWrites ? `${secretWrites}\n` : ""}${gatewayOwner}
chmod 0400 "$GW_NEXT/gateway-secrets/"*
umask 022
cat > "$GW_NEXT/docker-compose.gateway.yml" <<'${EOF_MARK}'
${input.compose.replace(/\n$/, "")}
${EOF_MARK}
echo "gateway-rollout: staged"
GW_PULLED=yes
${pull}${besidesPull}if [ "$GW_PULLED" != yes ]; then
  rm -rf "$GW_NEXT"
  echo "gateway-rollout: current"
  echo "::error::gateway: ${machineImage ? `the image is not on this machine (build it with hq host images --host ${input.spec.id})` : "the image was not pulled, or its signature was refused (above)"}; nothing was changed and the running release keeps serving" >&2
  exit 1
fi
${renderClusterGuard(input.spec)}GW_IMAGE_REF=$(cd "$GW_NEXT" && ${compose} config --images gateway | head -n 1)
GW_ENV_SHA=$(cat ${shaFiles} | sha256sum | cut -d' ' -f1)
GW_HAVE_SHA=$(docker inspect gateway --format '{{ index .Config.Labels "net.clanker.factory/env-sha256" }}' 2>/dev/null || true)
GW_HAVE_RUNNING=${running}
GW_WANT_IMAGE=$(docker image inspect "$GW_IMAGE_REF" --format '{{ .Id }}' 2>/dev/null || true)
GW_HAVE_IMAGE=$(docker inspect gateway --format '{{ .Image }}' 2>/dev/null || true)
GW_HAVE_REF=$(docker inspect gateway --format '{{ .Config.Image }}' 2>/dev/null || true)
GW_APPLIED=no
GW_CAN_ROLL_BACK=no
if [ "$GW_HAVE_SHA" = "$GW_ENV_SHA" ] && [ "$GW_HAVE_RUNNING" = "true" ] && [ -n "$GW_WANT_IMAGE" ] && [ "$GW_HAVE_IMAGE" = "$GW_WANT_IMAGE" ]; then
  rm -rf "$GW_NEXT"
  echo "gateway-rollout: current"
  # /healthz answers while SQLite is broken (a full disk: SQLITE_IOERR_SHMSIZE
  # on every request); a server that logged it recently is
  # restarted now that the disk hygiene above has run — its state is the
  # volume, the app's long poll reconnects.
  if docker logs --since 15m gateway 2>&1 | grep -q 'SQLITE_IOERR'; then
    echo "gateway: restarting — SQLite I/O errors in the last 15 minutes"
    docker restart gateway >/dev/null
  else
    echo "gateway: up to date"
  fi
else
  # Keep the release that is live now, if there is one and its image is still on this host.
  GW_APPLIED=yes
  rm -rf "$GW_PREV"
  if [ -f "$DIR/gateway.env" ] && [ -f "$DIR/docker-compose.gateway.yml" ] && [ -d "$DIR/gateway-secrets" ] \\
    && [ -n "$GW_HAVE_IMAGE" ] && docker image inspect "$GW_HAVE_IMAGE" >/dev/null 2>&1; then
    install -d -m 0700 "$GW_PREV"
    cp -a "$DIR/gateway.env" "$DIR/docker-compose.gateway.yml" "$DIR/gateway-secrets" "$GW_PREV/"
    GW_CAN_ROLL_BACK=yes
  fi
  # While the three files are replaced the kept copy is the only whole release: the mark says so.
  if [ "$GW_CAN_ROLL_BACK" = yes ]; then : > "$GW_SWAP"; fi
  rm -rf "$DIR/gateway-secrets"
  mv "$GW_NEXT/gateway-secrets" "$DIR/gateway-secrets"
  mv -f "$GW_NEXT/gateway.env" "$DIR/gateway.env"
  mv -f "$GW_NEXT/docker-compose.gateway.yml" "$DIR/docker-compose.gateway.yml"
  rm -f "$GW_SWAP"
  rmdir "$GW_NEXT"
  echo "gateway-rollout: rolling"
  ( cd "$DIR" && FACTORY_GATEWAY_ENV_SHA="$GW_ENV_SHA" ${compose} up -d --force-recreate --remove-orphans )
  echo "gateway: started (${host})"
fi
# Wait for it to answer, so a converge that reports success left a server
# that answers (the image's own health check is the same request).
${waitHealthy("GW_HEALTHY")}
if [ "$GW_HEALTHY" = yes ]; then
  if [ "$GW_APPLIED" = yes ]; then echo "gateway-rollout: healthy"; fi
  echo "gateway: healthy"
  rm -rf "$GW_PREV"
else
  echo "::error::gateway did not answer /healthz within 60 s" >&2
  docker logs --tail 40 gateway 2>&1 || true
  # Nothing was replaced (the release that is running is the one that was wanted): nothing to undo.
  if [ "$GW_APPLIED" != yes ]; then
    exit 1
  fi
  GW_NEW_TAG="\${GW_IMAGE_REF##*:}"
  GW_OLD_TAG="\${GW_HAVE_REF##*:}"
  if [ "$GW_CAN_ROLL_BACK" = yes ]; then
    echo "gateway-rollout: rolling_back"
    rm -rf "$DIR/gateway-secrets"
    cp -a "$GW_PREV/gateway-secrets" "$DIR/gateway-secrets"
    cp -a "$GW_PREV/gateway.env" "$GW_PREV/docker-compose.gateway.yml" "$DIR/"
    rm -rf "$GW_PREV"
    ( cd "$DIR" && FACTORY_GATEWAY_ENV_SHA="$GW_HAVE_SHA" ${compose} up -d --force-recreate --remove-orphans ) || true
${waitHealthy("    GW_BACK")}
    if [ "$GW_BACK" = yes ]; then
      echo "gateway-rollout: rolled_back"
      echo "::error::gateway release $GW_NEW_TAG failed its health check; rolled back to $GW_OLD_TAG, which answers — fix $GW_NEW_TAG (gateway.imageTag) and converge again" >&2
    else
      echo "gateway-rollout: down"
      echo "::error::gateway release $GW_NEW_TAG failed its health check, and the release rolled back to $GW_OLD_TAG did not answer either; the gateway is DOWN" >&2
      docker logs --tail 40 gateway 2>&1 || true
    fi
  else
    echo "gateway-rollout: down"
    echo "::error::gateway release $GW_NEW_TAG failed its health check and there is no earlier release to roll back to (a first start, or the previous image is no longer on this host); the gateway is DOWN" >&2
  fi
  exit 1
fi
# The route file is hot-reloaded by Traefik's file provider (the
# on-host name is dynamic/gateway.yml, never the fleet file). Written once
# gateway answers, so the hostname never routes to a container that is not
# up.
${TOOLS_NAME_BEFORE}${CHECK_CACHE_NAME_BEFORE}cat > "$DIR/dynamic/gateway.yml" <<'${EOF_MARK}'
${input.route.replace(/\n$/, "")}
${EOF_MARK}
${toolsNameGone(input.spec)}${checkCacheNameGone(input.spec)}${renderCheckCacheSection(input.spec)}${renderAppSection(input.spec, input.appRoute)}${renderToolsSection(input.spec)}`;
}

/**
 * A cluster node's two checks, run on the host after the files are staged and the image is pulled and
 * before anything is replaced; nothing at all on a host with no `gateway.cluster`.
 *
 *   - The host's own tailnet address, which the cluster port is published on and nowhere else: a host
 *     that cannot say it stops here, instead of publishing the port on another address.
 *   - A gateway that already holds data from before cluster mode cannot become a node (the server's
 *     cluster refuses a data directory that holds objects from a single-node run). The live
 *     \`gateway.env\` says whether this gateway was already clustered; one that was, and one that
 *     has no data yet, go on. Anything else stops with what to do.
 */
export function renderClusterGuard(spec: HostSpec): string {
  if (!spec.gateway?.cluster) return "";
  return `GW_CLUSTER_BIND=$(tailscale ip -4 2>/dev/null | head -n 1 || true)
if [ -z "$GW_CLUSTER_BIND" ]; then
  rm -rf "$GW_NEXT"
  echo "gateway-rollout: current"
  echo "::error::gateway.cluster: this host has no tailnet address to publish the cluster port on (tailscale ip -4 answered nothing); nothing was changed" >&2
  exit 1
fi
export ${GATEWAY_CLUSTER_BIND_VAR}="$GW_CLUSTER_BIND"
GW_LIVE_CLUSTERED=no
if [ -f "$DIR/gateway.env" ] && grep -q '^GATEWAY_CLUSTER_BUCKET=' "$DIR/gateway.env"; then
  GW_LIVE_CLUSTERED=yes
fi
if [ "$GW_LIVE_CLUSTERED" != yes ]; then
  GW_VOLUME_DIR=$(docker volume inspect ${GATEWAY_DATA_VOLUME} --format '{{ .Mountpoint }}' 2>/dev/null || true)
  if [ -n "$GW_VOLUME_DIR" ] && [ -n "$(find "$GW_VOLUME_DIR" -type f -print -quit 2>/dev/null)" ]; then
    rm -rf "$GW_NEXT"
    echo "gateway-rollout: current"
    echo "::error::gateway.cluster: the gateway on this host already holds data (volume ${GATEWAY_DATA_VOLUME}) from before it was a cluster, and a cluster node cannot start from it. Nothing was changed and the gateway keeps serving. Create the clustered gateway on a new host, or on a new volume, and move your people to it; the old data stays where it is. Copy it first with 'hq gateway backup --host ${spec.id}', run while the spec has no gateway.cluster (docs/known-limits.md, 'Backing up and restoring the gateway')" >&2
    exit 1
  fi
fi
`;
}

/**
 * The web app's half of the gateway section. On a host that serves the app
 * (`gateway.app.serve: host`) the SAME container answers the app on a second
 * port: the route is written only once that port answers the sign-in page (the
 * one page that needs no session and no gateway call), so the app's name never
 * routes to nothing. An image from before the app was built into it ignores
 * the app settings and listens on no such port: that is a failed converge that
 * says which release is needed, not a route to a dead port. On every other
 * host the route file is removed, so turning the option off takes the route
 * with it.
 */
export function renderAppSection(
  spec: HostSpec,
  appRoute: string | undefined,
): string {
  if (!hostServesApp(spec))
    return `# The web app is served elsewhere (\`gateway.app.serve\` is not \`host\`): no route
# for it here, and one left by an earlier setting goes.
rm -f "$DIR/dynamic/app.yml"
`;
  const name = appHostname(spec);
  const tag = spec.gateway!.imageTag;
  // A tailnet device reaches the container itself: the app is checked the same way, and no route is written.
  const routed = appRoute !== undefined;
  return `# ── the web app, served by this host (${name}) ────────────────────────────────
GW_APP=no
for _ in $(seq 1 15); do
  if docker exec gateway node -e "fetch('http://127.0.0.1:${GATEWAY_APP_PORT}/login').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2>/dev/null; then
    GW_APP=yes
    break
  fi
  sleep 2
done
if [ "$GW_APP" != yes ]; then
  rm -f "$DIR/dynamic/app.yml"
  echo "::error::gateway.app.serve is host, but the gateway image at tag ${tag} does not answer the app on port ${GATEWAY_APP_PORT} — it needs a release that carries the app (gateway.imageTag); ${name} is ${routed ? "not routed" : "not served"}" >&2
  docker logs --tail 40 gateway 2>&1 || true
  exit 1
fi
echo "gateway: the app answers (${name})"
${
  routed
    ? `cat > "$DIR/dynamic/app.yml" <<'${EOF_MARK}'
${appRoute.replace(/\n$/, "")}
${EOF_MARK}
`
    : `# The tailnet device serves the app itself (ingress.provider: tailnet): Traefik routes nothing for it.
rm -f "$DIR/dynamic/app.yml"
`
}`;
}

/** The sysbox-ce release `host converge --sysbox` installs, as the pin file names it (`server.files.sysbox`). */
const SYSBOX = ENGINE_SOURCES.server.files.sysbox;
function sysboxAmd64(): { url: string; sha256: string } {
  const asset = SYSBOX.amd64;
  if (!asset?.sha256)
    throw new Error(
      "images/sources.json: server.files.sysbox needs an amd64 asset with a sha256",
    );
  return { url: asset.url, sha256: asset.sha256 };
}
const SYSBOX_AMD64 = sysboxAmd64();
/** The sha256 of the package: the converge refuses a download that does not match it. */
export const SYSBOX_SHA256 = SYSBOX_AMD64.sha256;

/**
 * sysbox-runc, opt-in. The daemon.json pre-seeding exists because the sysbox package refuses to
 * configure a daemon that has containers and no \`bip\`/\`default-address-pools\`,
 * and the reload-not-restart keeps every engineer's container up.
 */
export function renderSysboxInstall(): string {
  return `
# ── sysbox-runc (opt-in) ──────────────────────────────────────────────────────
SYSBOX_VERSION=${shellQuote(SYSBOX.version)}
has_sysbox() { docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q 'sysbox-runc'; }
SYSBOX_HAS=$(dpkg-query -W -f '\${Version}' sysbox-ce 2>/dev/null || true)
SYSBOX_USERS=$(docker ps -aq | xargs -r docker inspect --format '{{.HostConfig.Runtime}} {{.Name}}' | sed -n 's/^sysbox-runc //p' | tr '\n' ' ')
if has_sysbox && [ "\${SYSBOX_HAS%%-*}" = "$SYSBOX_VERSION" ]; then
  echo "sysbox-runc: already registered"
elif has_sysbox && [ -n "$SYSBOX_USERS" ]; then
  # The package replaces the daemons those containers' files go through.
  echo "::warning::sysbox-runc is \${SYSBOX_HAS:-another version}, not $SYSBOX_VERSION, and these containers run under it: $SYSBOX_USERS- remove them (their volumes stay), converge again, and provision them"
else
  . /etc/os-release
  # Sysbox needs Ubuntu 24.04 on kernel >= 6.8 to run without shiftfs; below
  # that it needs a module we do not build, so refuse rather than half-install.
  if [ "\${VERSION_ID:-}" != "24.04" ]; then
    echo "::error::sysbox install expects Ubuntu 24.04, found \${VERSION_ID:-unknown}" >&2
    exit 1
  fi
  # The package is installed as root, so it is fetched into a private folder
  # and checked against the digest pinned in images/sources.json BEFORE anything on the
  # host is touched: a download that does not match is refused, never installed.
  SYSBOX_SHA256=${shellQuote(SYSBOX_SHA256)}
  SYSBOX_DIR=$(mktemp -d)
  chmod 755 "$SYSBOX_DIR"
  SYSBOX_PKG="$SYSBOX_DIR/sysbox-ce_\${SYSBOX_VERSION}.linux_amd64.deb"
  curl -fsSL -o "$SYSBOX_PKG" ${shellQuote(SYSBOX_AMD64.url)}
  if ! echo "$SYSBOX_SHA256  $SYSBOX_PKG" | sha256sum -c - >/dev/null 2>&1; then
    echo "::error::the sysbox package does not match its pinned sha256 $SYSBOX_SHA256 (got $(sha256sum "$SYSBOX_PKG" | cut -d' ' -f1)); nothing was installed" >&2
    rm -rf "$SYSBOX_DIR"
    exit 1
  fi
  DOCKER_CONFIG="/etc/docker/daemon.json"
  CONTAINER_COUNT=$(docker ps -aq | wc -l | tr -d '[:space:]')
  if [ "\${CONTAINER_COUNT:-0}" -gt 0 ]; then
    if [ -f "$DOCKER_CONFIG" ] && ! jq empty "$DOCKER_CONFIG" >/dev/null 2>&1; then
      echo "::error::Docker daemon config is not valid JSON: $DOCKER_CONFIG" >&2
      exit 1
    fi
    TMP_DOCKER_CONFIG=$(mktemp)
    if [ -f "$DOCKER_CONFIG" ]; then
      jq '
        if ((.bip? // "") | tostring | length) > 0 then . else . + {"bip": "172.20.0.1/16"} end
        | if ((."default-address-pools"? // []) | length) > 0 then . else . + {"default-address-pools": [{"base": "172.25.0.0/16", "size": 24}]} end
      ' "$DOCKER_CONFIG" > "$TMP_DOCKER_CONFIG"
    else
      jq -n '{"bip": "172.20.0.1/16", "default-address-pools": [{"base": "172.25.0.0/16", "size": 24}]}' > "$TMP_DOCKER_CONFIG"
    fi
    install -o root -g root -m 0644 "$TMP_DOCKER_CONFIG" "$DOCKER_CONFIG"
    rm -f "$TMP_DOCKER_CONFIG"
    echo "sysbox: Docker has \${CONTAINER_COUNT} container(s); network defaults seeded without a restart"
  fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$SYSBOX_PKG"
  rm -rf "$SYSBOX_DIR"
  systemctl enable --now sysbox 2>/dev/null || true
  # \`runtimes\` alone is live-reloadable: SIGHUP before a restart.
  if [ "\${CONTAINER_COUNT:-0}" -gt 0 ]; then
    systemctl reload docker
  else
    systemctl reload docker || systemctl restart docker
  fi
  if has_sysbox; then
    echo "sysbox-runc: registered"
  else
    echo "::error::sysbox-runc is not in 'docker info' Runtimes after install" >&2
    journalctl -u sysbox --no-pager -n 40 || true
    exit 1
  fi
fi
`;
}
