import { shellQuote } from "../host/converge.ts";
import type { SshTarget } from "../transport/ssh.ts";
import { FACTORY_START_STATUS_PATH } from "./pod-probes.ts";
import { containerDiagnosticsScript } from "./diagnostics.ts";
import { type VerifyDeps, VerifyError } from "./verify-result.ts";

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
export async function awaitBootstrap(c: {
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
