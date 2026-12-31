import { OrchestratorSecrets } from "./secrets.ts";
import type { StateBackend } from "../providers/state/types.ts";
import { InfraDriver, type InfraIo } from "./driver.ts";
import { prepareInert, workdirFor } from "./workdir.ts";

export { assertStateOutlivesRun, stateFor } from "./state.ts";
export { OrchestratorSecrets } from "./secrets.ts";
export { orchestratorAutomation, rootOutputs } from "./automation.ts";
export { InfraDriver } from "./driver.ts";
export interface InfraHandleOptions {
  io?: InfraIo;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/**
 * A driver for the verbs that never run a program (`secrets set`, `secrets list`, an ownership read): it
 * needs the state and the stored values, in a folder of its own beside the program's.
 */
export function infraForHost(
  state: StateBackend,
  o: InfraHandleOptions = {},
): InfraDriver {
  const env = state.env();
  return new InfraDriver({
    app: state.app,
    stage: state.stage,
    cwd: prepareInert(
      `${workdirFor(state.app, state.stage, { ...process.env, ...env })}-state`,
      state.app,
    ),
    state,
    env,
    ...(o.io ? { io: o.io } : {}),
    ...(o.fetch ? { fetch: o.fetch } : {}),
    ...(o.log ? { log: o.log } : {}),
  });
}

export function orchestratorSecretsFor(
  state: StateBackend,
  o: InfraHandleOptions = {},
  /** What the record of a write is made from (infra/secret-meta.ts). */
  record: ConstructorParameters<typeof OrchestratorSecrets>[2] = {},
): OrchestratorSecrets {
  return new OrchestratorSecrets(
    infraForHost(state, o),
    state.describe(),
    record,
  );
}
