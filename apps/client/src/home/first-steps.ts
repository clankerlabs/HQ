// src/home/first-steps.ts -- the three things to do the first time on Home, and which are done (src/home/first-steps-view.tsx). Each is
// read off what is true now and never ticked by hand, so doing one somewhere else ticks it here. One that cannot be done
// on this device, or that this HQ does not offer, is not in the list. Plain TypeScript (first-steps.test.ts).

import type { NotifyState } from "../device/notify-state.ts";

export type StepId = "ask" | "connect" | "phone";
export interface FirstStep {
  id: StepId;
  done: boolean;
}

/** `connected`: the first connector has an account; null when this HQ has no connectors, or they cannot be read now. */
export function firstSteps({
  asked,
  connected,
  notify,
}: {
  asked: boolean;
  connected: boolean | null;
  notify: NotifyState;
}): FirstStep[] {
  const steps: FirstStep[] = [{ id: "ask", done: asked }];
  if (connected !== null) steps.push({ id: "connect", done: connected });
  // Turned off is a choice, and what this browser refuses is not a thing to do.
  if (notify === "on" || notify === "ask" || notify === "install")
    steps.push({ id: "phone", done: notify === "on" });
  return steps;
}

export const allDone = (steps: readonly FirstStep[]): boolean =>
  steps.every((s) => s.done);
