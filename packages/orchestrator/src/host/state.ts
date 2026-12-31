import { stateFor } from "../infra/index.ts";
import type { StateBackend } from "../providers/state/types.ts";
import type { HostSpec } from "../schema/host.ts";
import type { HostEngineDeps } from "./deps.ts";

/**
 * The state backend, ready to open: `stateFor`
 * plus the backend's asynchronous setup (an AWS home that opens with a role
 * swaps the runner's identity token for short-lived credentials here). Every
 * verb that is about to run the program or read the secrets store opens its
 * state through this; `stateFor` alone is for the non-secret facts (name,
 * URL) a summary prints.
 */
export async function openState(
  spec: HostSpec,
  deps: Pick<HostEngineDeps, "env" | "fetch">,
): Promise<StateBackend> {
  const state = stateFor(spec, deps.env);
  await state.prepare?.({ fetch: deps.fetch });
  return state;
}
