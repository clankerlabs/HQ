import type {
  Automation,
  ExportedResource,
  StackHandle,
} from "../../host/engine.js";
import type { Step } from "../../host/dns-gate.js";
import { stateFor } from "../../infra/state.js";
import { engineModule } from "../../infra/workdir.js";
import type { PodModel } from "../../pod/model.js";
import type { FetchLike } from "../../providers/ingress/cloudflare-tunnel.js";
import type { HostSpec } from "../../schema/host.js";
import {
  assertRuntimeRunnable,
  imagesStageName,
  podStageName,
} from "./host-spec.js";
import { CACHE_VOLUME_PREFIX } from "./names.js";
import type { ImagesStageInput } from "./images.js";
import type { PodStageInput } from "./program.js";
import { applyStack, removeStack } from "../stage-run.js";

/**
 * THE COMPOSE RUNTIME's STAGES, opened through the engine's one `Automation` seam (`infra/automation.ts`):
 * the same binary, state home and work folders as the host's own stack, so a pod's stage has the diff,
 * the lock and the removal every other stage has.
 *
 *   - a pod is the stage `<host>-<pod>` of the host's app: `container provision` applies it, and
 *     `container teardown` / `purge` remove it (after one apply that keeps or drops the volumes);
 *   - the images built on the machine are the stage `<host>-images`: `host images` applies it and
 *     `host down` removes it, leaving the images on the machine.
 *
 * Pods apply in parallel: each is its own stage and its own lock, and none applies the host.
 */
export interface RuntimeStageDeps {
  automation: Automation;
  env: NodeJS.ProcessEnv;
  fetch: FetchLike;
  log: (line: string) => void;
}

const PROVIDERS = ["docker", "command"];
const INFRASTRUCTURE = /^pulumi:(pulumi:Stack|providers:)/;
const logical = (urn: string): string => urn.slice(urn.lastIndexOf("::") + 2);

async function openStage(
  spec: HostSpec,
  deps: RuntimeStageDeps,
  stage: string,
  exportName: "orchestratorPod" | "orchestratorImages",
  input: unknown,
  secrets: Record<string, string> = {},
): Promise<StackHandle> {
  assertRuntimeRunnable(spec);
  const base = stateFor(spec, deps.env);
  await base.prepare?.({ fetch: deps.fetch });
  return deps.automation.open({
    stackName: `${base.app}/${stage}`,
    envVars: base.env(),
    entry: {
      app: base.app,
      stage,
      home: base.home,
      module: engineModule("../runtime/compose/entry.ts"),
      exportName,
      // A stage per pod, opened one after another in a process: one install for all.
      sharedWorkdir: true,
      providerKeys: PROVIDERS,
      input,
      secrets,
    },
  });
}

/** What a removal does to each resource the stage holds: a kept volume or image is `keep`, all else `delete`. */
export function removalSteps(
  resources: readonly ExportedResource[],
  kept: (r: ExportedResource) => boolean,
): Step[] {
  return resources
    .filter((r) => !INFRASTRUCTURE.test(r.type))
    .map((r): Step => [kept(r) ? "keep" : "delete", r.type, r.urn]);
}

/** One step as a person reads it: `delete container alice-hello-app-1`. */
export function describeStep([op, type, urn]: Step): string {
  const kind = (/:([A-Za-z]+)$/.exec(type)?.[1] ?? type).toLowerCase();
  return `${op} ${kind} ${logical(urn)}`;
}

const isVolume = (r: ExportedResource) =>
  r.type === "docker:index/volume:Volume";

/** A cache volume the pod shares with others: never removed with the pod (`CACHE_VOLUME_PREFIX`). */
const isSharedVolume = (r: ExportedResource) =>
  isVolume(r) && logical(r.urn).startsWith(CACHE_VOLUME_PREFIX);

export interface ApplyPodRequest {
  model: PodModel;
  keepVolumes: boolean;
  /** Secret values by name, and each env file's contents as `file:<path>`. */
  secrets: Record<string, string>;
  traefik?: string | undefined;
  /** A digest of the files the containers read at start (a label: a change makes them anew). */
  inputs?: string | undefined;
}

/** `container provision`: the pod's stage applied; returns its steps. */
export async function applyPod(
  spec: HostSpec,
  deps: RuntimeStageDeps,
  r: ApplyPodRequest,
): Promise<{ steps: Step[]; ms: number }> {
  const stage = podStageName(spec.id, r.model.name);
  const input: PodStageInput = {
    host: spec.id,
    model: r.model,
    keepVolumes: r.keepVolumes,
    ...(r.traefik ? { traefik: r.traefik } : {}),
    ...(r.inputs ? { inputs: r.inputs } : {}),
  };
  const started = Date.now();
  const stack = await openStage(
    spec,
    deps,
    stage,
    "orchestratorPod",
    input,
    r.secrets,
  );
  // What was removed by hand on the machine is made again: the state is read back first.
  const steps = await applyStack(stack, (found) =>
    deps.log(
      `pod stage ${stage}: ${found.length} change(s)${found.length ? `: ${found.map(describeStep).join(", ")}` : ""}`,
    ),
  );
  const ms = Date.now() - started;
  deps.log(
    `pod stage ${stage}: ${steps.length ? "applied" : "unchanged, checked"} in ${(ms / 1000).toFixed(1)} s`,
  );
  return { steps, ms };
}

/**
 * `container teardown` / `purge`: the pod's stage removed. One apply first declares the volumes alone,
 * kept or not (`removeVolumes`), so the containers and networks go in that apply and the removal then
 * deletes the volumes, or leaves them on the machine. A dry run lists what the removal would do, by name.
 */
export async function removePod(
  spec: HostSpec,
  deps: RuntimeStageDeps,
  project: string,
  opts: { removeVolumes: boolean; dryRun?: boolean },
): Promise<Step[]> {
  const stage = podStageName(spec.id, project);
  const { steps, ended, ms } = await removeStack({
    stack: await openStage(spec, deps, stage, "orchestratorPod", {}),
    steps: (held) =>
      removalSteps(
        held,
        (r) => isSharedVolume(r) || (isVolume(r) && !opts.removeVolumes),
      ),
    dryRun: opts.dryRun === true,
    nothing: (found) => found.length === 0,
    narrow: async (held) => {
      const prefix = `${project}_`;
      const volumes = held
        .filter((r) => isVolume(r) && !isSharedVolume(r))
        .map((r) => logical(r.urn))
        .filter((n) => n.startsWith(prefix))
        .map((n) => n.slice(prefix.length));
      const only: PodStageInput = {
        host: spec.id,
        model: {
          kind: "container",
          name: project,
          user: "",
          containers: [],
          networks: [],
          volumes,
          routes: [],
        },
        keepVolumes: !opts.removeVolumes,
        only: "volumes",
      };
      const stack = await openStage(spec, deps, stage, "orchestratorPod", only);
      await stack.up();
      return stack;
    },
    // The stage is removed in every removal that gets this far; the volumes it kept stay on the machine.
    destroy: true,
  });
  if (ended === "removed")
    deps.log(
      `pod stage ${stage}: removed in ${(ms / 1000).toFixed(1)} s (volumes ${opts.removeVolumes ? "deleted" : "kept"})`,
    );
  return steps;
}

/**
 * `host images`: the images built on the machine, applied as their own stage. The machine is read back
 * first, as a pod's stage is: the converge prunes an engine image unused for a week, and an image the
 * stage still holds but the machine lost is built again rather than reported unchanged.
 */
export async function applyImages(
  spec: HostSpec,
  deps: RuntimeStageDeps,
  input: ImagesStageInput,
  secrets: Record<string, string> = {},
): Promise<Step[]> {
  const stage = imagesStageName(spec.id);
  const stack = await openStage(
    spec,
    deps,
    stage,
    "orchestratorImages",
    input,
    secrets,
  );
  return applyStack(stack, (steps) =>
    deps.log(
      `images stage ${stage}: ${steps.length} change(s)${steps.length ? `: ${steps.map(describeStep).join(", ")}` : ""}`,
    ),
  );
}

/** `host down`: the images' stage removed; the images stay on the machine (a cache). */
export async function removeImages(
  spec: HostSpec,
  deps: RuntimeStageDeps,
  opts: { dryRun?: boolean } = {},
): Promise<Step[]> {
  const { steps } = await removeStack({
    stack: await openStage(
      spec,
      deps,
      imagesStageName(spec.id),
      "orchestratorImages",
      { context: "", revision: "", images: [] } satisfies ImagesStageInput,
    ),
    steps: (held) => removalSteps(held, () => true),
    dryRun: opts.dryRun === true,
    nothing: (found) => found.length === 0,
    destroy: true,
  });
  return steps;
}
