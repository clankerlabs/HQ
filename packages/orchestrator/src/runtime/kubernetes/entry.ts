import { declareKubeHost, type KubeHostFacts } from "./host.js";
import { declareKubePod, type KubePodStageInput } from "./program.js";

/**
 * What the rendered entry's `run()` calls for the kubernetes runtime's own stages (`stage.ts`): one
 * pod (`<host>-<pod>`) or the host's stack (`<host>-front-door`: its front door and its gateway). The input file holds
 * no secret; a pod's secret values and the gateway's credentials arrive in the program's secrets.
 */
export async function orchestratorKubePod(
  input: KubePodStageInput,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  return { ...declareKubePod(input, secrets) };
}

export async function orchestratorKubeFrontDoor(
  input: KubeHostFacts,
  secrets: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  return { objects: declareKubeHost(input, secrets) };
}
