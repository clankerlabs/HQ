/**
 * The STATE seam: where the host's checkpoint lives and how the program opens
 * it. State necessarily holds host secrets (the tunnel secret, cloud-init
 * text); the control is WHO holds the backend and the decryption key
 * (docs/byoc.md), never "no secrets in state".
 *
 * A backend contributes the fully-qualified stack name and the process
 * environment the program runs with. Nothing else about the engine knows which
 * backend is in use.
 */
import type { FetchLike } from "../ingress/cloudflare-tunnel.js";
import type { StateObjects } from "./objects.js";

/**
 * The backend a host spec names (`state.backend`): a bucket of the owner's own account, a
 * folder that outlives the run (`file`, the data folder) or one that ends with the machine (`ephemeral`,
 * the runtime folder).
 */
export type StateBackendName = "r2" | "s3" | "file" | "ephemeral";

export interface StateBackend {
  readonly kind: "orchestrator";
  /** The backend the spec names: what `state export` records and `state move` changes. */
  readonly backend: StateBackendName;
  /** The app name the state is kept under. */
  readonly app: string;
  /** The stage: the host id. */
  readonly stage: string;
  /** The stack as the program wants it: `<app>/<host id>`. */
  readonly stackName: string;
  /**
   * The backend URL, NON-SECRET. Readable without any credential, so a
   * workflow can name the backend (job summary) before `env()` — which
   * THROWS on missing credentials — is consulted.
   */
  readonly backendUrl: string;
  /**
   * ASYNC SETUP a backend needs before `env()` can answer: today only the AWS
   * home that opens with a role (`state.oidc`), which swaps the
   * runner's identity token for short-lived credentials. Idempotent and cached
   * for the process; absent where `env()` needs nothing asynchronous. Callers
   * that are about to run the program go through `openState` (host/engine.ts),
   * which awaits it.
   */
  prepare?(deps: { fetch: FetchLike }): Promise<void>;
  /** What the program and its providers find in their environment because the state is here. */
  env(): NodeJS.ProcessEnv;
  /** Where the infrastructure program opens the state: its own address of it, and what it needs to read it. */
  engine(deps: { fetch?: typeof fetch }): Promise<EngineState>;
  describe(): string;
  /**
   * The home's objects: the stored values, a person's pod checkpoints, and what `state export`, `import`
   * and `move` carry. Called after `prepare`.
   */
  objects(deps: { fetch?: typeof fetch }): StateObjects;
}

export interface EngineState {
  url: string;
  env: NodeJS.ProcessEnv;
}
