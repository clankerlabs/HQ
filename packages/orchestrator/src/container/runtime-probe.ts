import { sysboxRefusal } from "../runtime/compose/engine.ts";
import type { ContainerEngineId } from "../schema/host.ts";
import type { ResolvedManifest } from "../schema/resolved.ts";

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
