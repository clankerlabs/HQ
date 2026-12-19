import {
  buildContainerModel,
  buildPodModel,
  type ContainerModelInput,
  type PodModelInput,
} from "../../src/pod/build.js";
import {
  composeDocument as composeOf,
  renderCompose as renderOf,
} from "../../src/runtime/compose/render.js";

/**
 * The compose runtime's rendering of what the engine planned, the way a provision makes it:
 * the portable pod model first (`pod/build.ts`), then its Compose rendering
 * (`runtime/compose/render.ts`). The suites that pin the compose document call these.
 */
export type ComposeInput = ContainerModelInput;
export type PodComposeInput = PodModelInput;

export const composeDocument = (input: ComposeInput) =>
  composeOf(buildContainerModel(input));
export const renderCompose = (input: ComposeInput) =>
  renderOf(buildContainerModel(input));
export const podComposeDocument = (input: PodComposeInput) =>
  composeOf(buildPodModel(input));
export const renderPodCompose = (input: PodComposeInput) =>
  renderOf(buildPodModel(input));
