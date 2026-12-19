import { declareMachineImages, type ImagesStageInput } from "./images.js";
import { declarePod, type PodStageInput } from "./program.js";

/**
 * What the rendered entry's `run()` calls for the compose runtime's own stages (`stage.ts`): one pod
 * (`<host>-<pod>`) or the images built on the machine (`<host>-images`). The input file holds no secret;
 * the pod's secret values arrive in the program's secrets.
 */
export async function orchestratorPod(
  input: PodStageInput,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  const declared = declarePod(input, secrets);
  return { ...declared };
}

export async function orchestratorImages(
  input: ImagesStageInput,
  secrets: Record<string, string>,
): Promise<Record<string, unknown>> {
  return { images: declareMachineImages(input, secrets) };
}
