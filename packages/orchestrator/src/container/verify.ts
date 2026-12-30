import { createHash } from "node:crypto";
import { usesPrivateNetwork } from "../providers/access/index.js";
import { ingressProvider } from "../providers/ingress/index.js";
import type { ResolvedManifest } from "../schema/resolved.js";
import type { HostSpec } from "../schema/host.js";
import { assessKeyExchange } from "./key-exchange.js";
import { shellQuote } from "../host/converge.js";
import type { SshRunner, SshTarget } from "../transport/ssh.js";
import type { FetchLike } from "../providers/ingress/cloudflare-tunnel.js";
import type { ContainerPlan, PodMemberPlan, PodPlan } from "../plan.js";
import type { ContainerPaths } from "./layout.js";
import { containerName } from "../runtime/compose/render.js";
import {
  REDIS_REST_SERVICE,
  REDIS_SERVICE,
  S3_SERVICE,
  wantsRedisRest,
  composeServiceKey,
} from "../pod/build.js";
import { POD_STATE_DIR } from "./env.js";
import { frontNetwork, TRAEFIK_CONTAINER } from "./front-network.js";
import { podEgress, podWantsEgress } from "./egress.js";
import { POD_FRONT_DOOR_PORT } from "../schema/fleet.js";
import { portAuth } from "../pod/routes.js";
import { podGateDefaults } from "../schema/gateway-config.js";
import { isLoopbackName, webOrigin } from "../schema/origin.js";
import { servesOnTailnet } from "../schema/tailnet.js";
import { machineProvider } from "../providers/machine/index.js";
import type { ContainerEngineId } from "../schema/host.js";
import { sysboxRefusal } from "../runtime/compose/engine.js";
import { URL_PATH_MESSAGE, URL_PATH_PATTERN } from "../schema/safe.js";

/**
 * The checks that turn a SILENTLY-DEAD environment into a FAILED run.
 * Each is a small remote script
 * whose output is parsed here, so the decision — fail, warn, pass — is in
 * TypeScript and under test, and the script is pinned by the same test.
 *
 *   1. Traefik, on the host, with the Host header and the manifest's default
 *      health path: a 404 means Traefik has no router for the hostname (the
 *      route file was not written or not loaded) and 000 means Traefik itself
 *      is unreachable. 200/401/403/502/503 all mean "a router exists and
 *      forwards" — the backend may still be booting — so those pass and only
 *      404/000 after the window FAILS.
 *   2. Tailscale + sshd, via `docker exec`: the device must be online under
 *      the rendered name and sshd must listen on :22, or nobody can reach the
 *      box. A FAIL on a Tailscale host; skipped on a host with `access.provider: none`.
 *   3. The public probe, from the runner through the tunnel, AFTER the
 *      container's DNS is published (`verifyPublicRoute`, a separate step
 *      because the hostname does not resolve before then):
 *      `https://{hostnames.default}{ports[default].health ?? "/"}` must
 *      answer HTTP 200 — exactly 200, the way the legacy smoke asserted
 *      `/api/health/ready` — or, on a port behind the sign-in gate (every
 *      public port but `auth: none`), the gate's own 302 to the
 *      app's `/auth/pod?next=`: the route exists and the gate is on, and
 *      the APP's liveness is the in-`net` member probe's question (4 below
 *      for a pod). Every public default port is probed; a listener that
 *      never answers is the "provisioned but dead" case this probe exists to catch,
 *      and `public: false` is the only opt-out.
 *   0. Before any of them, the entrypoint's BOOTSTRAP markers (`healthy`, `booted`)
 *      (`bootstrapProbeScript`, `/run/factory/healthy`): compose
 *      returns as soon as the process starts, while the clone, the lifecycle
 *      hooks (a cold `pnpm install --frozen-lockfile` on an empty volume) and factory-start run
 *      synchronously inside it. Probing the app before that ends turns a
 *      legitimate first boot into a window of 502s and a FAILED run; so
 *      verify waits, bounded, for the marker — and when it never comes,
 *      prints the container's non-secret state (`containerDiagnosticsScript`)
 *      before failing. A pod waits for EVERY member the same way.
 *   4. `features.innerDocker`: the host's runtimes are PROBED before the
 *      compose is rendered; `sysbox-runc` is set when present and a WARNING
 *      is logged otherwise — never a failure (losing local-ci is better than
 *      losing the environment). NEVER for a pod member: one
 *      shared network namespace, no inner daemon — a warning, `runtime:`
 *      unset.
 *
 * THE POD (`verifyPod`, `verifySelect`): the same probes aimed at
 * the pod's shape. Traefik answers the ONE apex, and its LOADED file points
 * at the SELECTED member's default port on `dev-{user}-net-1`
 * (`apexTargetScript` — the Host probe cannot tell which container
 * answered, every member's routes name the same target). The tailnet device
 * is `net`'s: exact name, and no sshd (`net` is a pause container; every
 * member's sshd is on its own port). Every member listens on its port in
 * the shared namespace (`memberPortProbeScript`: ONE `ss -tln` inside
 * `net`, which sees every member's sockets). The `:22` front door REDIRECTs
 * to the selected member's port (`frontDoorProbeScript`). And every
 * member's `HostConfig.NetworkMode` is `container:<net's CURRENT id>`
 * (`namespaceCheckScript`): a member created against a `net` that has since
 * been recreated sits in a dead namespace — unreachable, and invisible to
 * the port probe — so it is healed ONCE with a per-service
 * `--force-recreate --no-deps` (`healMembersScript`) and re-checked.
 * `SandboxKey` is NOT populated for a joined container; `NetworkMode`
 * carries the id of the container whose namespace was joined at creation,
 * which is exactly the question.
 */
export const TRAEFIK_PROBE_ATTEMPTS = 30;
export const TRAEFIK_PROBE_DELAY_S = 2;
const TAILSCALE_PROBE_ATTEMPTS = 18;
const TAILSCALE_PROBE_DELAY_S = 5;
const PUBLIC_PROBE_ATTEMPTS = 30;
const PUBLIC_PROBE_DELAY_MS = 5_000;
/**
 * The entrypoint's bootstrap markers (images/entrypoint.sh `mark_bootstrap`):
 * `healthy` = the boot finished AND factory-start brought every window up;
 * `booted` = the boot finished (factory-start may have failed);
 * (`bootstrap.ready`, which the image also writes, is not read here.)
 */
export const BOOTSTRAP_HEALTHY_PATH = "/run/factory/healthy";
export const BOOTSTRAP_BOOTED_PATH = "/run/factory/booted";
// Bootstrap must be quick once a persistent runtime dependency tree exists.
// Keep a bounded recovery window for a genuinely empty volume, but do not
// let a stuck dependency install consume the workflow's entire hour.
export const BOOTSTRAP_PROBE_ATTEMPTS = 120;
export const BOOTSTRAP_PROBE_DELAY_S = 5;
/** The member-port window: the same 90s the tailnet+sshd wait has, since a member's sshd starts after `net` is healthy. */
export const MEMBER_PORT_PROBE_ATTEMPTS = 18;
export const MEMBER_PORT_PROBE_DELAY_S = 5;
/**
 * The member-HEALTH window: separate from and after the port window above —
 * sshd listening only proves the container booted, not that factory-start's
 * Procfile.dev stack actually came up inside it. Matches PUBLIC_PROBE's
 * total budget (150s) since the same "app may still be booting" reasoning
 * applies, just reached over the shared namespace instead of the tunnel.
 */
export const MEMBER_HEALTH_PROBE_ATTEMPTS = 30;
export const MEMBER_HEALTH_PROBE_DELAY_S = 5;
/** Written by images/entrypoint.sh's write_factory_start_status after factory-start's synchronous boot pass. */
export const FACTORY_START_STATUS_PATH = "/run/factory/factory-start.status";

/** The nat chain `images/bin/factory-pod-front` writes — the pod's `:22` front door. */
const FRONT_DOOR_CHAIN = "FACTORY_FRONT";
/** The filter chain `images/bin/factory-pod-front` writes — ssh ports only from loopback and the tailnet. */
const SSH_GUARD_CHAIN = "FACTORY_SSH_IN";
/** The pod's outbound chain in `net` (`images/entrypoint.sh` `egress_lockdown_apply`). */
const EGRESS_CHAIN = "FACTORY_EGRESS";

/** A probe path: a leading `/`, and (a second fence behind the schema's `UrlPath`) URL characters only. */
function probePath(healthPath: string): string {
  const path = healthPath.startsWith("/") ? healthPath : `/${healthPath}`;
  if (!URL_PATH_PATTERN.test(path))
    throw new Error(
      `health path ${JSON.stringify(path.slice(0, 80))} is not a URL path: ${URL_PATH_MESSAGE}`,
    );
  return path;
}

/**
 * Where the host's Traefik answers, as the host itself reaches it: `localhost:80` on a server, and the
 * loopback port a machine host names (`transport.local.port`) on one.
 */
export function traefikOrigin(spec: HostSpec): string {
  const bind = machineProvider(spec).webBind(spec);
  if (!bind) return "localhost:80";
  const port = bind.slice(bind.lastIndexOf(":") + 1);
  return `localhost:${port}`;
}

/** Prints `traefik-code=<http code>` once a router answers, or after the window. */
export function traefikProbeScript(
  hostname: string,
  healthPath = "/",
  origin = "localhost:80",
): string {
  const path = probePath(healthPath);
  // The Host header and the URL are each ONE single-quoted word: a health path
  // is a member's text, and nothing in it may be read by the host's shell.
  const hostHeader = shellQuote(`Host: ${hostname}`);
  const url = shellQuote(`http://${origin}${path}`);
  return `set -u
CODE=000
for i in $(seq 1 ${TRAEFIK_PROBE_ATTEMPTS}); do
  CODE=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H ${hostHeader} ${url} 2>/dev/null || echo 000)
  if [ "$CODE" != "404" ] && [ "$CODE" != "000" ]; then break; fi
  sleep ${TRAEFIK_PROBE_DELAY_S}
done
echo "traefik-code=$CODE"
if [ "$CODE" = "404" ] || [ "$CODE" = "000" ]; then
  echo "--- traefik logs ---"; docker logs traefik --tail 30 2>&1 || true
fi
`;
}

export function parseTraefikProbe(output: string): {
  code: string;
  routed: boolean;
} {
  const m = /^traefik-code=(\d{3})$/m.exec(output);
  const code = m?.[1] ?? "000";
  return { code, routed: code !== "404" && code !== "000" };
}

/**
 * Prints `ts-hostname=`, `ts-online=`, `ts-ip=`, `sshd=` for the container.
 * `requireSshd: false` (the pod's `net`, which runs no sshd — every member's
 * sshd is on its own port, `memberPortProbeScript`) drops the `:22` check
 * from the wait and prints `sshd=skipped`; the default is byte-identical to
 * the single-container script.
 */
export function tailscaleProbeScript(
  container: string,
  opts: { requireSshd?: boolean } = {},
): string {
  const c = shellQuote(container);
  const requireSshd = opts.requireSshd ?? true;
  const sshdProbe = requireSshd
    ? `  if docker exec ${c} ss -tln 2>/dev/null | grep -q ':22 '; then SSHD=true; else SSHD=false; fi
`
    : "";
  const sshdCond = requireSshd ? ` && [ "$SSHD" = "true" ]` : "";
  const sshdLine = requireSshd
    ? `if [ "$SSHD" = "true" ]; then echo "sshd=listening"; else echo "sshd=missing"; fi`
    : `echo "sshd=skipped"`;
  return `set -u
ONLINE=false; HOST=""; IP=""; BACKEND=""; SSHD=false
for i in $(seq 1 ${TAILSCALE_PROBE_ATTEMPTS}); do
  J=$(docker exec ${c} tailscale status --json 2>/dev/null || echo '{}')
  # The name the tailnet gave the node is the first label of its DNS name: a stale device holding the
  # wanted name makes it "name-1", while the node's own HostName stays "name".
  HOST=$(printf '%s' "$J" | jq -r '(((.Self.DNSName // "") | split(".")[0]) | ascii_downcase) as $d | if $d == "" then (.Self.HostName // "") else $d end' 2>/dev/null || true)
  ONLINE=$(printf '%s' "$J" | jq -r '.Self.Online // false' 2>/dev/null || echo false)
  IP=$(printf '%s' "$J" | jq -r '.TailscaleIPs[0] // ""' 2>/dev/null || true)
  BACKEND=$(printf '%s' "$J" | jq -r '.BackendState // ""' 2>/dev/null || true)
${sshdProbe}  # In the container build, tailscaled can report Self.Online=false while
  # BackendState=Running and the node has its assigned tailnet IP. The runner
  # has already confirmed the exact device is online through the Tailscale API;
  # use the daemon's stable local state here rather than waiting out a false
  # negative from the CLI's Self.Online field.
  if { [ "$ONLINE" = "true" ] || [ "$BACKEND" = "Running" ]; } &&
    [ -n "$IP" ]${sshdCond}; then
    ONLINE=true
    break
  fi
  sleep ${TAILSCALE_PROBE_DELAY_S}
done
echo "ts-hostname=$HOST"
echo "ts-online=$ONLINE"
echo "ts-ip=$IP"
echo "ts-backend=$BACKEND"
# The client's version and each peer's session protocol, on ONE line (key-exchange.ts reads it).
printf 'ts-status=%s\\n' "$(printf '%s' "$J" | jq -c '{Version: (.Version // ""), BackendState: (.BackendState // ""), Peer: ((.Peer // {}) | map_values({HostName: (.HostName // ""), DNSName: (.DNSName // ""), Protocol: (.Protocol // "")}))}' 2>/dev/null || echo '{}')"
${sshdLine}
`;
}

/**
 * Prints non-secret process/container state when a container never becomes
 * ready — compose status, a bounded log tail, processes and listeners. Never
 * the env file. `container` defaults to the v1 `app` container; a pod names
 * the member.
 */
export function containerDiagnosticsScript(
  project: string,
  container: string = containerName(project),
): string {
  const p = shellQuote(project);
  const c = shellQuote(container);
  return `set -u
echo "--- app compose status ---"
docker compose -p ${p} ps 2>&1 || true
echo "--- app container logs (tail 160) ---"
docker logs --tail 160 ${c} 2>&1 || true
echo "--- app processes and listeners ---"
docker exec ${c} sh -lc 'ps -ef; echo "--- listeners ---"; ss -ltnp 2>/dev/null || true' 2>&1 || true
`;
}

/**
 * Waits (bounded) for the entrypoint's bootstrap markers in every named
 * container, giving up early on one that stopped running or that finished its
 * boot unhealthy. One line per container:
 * `factory-bootstrap <name> ready=<bool> running=<bool> [booted=true]`.
 *
 * `ready` = the member is healthy: `healthy` exists. `booted=true` without `ready` = the
 * boot finished and factory-start did not succeed: that is final for the boot,
 * so waiting longer would only hide it.
 */
export function bootstrapProbeScript(containers: readonly string[]): string {
  // Word-split inside the script, so no quoting: docker's own name charset.
  for (const c of containers)
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(c))
      throw new Error(`not a container name: ${JSON.stringify(c)}`);
  return `set -u
PENDING="${containers.join(" ")}"
for i in $(seq 1 ${BOOTSTRAP_PROBE_ATTEMPTS}); do
  STILL=""
  for C in $PENDING; do
    STATE=$(docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null || echo false)
    # A provision recreates the container, so a restart during the boot is the entrypoint
    # exiting: it will not become ready by waiting.
    RESTARTS=$(docker inspect -f '{{.RestartCount}}' "$C" 2>/dev/null || echo 0)
    if [ "$STATE" != "true" ]; then
      echo "factory-bootstrap $C ready=false running=false"
    elif [ "$RESTARTS" -gt 0 ] 2>/dev/null; then
      echo "factory-bootstrap $C ready=false running=true exited=true"
    else
      MARK=$(docker exec "$C" sh -c "if test -r ${shellQuote(BOOTSTRAP_HEALTHY_PATH)}; then echo healthy; elif test -r ${shellQuote(BOOTSTRAP_BOOTED_PATH)}; then echo booted; fi" 2>/dev/null || true)
      case "$MARK" in
        healthy) echo "factory-bootstrap $C ready=true running=true" ;;
        booted) echo "factory-bootstrap $C ready=false running=true booted=true" ;;
        *) STILL="$STILL $C" ;;
      esac
    fi
  done
  PENDING="$STILL"
  [ -z "$PENDING" ] && break
  sleep ${BOOTSTRAP_PROBE_DELAY_S}
done
for C in $PENDING; do echo "factory-bootstrap $C ready=false running=true"; done
`;
}

export interface BootstrapProbe {
  container: string;
  ready: boolean;
  running: boolean;
  /** The boot finished but the member is not healthy (factory-start failed). Absent when not said. */
  booted?: boolean;
  /** The entrypoint exited and the container is restarting: waiting longer changes nothing. */
  exited?: boolean;
}

export function parseBootstrapProbe(output: string): BootstrapProbe[] {
  const out: BootstrapProbe[] = [];
  for (const m of output.matchAll(
    /^factory-bootstrap (\S+) ready=(\S+) running=(\S+)(?: booted=(\S+))?(?: exited=(\S+))?$/gm,
  )) {
    out.push({
      container: m[1]!,
      ready: m[2] === "true",
      running: m[3] === "true",
      ...(m[4] !== undefined ? { booted: m[4] === "true" } : {}),
      ...(m[5] !== undefined ? { exited: m[5] === "true" } : {}),
    });
  }
  return out;
}

/**
 * The shared gate: wait for the marker in each container; on a miss, log the
 * laggard's diagnostics and FAIL naming it.
 */
async function awaitBootstrap(c: {
  project: string;
  containers: readonly string[];
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<void> {
  const { project, containers, target, deps } = c;
  if (!containers.length) return;
  const probes = parseBootstrapProbe(
    await deps.ssh.run(target, bootstrapProbeScript(containers), {
      log: deps.log,
    }),
  );
  const missing = containers.filter(
    (name) => !probes.find((p) => p.container === name)?.ready,
  );
  if (!missing.length) {
    deps.log(`verify: factory bootstrap complete in ${containers.join(", ")}`);
    return;
  }
  for (const name of missing) {
    let diagnostics = "";
    try {
      diagnostics = await deps.ssh.run(
        target,
        containerDiagnosticsScript(project, name),
        { log: deps.log },
      );
    } catch (error) {
      diagnostics = `bootstrap diagnostics failed: ${(error as Error).message}`;
    }
    if (diagnostics.trim())
      deps.log(`verify: bootstrap diagnostics for ${name}\n${diagnostics}`);
  }
  const state = (name: string) =>
    probes.find((p) => p.container === name)?.running ?? false;
  const unhealthy = missing.filter(
    (n) => probes.find((p) => p.container === n)?.booted,
  );
  const exited = missing.filter(
    (n) => probes.find((p) => p.container === n)?.exited,
  );
  const stuck = missing.filter(
    (n) => !unhealthy.includes(n) && !exited.includes(n),
  );
  const reasons: string[] = [];
  if (exited.length)
    reasons.push(
      `${exited.join(", ")}: the entrypoint exited during the boot and the container is restarting; its last lines are in the diagnostics above`,
    );
  if (unhealthy.length)
    reasons.push(
      `${unhealthy.join(", ")} finished its boot but is not healthy: factory-start did not bring every window up (its output is in ${FACTORY_START_STATUS_PATH} inside the container)`,
    );
  if (stuck.length)
    reasons.push(
      `${stuck.join(", ")} did not complete factory bootstrap within ${BOOTSTRAP_PROBE_ATTEMPTS * BOOTSTRAP_PROBE_DELAY_S}s (${stuck
        .map((n) => `${n} running: ${state(n)}`)
        .join(
          "; ",
        )}); lifecycle hooks or dependency installation may still be running, or the entrypoint exited`,
    );
  throw new VerifyError(reasons.join("; "));
}

// ── the hook report ───────────────────────────────────────────────────────
// What the entrypoint's `run_hooks` wrote this boot (`/run/factory/hooks.tsv`:
// `<list>\t<name>\t<ok|failed>\t<exit>`, the tail of a FAILED hook's output
// in `/run/factory/hooks/<list>-<i>.log`). A fatal hook that failed never
// reached the bootstrap marker, so `awaitBootstrap` already named it; this
// is for the NON-fatal ones — `lifecycle.bestEffort` in a dev-container file
// — whose failure is one `WARNING:` line in `docker logs` that no
// run would otherwise surface. Each becomes a warning on the card, with the tail.
const HOOKS_REPORT_PATH = "/run/factory/hooks.tsv";
const HOOKS_LOG_DIR = "/run/factory/hooks";

export function hookReportScript(containers: readonly string[]): string {
  for (const c of containers)
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(c))
      throw new Error(`not a container name: ${JSON.stringify(c)}`);
  // The report is read on the HOST (bash, real tabs); the container only
  // `cat`s. `i` is the hook's index within its list — the entrypoint's log
  // file name — and restarts when the list changes (lists run in sequence).
  return `set -u
TAB="$(printf '\\t')"
for C in ${containers.join(" ")}; do
  echo "factory-hooks $C begin"
  REPORT="$(docker exec "$C" cat ${shellQuote(HOOKS_REPORT_PATH)} 2>/dev/null || true)"
  i=0; prev=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    list="\${line%%$TAB*}"
    if [ "$list" != "$prev" ]; then i=0; prev="$list"; fi
    printf 'hook\\t%s\\n' "$line"
    case "$line" in *"\${TAB}failed\${TAB}"*)
      LOGF=${shellQuote(HOOKS_LOG_DIR)}/"$list-$i.log"
      if docker exec "$C" test -f "$LOGF" 2>/dev/null; then echo "hook-log-begin"; docker exec "$C" cat "$LOGF" 2>/dev/null || true; echo; echo "hook-log-end"; fi;;
    esac
    i=$((i+1))
  done <<< "$REPORT"
  echo "factory-hooks $C end"
done
`;
}

export interface HookResult {
  container: string;
  list: string;
  name: string;
  ok: boolean;
  exit: number;
  /** The last lines of a failed hook's output, when the report kept them. */
  tail?: string | undefined;
}

export function parseHookReport(output: string): HookResult[] {
  const out: HookResult[] = [];
  let container = "";
  const lines = output.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const begin = /^factory-hooks (\S+) begin$/.exec(line);
    if (begin) {
      container = begin[1]!;
      continue;
    }
    if (!container || !line.startsWith("hook\t")) continue;
    const [list, name, status, exit] = line.slice(5).split("\t");
    if (!list || !name || !status) continue;
    const r: HookResult = {
      container,
      list,
      name,
      ok: status === "ok",
      exit: Number(exit ?? "0"),
    };
    if (lines[i + 1] === "hook-log-begin") {
      const end = lines.indexOf("hook-log-end", i + 2);
      if (end !== -1) {
        r.tail = lines
          .slice(i + 2, end)
          .join("\n")
          .replace(/\n+$/, "");
        i = end;
      }
    }
    out.push(r);
  }
  return out;
}

/** The warnings the failed hooks become, one per hook: container, list, name, exit, and the tail indented. */
export function hookWarnings(results: readonly HookResult[]): string[] {
  return results
    .filter((r) => !r.ok)
    .map((r) => {
      const head = `${r.container}: hook '${r.name}' (hooks.${r.list}) failed non-fatally (exit ${r.exit}) — the container is up without it`;
      if (!r.tail) return head;
      return `${head}\n${r.tail
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n")}`;
    });
}

/** After the bootstrap gate: read every member's hook report and turn failures into warnings. */
async function collectHookWarnings(c: {
  containers: readonly string[];
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<string[]> {
  if (!c.containers.length) return [];
  let output: string;
  try {
    output = await c.deps.ssh.run(c.target, hookReportScript(c.containers), {
      log: c.deps.log,
    });
  } catch (error) {
    return [`the hook report could not be read: ${(error as Error).message}`];
  }
  const results = parseHookReport(output);
  const failed = results.filter((r) => !r.ok);
  c.deps.log(
    `verify: ${results.length} lifecycle hook(s) ran, ${failed.length} failed non-fatally`,
  );
  return hookWarnings(results);
}

export interface TailscaleProbe {
  hostname: string;
  online: boolean;
  ip: string;
  sshd: boolean;
  /** The client's status (`tailscale status --json`, reduced to the fields the key exchange is read from); absent when the probe did not print it. */
  status?: string | undefined;
}

export function parseTailscaleProbe(output: string): TailscaleProbe {
  const get = (k: string) =>
    new RegExp(`^${k}=(.*)$`, "m").exec(output)?.[1] ?? "";
  return {
    hostname: get("ts-hostname"),
    online: get("ts-online") === "true",
    ip: get("ts-ip"),
    sshd: get("sshd") === "listening",
    status: /^ts-status=(.*)$/m.exec(output)?.[1],
  };
}

/**
 * Says, for the connections a device holds, whether the key exchange is the hybrid post-quantum one
 * (key-exchange.ts). A connection that is classical, or a client that cannot show it, is a warning
 * with what to update; no connection yet is not one (the pod may simply not have been reached).
 */
function reportKeyExchange(
  ts: TailscaleProbe,
  where: string,
  deps: Pick<VerifyDeps, "log">,
  warnings: string[],
): void {
  if (ts.status === undefined) return;
  const report = assessKeyExchange(ts.status, { where });
  if (report.state === "hybrid" || report.state === "no-connection") {
    deps.log(`verify: key exchange: ${report.message}`);
    return;
  }
  warnings.push(`key exchange: ${report.message}`);
}

/** Prints the daemon's runtimes as JSON (`{}` when docker is unusable). */
export const RUNTIME_PROBE = `docker info --format '{{json .Runtimes}}' 2>/dev/null || echo '{}'`;

/**
 * `sysbox-runc` when wanted and present; undefined (with a warning)
 * otherwise. `{ pod: true }` (a pod member): NEVER `sysbox-runc`
 * — the member shares `net`'s network namespace and an inner daemon cannot
 * run there — so `features.innerDocker` is a warning and the runtime stays
 * unset, whatever the host offers.
 */
export function chooseRuntime(
  manifest: ResolvedManifest,
  runtimesJson: string,
  log: (line: string) => void,
  opts: { pod?: boolean; engine?: ContainerEngineId | undefined } = {},
): string | undefined {
  if (!manifest.features.innerDocker) return undefined;
  const refusal = sysboxRefusal(opts.engine);
  if (refusal) {
    log(
      `::warning::features.innerDocker is on in ${manifest.repo.name} but ${refusal}; running under the engine's own runtime, the inner Docker daemon will not start`,
    );
    return undefined;
  }
  if (opts.pod) {
    log(
      `::warning::features.innerDocker is on in ${manifest.repo.name} but it is a pod member — no inner Docker in a pod (one shared network namespace); running under runc, the inner Docker daemon will not start`,
    );
    return undefined;
  }
  let runtimes: Record<string, unknown> = {};
  try {
    runtimes = JSON.parse(runtimesJson.trim() || "{}") as Record<
      string,
      unknown
    >;
  } catch {
    runtimes = {};
  }
  if ("sysbox-runc" in runtimes) {
    log(
      "runtime: sysbox-runc (features.innerDocker — the inner daemon can start)",
    );
    return "sysbox-runc";
  }
  log(
    "::warning::features.innerDocker is on but the host has no sysbox-runc runtime — running under runc; the inner Docker daemon will not start (run `hq host converge --sysbox` to install it)",
  );
  return undefined;
}

// ── the pod's probes ──────────────────────────────────────────────

/**
 * ONE `ss -tln` inside `net`'s namespace (every member's sockets live
 * there), waited on until every member's sshd port listens or the window
 * ends, then one `member-port=<service>:<port>:listening|missing` line per
 * member.
 */
export function memberPortProbeScript(
  netContainer: string,
  ports: readonly { service: string; sshPort: number }[],
): string {
  const c = shellQuote(netContainer);
  const want = shellQuote(
    ports.map((p) => `${p.service}=${p.sshPort}`).join(" "),
  );
  return `set -u
WANT=${want}
L=""
for i in $(seq 1 ${MEMBER_PORT_PROBE_ATTEMPTS}); do
  L=$(docker exec ${c} ss -tln 2>/dev/null || true)
  ALL=true
  for spec in $WANT; do
    printf '%s\\n' "$L" | grep -q ":\${spec#*=} " || ALL=false
  done
  if [ "$ALL" = "true" ]; then break; fi
  sleep ${MEMBER_PORT_PROBE_DELAY_S}
done
for spec in $WANT; do
  if printf '%s\\n' "$L" | grep -q ":\${spec#*=} "; then
    echo "member-port=\${spec%%=*}:\${spec#*=}:listening"
  else
    echo "member-port=\${spec%%=*}:\${spec#*=}:missing"
  fi
done
`;
}

export interface MemberPortProbe {
  service: string;
  sshPort: number;
  listening: boolean;
}

export function parseMemberPortProbe(output: string): MemberPortProbe[] {
  const out: MemberPortProbe[] = [];
  for (const m of output.matchAll(
    /^member-port=([^:\n]+):(\d+):(listening|missing)$/gm,
  ))
    out.push({
      service: m[1]!,
      sshPort: Number(m[2]),
      listening: m[3] === "listening",
    });
  return out;
}

/**
 * The pod's ssh HOST KEY, so a person can pin it before the first connect. The
 * pod's `net` mints one ed25519 pair into the pod-state volume and every member's
 * sshd presents it, so it is the same before and after a switch or a rebuild.
 * Read from the public half only.
 */
export function podHostKeyScript(netContainer: string): string {
  return `set -u\ndocker exec ${shellQuote(netContainer)} cat ${POD_STATE_DIR}/hostkeys/ssh_host_ed25519_key.pub 2>/dev/null || true\n`;
}

/** The first `ssh-ed25519 <key>` of a public key file (a comment, if any, is dropped). */
export function parsePodHostKey(output: string): string | undefined {
  const m = /^(ssh-ed25519 [A-Za-z0-9+/]+={0,2})(?:\s.*)?$/m.exec(output);
  return m?.[1];
}

/** `SHA256:<base64, unpadded>` of the key blob: what `ssh` prints and `ssh-keygen -lf` shows. */
export function hostKeyFingerprint(key: string): string {
  const blob = Buffer.from(key.split(" ")[1] ?? "", "base64");
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/**
 * The pod's security posture, proved from outside the containers.
 *
 * `net` must answer `docker exec` first (`posture=ready`; anything else is a
 * failure, never a skip). Then, AS EACH MEMBER'S DEVELOPER USER
 * (never root: root is exempt and is the pod's own daemons):
 *
 * - tailnet: a NEW TCP connection to the tailnet's own resolver
 *   (`100.100.100.100:53`, present on every tailnet client) must be refused
 *   at once (`pod.tailnet: deny`). A refusal is the kernel's "admin
 *   prohibited"; a connection that opens is `reachable`.
 * - sudo: `sudo -n true` must fail (`pod.sudo: none`).
 *
 * `unprobed` is a member with no bash to try with: a warning, not a pass.
 */
const TAILNET_PROBE_ADDRESS = "100.100.100.100";
const TAILNET_PROBE_PORT = 53;
/** Where a cloud serves instance metadata (IPv4); the host table refuses it from every container. */
const METADATA_PROBE_ADDRESS = "169.254.169.254";
/** A literal public address (IPv4) an isolated member must not open a connection to: only the proxy is its way out. */
const ISOLATED_LITERAL_PROBE_ADDRESS = "1.1.1.1";

export function postureProbeScript(
  netContainer: string,
  members: readonly {
    service: string;
    container: string;
    user: string;
    /** A member of its own network namespace (`pod.isolated`): a literal public address must be unreachable, the proxy being its only exit. */
    isolated?: boolean | undefined;
  }[],
  want: {
    tailnet: boolean;
    sudo: boolean;
    /**
     * The host's own addresses, tried FROM each member: the
     * pod's bridge gateways, the cloud's metadata address and the host's
     * public address must refuse a new connection; the host's tailnet
     * address too unless `pod.tailnet` is `allow`. `proxyHost` is one name
     * the pod's proxy lets through, which must still open, so "everything
     * is refused" cannot pass as a proof.
     */
    reach?: { tailnetHost: boolean; proxyHost?: string | undefined };
  },
): string {
  const lines = [
    "set -u",
    // A net that does not answer `docker exec` is a failure, never a skip.
    `if docker exec ${shellQuote(netContainer)} true 2>/dev/null; then echo "posture=ready"; else echo "posture=unreadable"; exit 0; fi`,
  ];
  const reach = want.reach;
  if (reach) {
    lines.push(
      `GWS=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}' ${shellQuote(netContainer)} 2>/dev/null || true)`,
      `TSIP=$(tailscale ip -4 2>/dev/null | head -n1 || true)`,
      `PUBIP=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p' | head -n1 || true)`,
      `reach() { docker exec -u "$1" "$2" timeout 3 bash -c "exec 3<>/dev/tcp/$3/$4" >/dev/null 2>&1; }`,
      `say() { if reach "$1" "$2" "$4" "$5"; then echo "reach-probe=$3:reachable"; else echo "reach-probe=$3:refused"; fi; }`,
    );
  }
  for (const m of members) {
    const c = shellQuote(m.container);
    const u = shellQuote(m.user);
    const svc = shellQuote(m.service);
    lines.push(
      `if docker exec -u ${u} ${c} bash -c true >/dev/null 2>&1; then`,
    );
    if (want.tailnet)
      lines.push(
        `  if docker exec -u ${u} ${c} timeout 3 bash -c 'exec 3<>/dev/tcp/${TAILNET_PROBE_ADDRESS}/${TAILNET_PROBE_PORT}' >/dev/null 2>&1; then echo "tailnet-probe="${svc}":reachable"; else echo "tailnet-probe="${svc}":refused"; fi`,
      );
    if (want.sudo)
      lines.push(
        `  if docker exec -u ${u} ${c} sudo -n true >/dev/null 2>&1; then echo "sudo-probe="${svc}":allowed"; else echo "sudo-probe="${svc}":denied"; fi`,
      );
    if (reach) {
      const call = (name: string, addr: string, port: number) =>
        `say ${u} ${c} ${shellQuote(`${m.service}:${name}`)} ${addr} ${port}`;
      lines.push(
        `  for a in $GWS; do ${call("bridge", '"$a"', 22)}; done`,
        `  ${call("metadata", METADATA_PROBE_ADDRESS, 80)}`,
        `  [ -z "$PUBIP" ] || ${call("public", '"$PUBIP"', 22)}`,
      );
      // Around the proxy: its namespace has no route but the pod's own /24,
      // so a literal public address must refuse (a name goes through the proxy).
      if (m.isolated)
        lines.push(`  ${call("literal", ISOLATED_LITERAL_PROBE_ADDRESS, 443)}`);
      if (reach.tailnetHost)
        lines.push(
          `  [ -z "$TSIP" ] || ${call("tailnet-host", '"$TSIP"', 22)}`,
        );
      if (reach.proxyHost) {
        if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(reach.proxyHost))
          throw new Error(
            `not a host name: ${JSON.stringify(reach.proxyHost)}`,
          );
        lines.push(
          `  if reach ${u} ${c} ${reach.proxyHost} 443; then echo "proxy-probe="${svc}":open"; else echo "proxy-probe="${svc}":closed"; fi`,
        );
      }
    }
    lines.push("else");
    if (want.tailnet) lines.push(`  echo "tailnet-probe="${svc}":unprobed"`);
    if (want.sudo) lines.push(`  echo "sudo-probe="${svc}":unprobed"`);
    if (reach) lines.push(`  echo "reach-probe="${svc}":unprobed"`);
    lines.push("fi");
  }
  return `${lines.join("\n")}\n`;
}

export interface PostureProbe {
  /** The probe could not look (the container did not answer `docker exec`, or it said nothing): a failure. */
  unreadable: boolean;
  tailnet: { service: string; result: "reachable" | "refused" | "unprobed" }[];
  sudo: { service: string; result: "allowed" | "denied" | "unprobed" }[];
  /** `<service>:<what>` of each address a member could still open, and members with no bash to try with. */
  reach: {
    service: string;
    target: string;
    result: "reachable" | "refused" | "unprobed";
  }[];
  /** One name the proxy allows: `open` is the proof that the refusals are real. */
  proxy: { service: string; result: "open" | "closed" }[];
}

export function parsePostureProbe(output: string): PostureProbe {
  return {
    unreadable: !/^posture=ready$/m.test(output),
    tailnet: [
      ...output.matchAll(
        /^tailnet-probe=([^:\n]+):(reachable|refused|unprobed)$/gm,
      ),
    ].map((m) => ({
      service: m[1]!,
      result: m[2] as PostureProbe["tailnet"][number]["result"],
    })),
    sudo: [
      ...output.matchAll(/^sudo-probe=([^:\n]+):(allowed|denied|unprobed)$/gm),
    ].map((m) => ({
      service: m[1]!,
      result: m[2] as PostureProbe["sudo"][number]["result"],
    })),
    reach: [
      ...output.matchAll(
        /^reach-probe=([^:\n]+)(?::([^:\n]+))?:(reachable|refused|unprobed)$/gm,
      ),
    ].map((m) => ({
      service: m[1]!,
      target: m[2] ?? "",
      result: m[3] as PostureProbe["reach"][number]["result"],
    })),
    proxy: [...output.matchAll(/^proxy-probe=([^:\n]+):(open|closed)$/gm)].map(
      (m) => ({
        service: m[1]!,
        result: m[2] as PostureProbe["proxy"][number]["result"],
      }),
    ),
  };
}

/**
 * ONE probe per member of its own default port's health path, via `docker
 * exec` inside `net` (every member's port is reachable there, same as
 * `memberPortProbeScript`) — a member whose sshd listens but whose app
 * never started (factory-start failed, or its Procfile command crashed)
 * fails HERE, not silently. A PENDING set that shrinks as each member
 * answers 200, mirroring `bootstrapProbeScript`'s idiom exactly: a member
 * that succeeds early stops being re-curled by later attempts, and only
 * genuinely stuck members burn the rest of the window. One
 * `member-health=<service>:<port>:<code>` line per member, `code` "000"
 * when it never answered within the window.
 */
export interface MemberHealthTarget {
  service: string;
  port: number;
  health: string;
}

export function memberHealthProbeScript(
  netContainer: string,
  targets: readonly MemberHealthTarget[],
): string {
  const c = shellQuote(netContainer);
  for (const t of targets)
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(t.service))
      throw new Error(`not a service name: ${JSON.stringify(t.service)}`);
  const lines = targets
    .map((t) => {
      const path = probePath(t.health);
      return `${t.service}\t${t.port}\t${path}`;
    })
    .join("\n")
    .replace(/'/g, `'\\''`);
  return `set -u
TAB="$(printf '\\t')"
PENDING='${lines}'
for i in $(seq 1 ${MEMBER_HEALTH_PROBE_ATTEMPTS}); do
  STILL=""
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    svc="\${line%%"$TAB"*}"; rest="\${line#*"$TAB"}"; port="\${rest%%"$TAB"*}"; hpath="\${rest#*"$TAB"}"
    CODE=$(docker exec ${c} curl -s -m 5 -o /dev/null -w '%{http_code}' "http://localhost:$port$hpath" 2>/dev/null || echo 000)
    if [ "$CODE" = "200" ]; then
      echo "member-health=$svc:$port:200"
    else
      STILL="$STILL$line
"
    fi
  done <<< "$PENDING"
  PENDING="$STILL"
  [ -z "$PENDING" ] && break
  sleep ${MEMBER_HEALTH_PROBE_DELAY_S}
done
while IFS= read -r line; do
  [ -n "$line" ] || continue
  svc="\${line%%"$TAB"*}"; rest="\${line#*"$TAB"}"; port="\${rest%%"$TAB"*}"
  echo "member-health=$svc:$port:000"
done <<< "$PENDING"
`;
}

export interface MemberHealthProbe {
  service: string;
  port: number;
  code: string;
  healthy: boolean;
}

export function parseMemberHealthProbe(output: string): MemberHealthProbe[] {
  const out: MemberHealthProbe[] = [];
  for (const m of output.matchAll(/^member-health=([^:\n]+):(\d+):(\d{3})$/gm))
    out.push({
      service: m[1]!,
      port: Number(m[2]),
      code: m[3]!,
      healthy: m[3] === "200",
    });
  return out;
}

/**
 * The tail of a stuck member's `FACTORY_START_STATUS_PATH` — a fallback
 * DETAIL source for the health-probe failure message: "the app never
 * answered" is true either way, but "factory-start itself errored" (this
 * file's first line) vs. "factory-start reported ok, so the process it
 * started crashed on its own after boot" changes where you'd look next.
 * Best-effort: absent (a very old image, or nothing ever wrote it) prints
 * nothing rather than failing the probe on a missing file.
 */
export function factoryStartStatusScript(container: string): string {
  return `docker exec ${shellQuote(container)} cat ${shellQuote(FACTORY_START_STATUS_PATH)} 2>/dev/null || true
`;
}

/** Prints the nat rules of the front-door chain as `iptables -S` renders them (nothing when the chain is absent). */
export function frontDoorProbeScript(netContainer: string): string {
  return `set -u
docker exec ${shellQuote(netContainer)} iptables -t nat -S ${FRONT_DOOR_CHAIN} 2>/dev/null || true
`;
}

/**
 * The port the front door sends `:22` to: the `--to-ports` of the chain's
 * REDIRECT rule (phase 1), or the port of a DNAT `--to-destination` (the
 * phase-2 forward `factory-pod-front` writes for an isolated member);
 * undefined when the chain is absent or empty.
 */
export function parseFrontDoorProbe(output: string): number | undefined {
  for (const line of output.split("\n")) {
    if (!line.startsWith(`-A ${FRONT_DOOR_CHAIN} `)) continue;
    const redirect = /--to-ports (\d+)\b/.exec(line);
    if (redirect) return Number(redirect[1]);
    const dnat = /--to-destination \S*:(\d+)\b/.exec(line);
    if (dnat) return Number(dnat[1]);
  }
  return undefined;
}

/**
 * The pod's isolation as the host sees it, one line per fact: for each ssh
 * port the pod must guard, whether `net` holds the EXACT reset rule
 * (`iptables -C`); that loopback and the tailnet interface are let through
 * (a guard without them would lock the owner out); whether INPUT jumps to the
 * chain; and who is on the pod's front network. With `egress`, also whether
 * the outbound chain is in force in BOTH families: the OUTPUT jump and its last
 * rule (a reject of everything when the proxy is the boundary, a reject of the
 * tailnet interface when it is not).
 */
export function isolationProbeScript(
  netContainer: string,
  frontNetworkName: string,
  ports: readonly number[],
  tailnetIface = "tailscale0",
  egress?: { proxy: boolean },
): string {
  const net = shellQuote(netContainer);
  const chk = (rule: string) =>
    `docker exec ${net} iptables -C ${SSH_GUARD_CHAIN} ${rule} 2>/dev/null`;
  return `set -u
for p in ${ports.join(" ")}; do
  if ${chk('-p tcp --syn --dport "$p" -j REJECT --reject-with tcp-reset')}; then echo "guard-port=$p:reset"; else echo "guard-port=$p:open"; fi
done
for i in lo ${shellQuote(tailnetIface)}; do
  if docker exec ${net} iptables -C ${SSH_GUARD_CHAIN} -i "$i" -j RETURN 2>/dev/null; then echo "guard-return=$i:yes"; else echo "guard-return=$i:no"; fi
done
if docker exec ${net} iptables -C INPUT -j ${SSH_GUARD_CHAIN} 2>/dev/null; then echo hooked=yes; else echo hooked=no; fi
${egress ? egressChainLines(net, egress.proxy, tailnetIface) : ""}${frontEndpointsLine(frontNetworkName)}
`;
}

/** The two facts per family a pod's outbound chain must hold, one `egress-*=<tool>:yes|no` line each. */
function egressChainLines(
  net: string,
  proxy: boolean,
  tailnetIface: string,
): string {
  const last = proxy ? "-j REJECT" : `-o ${shellQuote(tailnetIface)} -j REJECT`;
  return ["iptables", "ip6tables"]
    .map(
      (t) =>
        `if docker exec ${net} ${t} -C OUTPUT -j ${EGRESS_CHAIN} 2>/dev/null; then echo "egress-hook=${t}:yes"; else echo "egress-hook=${t}:no"; fi
if docker exec ${net} ${t} -C ${EGRESS_CHAIN} ${last} 2>/dev/null; then echo "egress-final=${t}:yes"; else echo "egress-final=${t}:no"; fi
`,
    )
    .join("");
}

export interface IsolationProbe {
  /** Per wanted port: does the guard reset new connections to it. */
  ports: Record<number, boolean>;
  /** Per interface: is it let through the guard. */
  returns: Record<string, boolean>;
  hooked: boolean;
  /** Per family: the outbound chain's OUTPUT jump (`hook`) and its last rule (`final`). */
  egress: Record<string, { hook: boolean; final: boolean }>;
  /** Containers on the pod's front network, sorted. */
  endpoints: string[];
}

export function parseIsolationProbe(output: string): IsolationProbe {
  const probe: IsolationProbe = {
    ports: {},
    returns: {},
    hooked: false,
    egress: {},
    endpoints: [],
  };
  for (const line of output.split("\n")) {
    let m: RegExpExecArray | null;
    if ((m = /^guard-port=(\d+):(reset|open)$/.exec(line)))
      probe.ports[Number(m[1])] = m[2] === "reset";
    else if ((m = /^guard-return=(\S+):(yes|no)$/.exec(line)))
      probe.returns[m[1]!] = m[2] === "yes";
    else if ((m = /^egress-(hook|final)=(\S+):(yes|no)$/.exec(line))) {
      const fam = (probe.egress[m[2]!] ??= { hook: false, final: false });
      fam[m[1] as "hook" | "final"] = m[3] === "yes";
    } else if (line.trim() === "hooked=yes") probe.hooked = true;
    else if (line.startsWith("endpoints="))
      probe.endpoints = line
        .slice("endpoints=".length)
        .split(/\s+/)
        .filter(Boolean)
        .sort();
  }
  return probe;
}

/** Prints `endpoints=<container names>` for a project's front network (`ps --filter network=`: `network inspect` has no `.Containers` on Podman). */
export function frontEndpointsLine(frontNetworkName: string): string {
  return `echo "endpoints=$(docker ps --filter network=${shellQuote(frontNetworkName)} --format '{{.Names}}' 2>/dev/null | tr '\\n' ' ' || true)"`;
}

/** A project's front network holds its container and Traefik, and nothing else. */
function assertFrontEndpoints(
  network: string,
  container: string,
  endpoints: readonly string[],
): void {
  const want = [container, TRAEFIK_CONTAINER].sort();
  if (endpoints.join() !== want.join())
    throw new VerifyError(
      `${network} holds [${endpoints.join(", ")}], not exactly [${want.join(", ")}]: the project's network is shared or Traefik cannot reach it`,
    );
}

export async function verifyFrontNetwork(c: {
  project: string;
  container: string;
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<void> {
  const network = frontNetwork(c.project);
  const out = await c.deps.ssh.run(
    c.target,
    `set -u\n${frontEndpointsLine(network)}\n`,
    { log: c.deps.log },
  );
  assertFrontEndpoints(
    network,
    c.container,
    parseIsolationProbe(out).endpoints,
  );
  c.deps.log(
    `verify: ${network} holds ${c.container} and ${TRAEFIK_CONTAINER} only`,
  );
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether the LOADED dynamic file (`dynamic/<project>.yml`, the one Traefik
 * watches) points at `expectedUrl` — the selected member's default-port
 * URL `http://dev-{user}-net-1:<port>`. Ports are pairwise disjoint across
 * members (validate), so the URL names exactly one member. Prints
 * `apex-target=present|missing` and the file's URLs for the log.
 */
export function apexTargetScript(
  routesPath: string,
  expectedUrl: string,
): string {
  const p = shellQuote(routesPath);
  return `set -u
if [ -f ${p} ] && grep -qE ${shellQuote(`url: ${escapeRegex(expectedUrl)}$`)} ${p}; then
  echo "apex-target=present"
else
  echo "apex-target=missing"
fi
echo "apex-urls=$( { grep -oE 'url: [^ ]+' ${p} 2>/dev/null || true; } | sed 's/^url: //' | tr '\\n' ' ')"
`;
}

export function parseApexTarget(output: string): boolean {
  return /^apex-target=present$/m.test(output);
}

/** The URLs the loaded file carries (for the failure message). */
export function parseApexUrls(output: string): string[] {
  const m = /^apex-urls=(.*)$/m.exec(output);
  return (m?.[1] ?? "").split(" ").filter((x) => x.length > 0);
}

/**
 * `net`'s CURRENT id and LIVE network namespace (the `ns/net` link of its
 * pid), and for every container in the list — the members AND a
 * `services.redis` member's two sidecars and a `services.s3` member's
 * store, which join `net` the same way (never the one-shot `s3-init`: it
 * has exited, so it has no live namespace to check) —
 * its `HostConfig.NetworkMode` and its own live namespace. A container
 * joined `net`'s namespace at creation: when `net` was recreated since,
 * the mode still names the OLD id; when `net` was restarted IN PLACE (same
 * id, new namespace) only the namespace link tells.
 */
export function namespaceCheckScript(
  netContainer: string,
  memberContainers: readonly string[],
): string {
  const members = memberContainers.map((m) => shellQuote(m)).join(" ");
  return `set -u
ns_of() { pid=$(docker inspect -f '{{.State.Pid}}' "$1" 2>/dev/null || echo 0); [ "$pid" -gt 0 ] 2>/dev/null && readlink "/proc/$pid/ns/net" 2>/dev/null || true; }
NET_ID=$(docker inspect -f '{{.Id}}' ${shellQuote(netContainer)} 2>/dev/null || true)
echo "net-id=$NET_ID"
echo "net-ns=$(ns_of ${shellQuote(netContainer)})"
for c in ${members}; do
  MODE=$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$c" 2>/dev/null || true)
  echo "netns=$c:$MODE ns=$(ns_of "$c")"
done
`;
}

export interface NamespaceCheck {
  /** Empty when `net` is not a container the daemon knows. */
  netId: string;
  /** `net`'s live namespace link (`net:[…]`); empty when unknown (a fake, a stopped net). */
  netNs: string;
  members: { container: string; mode: string; ns: string }[];
  /**
   * Containers whose mode is not `container:<netId>`, or whose live
   * namespace differs from `net`'s (both known) — including ones docker
   * does not know (mode "").
   */
  stray: string[];
}

export function parseNamespaceCheck(output: string): NamespaceCheck {
  const netId = /^net-id=(.*)$/m.exec(output)?.[1] ?? "";
  const netNs = /^net-ns=(.*)$/m.exec(output)?.[1]?.trim() ?? "";
  const members: NamespaceCheck["members"] = [];
  for (const m of output.matchAll(
    /^netns=([^:\n]+):([^\n]*?)(?: ns=(\S*))?$/gm,
  ))
    members.push({ container: m[1]!, mode: m[2]!, ns: m[3] ?? "" });
  const want = netId ? `container:${netId}` : "";
  return {
    netId,
    netNs,
    members,
    stray: members
      .filter(
        (m) => !want || m.mode !== want || (netNs && m.ns && m.ns !== netNs),
      )
      .map((m) => m.container),
  };
}

/**
 * Recreate the named member services against `net`'s CURRENT namespace.
 * `--no-deps` is load-bearing: without it compose applies `--force-recreate`
 * to `net` too (a dependency), which would kill the very namespace the
 * members are being re-joined to — and every other member with it.
 */
export function healMembersScript(
  composeCmd: string,
  services: readonly string[],
): string {
  return `set -u
${composeCmd} up -d --force-recreate --no-deps ${services.map((s) => shellQuote(s)).join(" ")}
`;
}

// ── the orchestration ────────────────────────────────────────────────────────

export interface VerifyDeps {
  ssh: SshRunner;
  fetch: FetchLike;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
}

export interface VerifyResult {
  traefikCode: string;
  tailscale?: TailscaleProbe | undefined;
  publicStatus?: number | undefined;
  warnings: string[];
}

export class VerifyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyError";
  }
}

export async function verifyContainer(c: {
  spec: HostSpec;
  manifest: ResolvedManifest;
  plan: ContainerPlan;
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<VerifyResult> {
  const { spec, manifest, plan, target, deps } = c;
  const warnings: string[] = [];
  const container = containerName(plan.project);

  // 0. The entrypoint finished its synchronous work (clone, hooks,
  // factory-start) — nothing below is meaningful before that.
  await awaitBootstrap({
    project: plan.project,
    containers: [container],
    target,
    deps,
  });
  warnings.push(
    ...(await collectHookWarnings({ containers: [container], target, deps })),
  );

  // 1. Traefik on the host, and its one network with the container.
  await verifyFrontNetwork({
    project: plan.project,
    container,
    target,
    deps,
  });
  const traefik = parseTraefikProbe(
    await deps.ssh.run(
      target,
      traefikProbeScript(
        plan.hostname,
        manifest.ports.find((p) => p.default)?.health ?? "/",
        traefikOrigin(spec),
      ),
      {
        log: deps.log,
      },
    ),
  );
  if (!traefik.routed)
    throw new VerifyError(
      `Traefik is not routing ${plan.hostname} → ${container} (HTTP ${traefik.code} after ${TRAEFIK_PROBE_ATTEMPTS * TRAEFIK_PROBE_DELAY_S}s). ` +
        `A 404 means no router matched the hostname (route file not loaded?); 000 means Traefik is down. See \`docker logs traefik\` above.`,
    );
  deps.log(
    `verify: Traefik routes ${plan.hostname} → ${container} (HTTP ${traefik.code})`,
  );

  // 2. Tailscale + sshd.
  const result: VerifyResult = { traefikCode: traefik.code, warnings };
  if (usesPrivateNetwork(spec)) {
    const ts = parseTailscaleProbe(
      await deps.ssh.run(target, tailscaleProbeScript(container), {
        log: deps.log,
      }),
    );
    result.tailscale = ts;
    const want = plan.tailscaleHostname ?? "";
    if (!ts.online || !ts.ip)
      throw new VerifyError(
        `${container} did not join the tailnet within ${TAILSCALE_PROBE_ATTEMPTS * TAILSCALE_PROBE_DELAY_S}s (hostname "${ts.hostname}", online ${ts.online})`,
      );
    if (want && ts.hostname !== want)
      throw new VerifyError(
        `${container} joined the tailnet as "${ts.hostname}", not "${want}" — a stale device with that name was not removed, or the manifest's access.tailscale.hostname changed`,
      );
    if (!ts.sshd)
      throw new VerifyError(
        `sshd is not listening on :22 in ${container} — the container cannot be reached over the tailnet`,
      );
    deps.log(
      `verify: tailnet device ${ts.hostname} online at ${ts.ip}; sshd listening`,
    );
    reportKeyExchange(ts, "the container", deps, warnings);
  }

  return result;
}

/** One member of a pod under verification: its pod plan (service, container, sshPort, health, routes) and its resolved manifest. */
export interface PodVerifyMember {
  plan: PodMemberPlan;
  manifest: ResolvedManifest;
}

interface PodMemberVerify {
  slug: string;
  service: string;
  container: string;
  sshPort: number;
  listening: boolean;
  /** `joined` on the first check; `healed` when the member was recreated into `net`'s current namespace; `isolated` for a member of its own namespace (`pod.isolated`). */
  netns: "joined" | "healed" | "isolated";
  /**
   * Its own default port answered HTTP 200 at `health` — undefined when the
   * member declares no `health` path (nothing to probe, not a failure).
   */
  healthy?: boolean | undefined;
}

export interface PodVerifyResult extends VerifyResult {
  selected: string;
  /** The selected member's default-port URL the loaded file points at. */
  apexTarget: string;
  /** The port the `:22` front door sends to (the selected member's `sshPort`). */
  frontDoor: number;
  /** The pod's ssh host key (`ssh-ed25519 <key>`), when `net` could be asked: what a person pins before the first connect. */
  hostKey?: string;
  members: PodMemberVerify[];
}

/** The selected member's default port and its URL on `net` — what the loaded Traefik file must name. */
function podApexTarget(
  pod: PodPlan,
  member: PodVerifyMember,
): { port: number; url: string } {
  const def = member.manifest.ports.find((p) => p.default);
  if (!def)
    throw new VerifyError(
      `pod ${pod.project}: member ${member.plan.slug} has no default port`,
    );
  return { port: def.port, url: `http://${pod.net}:${def.port}` };
}

export function selectedMember(
  pod: PodPlan,
  members: readonly PodVerifyMember[],
): PodVerifyMember {
  const m = members.find((x) => x.plan.slug === pod.selected);
  if (!m)
    throw new VerifyError(
      `pod ${pod.project}: the selected member ${pod.selected} is not among the verified members (${members.map((x) => x.plan.slug).join(", ")})`,
    );
  return m;
}

/**
 * Traefik on the host answers the apex AND its loaded file names the
 * selected member's default port on `net` — shared by `verifyPod` and
 * `verifySelect`.
 */
async function verifyApex(c: {
  spec: HostSpec;
  pod: PodPlan;
  member: PodVerifyMember;
  paths: Pick<ContainerPaths, "routes">;
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<{ traefikCode: string; apexTarget: string }> {
  const { spec, pod, member, paths, target, deps } = c;
  const apex = podApexTarget(pod, member);
  const traefik = parseTraefikProbe(
    await deps.ssh.run(
      target,
      traefikProbeScript(
        pod.apex,
        member.manifest.ports.find((p) => p.default)?.health ?? "/",
        traefikOrigin(spec),
      ),
      { log: deps.log },
    ),
  );
  if (!traefik.routed)
    throw new VerifyError(
      `Traefik is not routing ${pod.apex} → ${apex.url} (${member.plan.slug}; HTTP ${traefik.code} after ${TRAEFIK_PROBE_ATTEMPTS * TRAEFIK_PROBE_DELAY_S}s). ` +
        `A 404 means no router matched the hostname (the pod's route file not loaded?); 000 means Traefik is down. See \`docker logs traefik\` above.`,
    );
  const targetOut = await deps.ssh.run(
    target,
    apexTargetScript(paths.routes, apex.url),
    { log: deps.log },
  );
  if (!parseApexTarget(targetOut)) {
    const urls = parseApexUrls(targetOut);
    throw new VerifyError(
      `${paths.routes} does not point ${pod.apex} at ${apex.url} (the selected member ${member.plan.slug}) — it carries ${urls.length ? urls.join(", ") : "no URL"}; the switch did not install that member's routes, or the file is stale`,
    );
  }
  deps.log(
    `verify: Traefik routes ${pod.apex} → ${apex.url} (${member.plan.slug}, HTTP ${traefik.code})`,
  );
  return { traefikCode: traefik.code, apexTarget: apex.url };
}

async function verifyFrontDoor(c: {
  pod: PodPlan;
  member: PodVerifyMember;
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<number> {
  const { pod, member, target, deps } = c;
  const port = parseFrontDoorProbe(
    await deps.ssh.run(target, frontDoorProbeScript(pod.net), {
      log: deps.log,
    }),
  );
  if (port === undefined)
    throw new VerifyError(
      `the front door of ${pod.net} is not applied: no REDIRECT in nat chain ${FRONT_DOOR_CHAIN} — \`ssh ${pod.tailscaleHostname}\` reaches nothing (members still answer on their own ports)`,
    );
  if (port !== member.plan.sshPort)
    throw new VerifyError(
      `the front door of ${pod.net} sends :22 to :${port}, not to the selected member ${member.plan.slug} on :${member.plan.sshPort}`,
    );
  deps.log(
    `verify: front door :22 → :${port} (${member.plan.slug}) on ${pod.tailscaleHostname}`,
  );
  return port;
}

async function verifyIsolation(c: {
  pod: PodPlan;
  members: readonly PodVerifyMember[];
  target: SshTarget;
  deps: Pick<VerifyDeps, "ssh" | "log">;
}): Promise<void> {
  const { pod, members, target, deps } = c;
  const network = frontNetwork(pod.project);
  const want = [
    ...new Set([POD_FRONT_DOOR_PORT, ...members.map((m) => m.plan.sshPort)]),
  ].sort((a, b) => a - b);
  // The outbound chain is read back whenever the pod asked for one: a proxy is
  // on, or the tailnet is refused (the default).
  const proxy = podWantsEgress(members.map((m) => m.manifest));
  const wantEgress = pod.tailnet === "deny" || proxy;
  const probe = parseIsolationProbe(
    await deps.ssh.run(
      target,
      isolationProbeScript(
        pod.net,
        network,
        want,
        undefined,
        wantEgress ? { proxy } : undefined,
      ),
      { log: deps.log },
    ),
  );
  if (wantEgress) {
    const missing = ["iptables", "ip6tables"].filter((t) => {
      const e = probe.egress[t];
      return !e || !e.hook || !e.final;
    });
    if (missing.length)
      throw new VerifyError(
        `the outbound chain of ${pod.net} is not in force (${missing.join(", ")}): a process in this pod could reach ${proxy ? "any address, not only the proxy" : "the tailnet"} — the pod's image must write ${EGRESS_CHAIN} before its front door`,
      );
  }
  const open = want.filter((p) => probe.ports[p] !== true);
  const cut = Object.entries(probe.returns)
    .filter(([, ok]) => !ok)
    .map(([i]) => i);
  if (
    open.length ||
    !probe.hooked ||
    cut.length ||
    Object.keys(probe.returns).length === 0
  )
    throw new VerifyError(
      `the ssh guard of ${pod.net} is incomplete: ${[
        open.length ? `ports ${open.join(", ")} are not reset` : "",
        probe.hooked ? "" : "INPUT does not jump to it",
        cut.length ? `${cut.join(", ")} is not let through` : "",
      ]
        .filter(Boolean)
        .join(
          "; ",
        )} — an ssh port would answer on a Docker network, or the owner would be locked out`,
    );
  assertFrontEndpoints(network, pod.net, probe.endpoints);
  deps.log(
    `verify: isolation: ssh ports ${want.join(", ")} guarded${wantEgress ? ", outbound chain in force in both families" : ""}, ${network} holds ${pod.net} and ${TRAEFIK_CONTAINER} only`,
  );
}

/**
 * The host-local half of a pod's gate (provision, fleet-sync, the upgrade):
 *   1. every member is in `net`'s CURRENT namespace (heal once, re-check);
 *   2. Traefik answers the apex and its loaded file names the selected
 *      member's default port on `net`;
 *   3. `net` holds the pod's one tailnet device (exact name, no sshd);
 *   4. every member's sshd listens on its port inside the namespace;
 *   5. the `:22` front door REDIRECTs to the selected member's port.
 * The namespace check runs FIRST: a member left in a dead namespace has no
 * socket `net` can see, so the port probe would burn its window on a
 * failure the heal fixes in seconds. `composeCmd` is the pod's compose
 * invocation (lifecycle's), used only by the heal.
 */
export async function verifyPod(c: {
  spec: HostSpec;
  pod: PodPlan;
  members: readonly PodVerifyMember[];
  paths: Pick<ContainerPaths, "routes">;
  composeCmd: string;
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<PodVerifyResult> {
  const { spec, pod, members, paths, composeCmd, target, deps } = c;
  const warnings: string[] = [];
  const selected = selectedMember(pod, members);
  // Every container that joins net's namespace: each member and, for a
  // `services.redis` member, its two sidecars, for a `services.s3` member
  // its store (compose service names, so the heal recreates the stray ones
  // by the same `--no-deps` path). Not the exited `s3-init` one-shot.
  const joined: { container: string; service: string }[] = [];
  // A member of its OWN namespace (`pod.isolated`) and its sidecars (which
  // join that member's) are not in net's: they are checked in their own.
  const isolatedOf = (m: PodVerifyMember) => m.plan.netns === "isolated";
  for (const m of members) {
    if (isolatedOf(m)) continue;
    joined.push({ container: m.plan.container, service: m.plan.service });
    if (m.manifest.services.redis) {
      const svc = `${m.plan.service}-${REDIS_SERVICE}`;
      joined.push({ container: `${pod.project}-${svc}-1`, service: svc });
      if (wantsRedisRest(m.manifest)) {
        const rest = `${m.plan.service}-${REDIS_REST_SERVICE}`;
        joined.push({ container: `${pod.project}-${rest}-1`, service: rest });
      }
    }
    if (m.manifest.services.s3) {
      const svc = `${m.plan.service}-${S3_SERVICE}`;
      joined.push({ container: `${pod.project}-${svc}-1`, service: svc });
    }
    for (const s of m.manifest.services.compose ?? []) {
      if (s.oneshot) continue;
      const svc = composeServiceKey(s.name, `${m.plan.service}-`);
      joined.push({ container: `${pod.project}-${svc}-1`, service: svc });
    }
  }
  const containers = joined.map((j) => j.container);
  const serviceOf = new Map(joined.map((j) => [j.container, j.service]));

  // 1. The namespace: heal once, re-check once.
  const healed = new Set<string>();
  let ns = parseNamespaceCheck(
    await deps.ssh.run(target, namespaceCheckScript(pod.net, containers), {
      log: deps.log,
    }),
  );
  if (!ns.netId)
    throw new VerifyError(
      `${pod.net} is not a container the host's daemon knows — the pod's network is down; nothing joined it`,
    );
  if (ns.stray.length) {
    const services = ns.stray.map((s) => serviceOf.get(s)!);
    const w = `pod ${pod.project}: ${ns.stray.join(", ")} not in ${pod.net}'s current namespace (${pod.net} was recreated) — recreating ${services.join(", ")}`;
    warnings.push(w);
    deps.log(`::warning::${w}`);
    await deps.ssh.run(target, healMembersScript(composeCmd, services), {
      log: deps.log,
    });
    for (const s of ns.stray) healed.add(s);
    ns = parseNamespaceCheck(
      await deps.ssh.run(target, namespaceCheckScript(pod.net, containers), {
        log: deps.log,
      }),
    );
    if (ns.stray.length)
      throw new VerifyError(
        `pod ${pod.project}: ${ns.stray.join(", ")} still not in ${pod.net}'s namespace after a recreate (${ns.members
          .filter((m) => ns.stray.includes(m.container))
          .map((m) => `${m.container}: ${m.mode || "unknown"}`)
          .join("; ")}; net ${ns.netId})`,
      );
  }
  deps.log(
    `verify: ${containers.length} container(s) in ${pod.net}'s namespace${healed.size ? ` (${[...healed].join(", ")} healed)` : ""}`,
  );

  // 1b. Every member finished its synchronous bootstrap (clone, hooks,
  // factory-start) — after the heal, since a recreated member starts over.
  // The sidecars and `net` run no hooks and write no marker.
  await awaitBootstrap({
    project: pod.project,
    containers: members.map((m) => m.plan.container),
    target,
    deps,
  });
  warnings.push(
    ...(await collectHookWarnings({
      containers: members.map((m) => m.plan.container),
      target,
      deps,
    })),
  );

  // 2. Traefik: the apex, and the file behind it.
  const apex = await verifyApex({
    spec,
    pod,
    member: selected,
    paths,
    target,
    deps,
  });

  // 3. The pod's one device — net's, and no sshd there.
  const result: PodVerifyResult = {
    traefikCode: apex.traefikCode,
    warnings,
    selected: selected.plan.slug,
    apexTarget: apex.apexTarget,
    frontDoor: 0,
    members: [],
  };
  if (usesPrivateNetwork(spec)) {
    const ts = parseTailscaleProbe(
      await deps.ssh.run(
        target,
        tailscaleProbeScript(pod.net, { requireSshd: false }),
        { log: deps.log },
      ),
    );
    result.tailscale = ts;
    if (!ts.online || !ts.ip)
      throw new VerifyError(
        `${pod.net} did not join the tailnet within ${TAILSCALE_PROBE_ATTEMPTS * TAILSCALE_PROBE_DELAY_S}s (hostname "${ts.hostname}", online ${ts.online})`,
      );
    if (ts.hostname !== pod.tailscaleHostname)
      throw new VerifyError(
        `${pod.net} joined the tailnet as "${ts.hostname}", not "${pod.tailscaleHostname}" — a stale device with that name was not removed, or the fleet's pod.tailscale.hostname changed`,
      );
    deps.log(`verify: tailnet device ${ts.hostname} online at ${ts.ip}`);
    reportKeyExchange(ts, "the pod", deps, warnings);
  }

  // 4. Every member's sshd on its port, inside the namespace.
  const ports = parseMemberPortProbe(
    await deps.ssh.run(
      target,
      memberPortProbeScript(
        pod.net,
        members
          .filter((m) => !isolatedOf(m))
          .map((m) => ({
            service: m.plan.service,
            sshPort: m.plan.sshPort,
          })),
      ),
      { log: deps.log },
    ),
  );
  // An isolated member's sshd listens in its OWN namespace: asked there.
  for (const m of members.filter(isolatedOf))
    ports.push(
      ...parseMemberPortProbe(
        await deps.ssh.run(
          target,
          memberPortProbeScript(m.plan.container, [
            { service: m.plan.service, sshPort: m.plan.sshPort },
          ]),
          { log: deps.log },
        ),
      ),
    );
  for (const m of members) {
    const probe = ports.find((p) => p.service === m.plan.service);
    result.members.push({
      slug: m.plan.slug,
      service: m.plan.service,
      container: m.plan.container,
      sshPort: m.plan.sshPort,
      listening: probe?.listening ?? false,
      netns: isolatedOf(m)
        ? "isolated"
        : healed.has(m.plan.container)
          ? "healed"
          : "joined",
    });
  }
  const dead = result.members.filter((m) => !m.listening);
  if (dead.length)
    throw new VerifyError(
      `sshd is not listening in ${pod.net}'s namespace for ${dead.map((m) => `${m.slug} (:${m.sshPort})`).join(", ")} after ${MEMBER_PORT_PROBE_ATTEMPTS * MEMBER_PORT_PROBE_DELAY_S}s — the member cannot be reached over the tailnet`,
    );
  deps.log(
    `verify: sshd listening for ${result.members.map((m) => `${m.service} :${m.sshPort}`).join(", ")}`,
  );

  // 4b. Every member's own app, not just its sshd: sshd listening only
  // proves the container booted, not that factory-start's Procfile.dev
  // stack came up inside it. A member whose default port declares no
  // `health` is skipped (nothing to probe), matching the single-container
  // path's own `ports.find(p => p.default)?.health ?? "/"` fallback — a
  // pod member's manifest always has SOME default port, but not every
  // adopter's repo declares a health path on it.
  const healthTargets: MemberHealthTarget[] = [];
  for (const m of members) {
    const def = m.manifest.ports.find((p) => p.default);
    if (def?.health) {
      healthTargets.push({
        service: m.plan.service,
        port: def.port,
        health: def.health,
      });
    }
  }
  if (healthTargets.length) {
    const sharedTargets = healthTargets.filter(
      (t) => !isolatedOf(members.find((m) => m.plan.service === t.service)!),
    );
    const health = sharedTargets.length
      ? parseMemberHealthProbe(
          await deps.ssh.run(
            target,
            memberHealthProbeScript(pod.net, sharedTargets),
            { log: deps.log },
          ),
        )
      : [];
    // An isolated member answers in its own namespace: curled from inside it.
    for (const t of healthTargets) {
      const m = members.find((mm) => mm.plan.service === t.service)!;
      if (!isolatedOf(m)) continue;
      health.push(
        ...parseMemberHealthProbe(
          await deps.ssh.run(
            target,
            memberHealthProbeScript(m.plan.container, [t]),
            { log: deps.log },
          ),
        ),
      );
    }
    for (const member of result.members) {
      const t = healthTargets.find((h) => h.service === member.service);
      if (t)
        member.healthy =
          health.find((h) => h.service === t.service)?.healthy ?? false;
    }
    const unhealthy = healthTargets.filter(
      (t) => !health.find((h) => h.service === t.service)?.healthy,
    );
    if (unhealthy.length) {
      const details = await Promise.all(
        unhealthy.map(async (t) => {
          const m = members.find((mm) => mm.plan.service === t.service)!;
          let status = "";
          try {
            status = (
              await deps.ssh.run(
                target,
                factoryStartStatusScript(m.plan.container),
                { log: deps.log },
              )
            ).trim();
          } catch {
            /* best-effort detail only */
          }
          const code =
            health.find((h) => h.service === t.service)?.code ?? "000";
          const cause = status
            ? ` (${m.plan.container}'s factory-start: ${status.split("\n")[0]})`
            : "";
          return `${t.service} (:${t.port}${t.health}, last HTTP ${code})${cause}`;
        }),
      );
      throw new VerifyError(
        `${details.join(", ")} did not answer HTTP 200 within ${MEMBER_HEALTH_PROBE_ATTEMPTS * MEMBER_HEALTH_PROBE_DELAY_S}s — the container is up and sshd is listening, but the app itself never became healthy`,
      );
    }
    deps.log(
      `verify: app health confirmed for ${healthTargets.map((t) => `${t.service} :${t.port}${t.health}`).join(", ")}`,
    );
  }

  // 4c. The posture the fleet asked for, proved as each member's developer.
  const wantTailnet = pod.tailnet === "deny";
  const wantSudo = pod.sudo === "none" || pod.sudo === "setup";
  // The host's own addresses are refused from every container whatever the
  // fleet says (the host table and the pod's network are not options), so
  // this block always runs; the proxy's positive is one allowed name.
  {
    const allowed = podEgress(
      pod.project,
      members.map((m) => m.manifest),
      { gatewayHost: undefined },
    )?.allow;
    // The name probed is the one every pod's baseline carries (`github.com`) when the list has it,
    // else the first plain name: a probe name should not change with the agents' hosts added to the list.
    const plain = (h: string) => /^[a-z0-9][a-z0-9.-]*$/.test(h);
    const proxyHost =
      allowed?.find((h) => h === "github.com") ?? allowed?.find(plain);
    const posture = parsePostureProbe(
      await deps.ssh.run(
        target,
        postureProbeScript(
          pod.net,
          members.map((m) => ({
            service: m.plan.service,
            container: m.plan.container,
            user: m.manifest.repo.user,
            ...(isolatedOf(m) ? { isolated: true as const } : {}),
          })),
          {
            tailnet: wantTailnet,
            sudo: wantSudo,
            reach: { tailnetHost: wantTailnet, proxyHost },
          },
        ),
        { log: deps.log },
      ),
    );
    if (posture.unreadable)
      throw new Error(
        `pod ${pod.project}: ${pod.net} did not answer \`docker exec\`, so the tailnet and sudo posture could not be proved`,
      );
    const open = posture.tailnet
      .filter((p) => p.result === "reachable")
      .map((p) => p.service);
    if (open.length)
      throw new VerifyError(
        `pod ${pod.project}: pod.tailnet is deny, but ${open.join(", ")} opened a new connection to the tailnet (${TAILNET_PROBE_ADDRESS}:${TAILNET_PROBE_PORT}) as its developer user — the lockdown chain in ${pod.net} is not in force (is NET_ADMIN or the owner match missing?)`,
      );
    const root = posture.sudo
      .filter((p) => p.result === "allowed")
      .map((p) => p.service);
    if (root.length)
      throw new VerifyError(
        `pod ${pod.project}: pod.sudo is ${pod.sudo}, but ${root.join(", ")} ran \`sudo -n true\` as its developer user`,
      );
    const reachable = posture.reach
      .filter((p) => p.result === "reachable")
      .map((p) => `${p.service} (${p.target})`);
    if (reachable.length)
      throw new VerifyError(
        `pod ${pod.project}: a developer user opened a new connection to the host from ${reachable.join(", ")} — the host's table or the pod's network is not keeping containers off the server's own addresses`,
      );
    const closed = posture.proxy
      .filter((p) => p.result === "closed")
      .map((p) => p.service);
    if (closed.length)
      throw new VerifyError(
        `pod ${pod.project}: ${closed.join(", ")} could not open ${proxyHost ?? "an allowed name"} through the proxy, so the refusals above prove nothing: the pod has no outbound path at all`,
      );
    for (const p of [
      ...posture.tailnet,
      ...posture.sudo,
      ...posture.reach,
    ].filter((x) => x.result === "unprobed")) {
      const w = `pod ${pod.project}: ${p.service} has no bash to probe the pod's posture with; it was not proved there`;
      warnings.push(w);
      deps.log(`::warning::${w}`);
    }
    deps.log(
      `verify: posture proved (${[wantTailnet ? "no new connection to the tailnet" : "", wantSudo ? "no sudo" : "", "no new connection to the host's own addresses", proxyHost ? `${proxyHost} still opens through the proxy` : ""].filter(Boolean).join(", ")}) for ${members.map((m) => m.plan.service).join(", ")}`,
    );
  }

  // 5. The front door.
  result.frontDoor = await verifyFrontDoor({
    pod,
    member: selected,
    target,
    deps,
  });

  // 5b. The isolation: the ssh guard holds every member's port, and nothing
  // but this pod's `net` and Traefik is on the pod's own network.
  await verifyIsolation({ pod, members, target, deps });

  // 6. The pod's host key, for the card. Never a failure: a pod without one
  // yet simply has nothing to print.
  try {
    const hostKey = parsePodHostKey(
      await deps.ssh.run(target, podHostKeyScript(pod.net), { log: deps.log }),
    );
    if (hostKey) result.hostKey = hostKey;
  } catch {
    /* best-effort */
  }
  return result;
}

export interface SelectVerifyResult {
  traefikCode: string;
  apexTarget: string;
  frontDoor: number;
  publicStatus?: number | undefined;
  warnings: string[];
}

/**
 * The runner's check after `factory-pod-select`:
 * Traefik answers the apex, the loaded file names the selected member's
 * default port on `net`, the front door sends `:22` to its sshd, and the
 * apex answers HTTP 200 at the member's `health` through the tunnel. No DNS
 * step: the union was published at provision and a switch changes nothing
 * there (the test pins zero `dns_records` calls).
 */
export async function verifySelect(c: {
  spec: HostSpec;
  pod: PodPlan;
  member: PodVerifyMember;
  paths: Pick<ContainerPaths, "routes">;
  target: SshTarget;
  deps: VerifyDeps;
}): Promise<SelectVerifyResult> {
  const { spec, pod, member, paths, target, deps } = c;
  const apex = await verifyApex({ spec, pod, member, paths, target, deps });
  const frontDoor = await verifyFrontDoor({ pod, member, target, deps });
  const result: SelectVerifyResult = {
    traefikCode: apex.traefikCode,
    apexTarget: apex.apexTarget,
    frontDoor,
    warnings: [],
  };
  await verifyPublicRoute({ spec, pod, member, result, deps });
  return result;
}

/**
 * The PUBLIC half of the gate, run after `publishContainerDns`: the default
 * hostname, through the tunnel, must answer HTTP 200 at `health` (or `/`).
 * Skipped with a warning when nothing public can answer — no tunnel ingress
 * on the host, or a private default port.
 *
 * The pod form probes the apex at the SELECTED member's `health` for its
 * default port — the same rule (only the default port carries `health` and
 * is probed; a member's other public names are routed, not probed).
 */
export type PublicRouteArgs = {
  spec: HostSpec;
  result: { publicStatus?: number | undefined; warnings: string[] };
  deps: Pick<VerifyDeps, "fetch" | "sleep" | "log">;
} & (
  | { manifest: ResolvedManifest; plan: ContainerPlan }
  | { pod: PodPlan; member: PodVerifyMember }
);

/** Is this name answered on this machine's loopback (a `*.localhost` name of a host that is this machine)? */
function servedOnLoopback(spec: HostSpec, hostname: string): boolean {
  return (
    isLoopbackName(hostname) &&
    machineProvider(spec).webBind(spec) !== undefined
  );
}

export async function verifyPublicRoute<R extends PublicRouteArgs["result"]>(
  c: PublicRouteArgs & { result: R },
): Promise<R & { publicStatus?: number | undefined }> {
  const { spec, result, deps } = c;
  const [hostname, def] =
    "pod" in c
      ? [c.pod.apex, c.member.manifest.ports.find((p) => p.default)!]
      : [c.plan.hostname, c.manifest.ports.find((p) => p.default)!];
  const warn = (w: string) => {
    result.warnings.push(w);
    deps.log(`::warning::${w}`);
  };
  // A host that is this machine answers its `*.localhost` names on its own loopback: probed there,
  // the way a browser on the machine opens them (the engine's fetch, host/loopback-fetch.ts).
  const onLoopback = servedOnLoopback(spec, hostname);
  if (!ingressProvider(spec).publishesNames && !onLoopback) {
    warn(
      `host ${spec.id} has no public ingress — public probe of ${hostname} skipped`,
    );
    return result;
  }
  if (!def.public) {
    warn(
      `ports[${def.name}] is not public — public probe of ${hostname} skipped`,
    );
    return result;
  }
  const url = `${webOrigin(spec, hostname)}${def.health ?? "/"}`;
  const manifest = "pod" in c ? c.member.manifest : c.manifest;
  try {
    result.publicStatus = await publicProbe(url, deps, {
      gate:
        portAuth(manifest, def) === "github"
          ? { appOrigin: podGateDefaults(spec).appOrigin }
          : undefined,
    });
  } catch (error) {
    if (
      !(error instanceof VerifyError) ||
      spec.dns.provider !== "manual" ||
      onLoopback
    ) {
      throw error;
    }
    // Nobody publishes the names on a `manual` host: the commonest cause of a silent probe is that the record is not there yet.
    const records = spec.dns.zones.map((z) => `*.${z}`).join(", ");
    throw new VerifyError(
      `${error.message} — dns is manual on this host: check the wildcard record(s) ${records} point at the server (\`host up\` printed the exact record)`,
    );
  }
  return result;
}

/**
 * The gate sends every browser to `<app origin>/auth/pod`, and the app is
 * NOT something the host runs: on a host set up from scratch it may not
 * exist yet, and then nobody can open a gated name. One GET of the app's
 * public `/login` after a provision with gated ports; anything but 200 is a
 * `::warning::` naming the step that deploys it. Never a failure: the pod
 * itself is up, and the app is a separate deployment.
 */
export async function checkAppSignIn(
  spec: Pick<HostSpec, "dns" | "ingress" | "transport" | "gateway">,
  deps: Pick<VerifyDeps, "fetch" | "log">,
): Promise<boolean> {
  // Nothing public answers on a host with no ingress, unless its names are this machine's loopback.
  if (
    spec.ingress.provider === "none" &&
    !(spec.dns.zones[0] && isLoopbackName(spec.dns.zones[0]))
  )
    return true;
  // The app of a tailnet device answers on the tailnet only, and the runner need not be on it.
  if (servesOnTailnet(spec)) return true;
  const { appOrigin } = podGateDefaults(spec);
  const url = `${appOrigin}/login`;
  let answer: string;
  try {
    const res = await deps.fetch(url, { method: "GET", redirect: "manual" });
    if (res.status === 200) {
      deps.log(
        `verify: ${url} → HTTP 200 (the app that signs people in answers)`,
      );
      return true;
    }
    answer = `HTTP ${res.status}`;
  } catch (error) {
    answer = error instanceof Error ? error.message : String(error);
  }
  deps.log(
    `::warning::this pod's names are behind the sign-in gate, which sends people to ${appOrigin} to sign in — and ${url} answered ${answer}. Nobody can open them until the app is deployed there (docs/quickstart.md, "4. The app")`,
  );
  return false;
}

/** The answer a GATED route gives through the tunnel: the gate's 302 to the app's sign-in. */
export interface PublicProbeGate {
  /** The app's origin (`GATEWAY_APP_ORIGIN`): a 302 whose Location is `<appOrigin>/auth/pod?…` is the gate working. */
  appOrigin: string;
}

/** `true` when `location` is the pod gate's own redirect (`<app origin>/auth/pod?next=…`). */
export function isGateRedirect(
  gate: PublicProbeGate,
  location: string | null | undefined,
): boolean {
  return (
    typeof location === "string" &&
    location.startsWith(`${gate.appOrigin.replace(/\/+$/, "")}/auth/pod?`)
  );
}

/**
 * GET `url` (redirects never followed) until it answers HTTP 200 — or, with
 * `gate`, the gate's own 302 to the app's sign-in: the route exists, Traefik
 * asked gateway, and the sign-in is on; whether the APP behind it is alive
 * is the in-`net` member health probe's question, which curls it directly
 * (`memberHealthProbeScript`). Any other answer (a 302 elsewhere, a 3xx,
 * 4xx or 5xx) retries; FAIL after the window. Without `gate` (an `auth:
 * none` port) only 200 passes.
 */
export async function publicProbe(
  url: string,
  deps: Pick<VerifyDeps, "fetch" | "sleep" | "log">,
  opts: {
    attempts?: number;
    delayMs?: number;
    gate?: PublicProbeGate | undefined;
  } = {},
): Promise<number> {
  const attempts = opts.attempts ?? PUBLIC_PROBE_ATTEMPTS;
  const delayMs = opts.delayMs ?? PUBLIC_PROBE_DELAY_MS;
  const want = opts.gate
    ? `HTTP 200 or the sign-in gate's 302 to ${opts.gate.appOrigin}/auth/pod`
    : "HTTP 200";
  let last = "no response";
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await deps.fetch(url, { method: "GET", redirect: "manual" });
      if (res.status === 200) {
        deps.log(`verify: ${url} → HTTP ${res.status}`);
        return res.status;
      }
      const location = res.headers?.get("location");
      if (
        opts.gate &&
        res.status === 302 &&
        isGateRedirect(opts.gate, location)
      ) {
        deps.log(
          `verify: ${url} → HTTP 302 to ${location} (the sign-in gate is on)`,
        );
        return res.status;
      }
      last = `HTTP ${res.status}${location ? ` to ${location}` : ""}`;
    } catch (e) {
      last = (e as Error).message;
    }
    deps.log(`verify: ${url} → ${last} (attempt ${i}/${attempts})`);
    if (i < attempts) await deps.sleep(delayMs);
  }
  throw new VerifyError(
    `${url} did not answer ${want} within ${(attempts * delayMs) / 1000}s (last: ${last}) — the default port has no listener, or the tunnel/DNS is not serving the hostname`,
  );
}
