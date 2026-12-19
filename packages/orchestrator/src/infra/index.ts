import type { HostSpec } from "../schema/host.js";
import { OrchestratorSecrets } from "./secrets.js";
import type { StateBackend } from "../providers/state/types.js";
import { InfraDriver, type SstRunner } from "./driver.js";
import {
  engineModule,
  importedProviderPins,
  prepareWorkdir,
  providerPins,
  workdirFor,
} from "./workdir.js";

export {
  OrchestratorState,
  assertStateOutlivesRun,
  stateFor,
} from "./state.js";
export { OrchestratorSecrets } from "./secrets.js";
export { orchestratorAutomation, rootOutputs } from "./automation.js";
export { InfraDriver } from "./driver.js";
export interface InfraHandleOptions {
  run?: SstRunner;
  log?: (line: string) => void;
}

/**
 * A driver for secret and state verbs that never run a program (`secrets set`,
 * `secrets list`, an ownership read): it needs the working folder and the
 * home credentials, not a module.
 */
export function infraForHost(
  spec: HostSpec,
  state: StateBackend,
  o: InfraHandleOptions = {},
): InfraDriver {
  const home = state.env();
  // A folder home keeps its state outside the working folder, so the inert
  // secret-verb folder can sit beside the program's: sharing one would let the
  // provider-less install satisfy the program's own "already installed" check.
  const folder = state.home !== "cloudflare";
  const base = workdirFor(state.app, state.stage, { ...process.env, ...home });
  const dir = folder ? `${base}-secrets` : base;
  // Such a folder's secret and state verbs run an entry that bundles nothing
  // and installs no provider: they work with no cloud credential at all.
  prepareWorkdir(
    dir,
    {
      app: state.app,
      home: state.home,
      module: engineModule("./host-entry.ts"),
      exportName: "orchestratorHost",
      removal: "remove",
      providers: folder ? {} : providerPins(),
      // The program the folder bundles imports the runtimes' packages: they must resolve.
      installProviders: folder
        ? {}
        : { ...providerPins(), ...importedProviderPins() },
    },
    { spec },
    { inert: folder },
  );
  return new InfraDriver({
    cwd: dir,
    stage: state.stage,
    env: home,
    ...(o.run ? { run: o.run } : {}),
    ...(o.log ? { log: o.log } : {}),
  });
}

export function orchestratorSecretsFor(
  spec: HostSpec,
  state: StateBackend,
  o: InfraHandleOptions = {},
  /** What the record of a write is made from (infra/secret-meta.ts). */
  record: ConstructorParameters<typeof OrchestratorSecrets>[2] = {},
): OrchestratorSecrets {
  return new OrchestratorSecrets(
    infraForHost(spec, state, o),
    state.describe(),
    record,
  );
}
