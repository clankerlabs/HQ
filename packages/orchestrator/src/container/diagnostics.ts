import { shellQuote } from "../host/converge.ts";
import { containerName } from "../runtime/compose/render.ts";
import type { SshTarget } from "../transport/ssh.ts";
import type { ContainerDeps } from "./deps.ts";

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
 * The public route never answered: print the container's non-secret state
 * (compose status, a bounded log tail, processes, listeners) so the run
 * log says WHY before the provision fails. Best effort — a failure here is
 * logged, never thrown over the real error.
 */
export async function logContainerDiagnostics(
  deps: Pick<ContainerDeps, "ssh" | "log">,
  target: SshTarget,
  project: string,
  container?: string,
): Promise<void> {
  deps.log(
    "verify: public route failed; collecting non-secret app diagnostics",
  );
  try {
    await deps.ssh.run(target, containerDiagnosticsScript(project, container), {
      log: deps.log,
    });
  } catch (diagnosticError) {
    deps.log(
      `verify: app diagnostics unavailable: ${(diagnosticError as Error).message}`,
    );
  }
}
