/**
 * The STATE seam: where the host's checkpoint lives and how the binary opens
 * it. State necessarily holds host secrets (the tunnel secret, cloud-init
 * text); the control is WHO holds the backend and the decryption key
 * (docs/byoc.md), never "no secrets in state".
 *
 * A backend contributes the fully-qualified stack name and the process
 * environment the binary runs with. Nothing else about the engine knows which
 * backend is in use.
 */
import type { FetchLike } from "../ingress/cloudflare-tunnel.js";
import type { StateObjects } from "./objects.js";

/**
 * Where the infrastructure binary keeps its state and encrypted store, in the BINARY's own words (its
 * config's `home`): a bucket in one of these accounts, or a folder. The host spec names the same three
 * by where the state lives (`state.orchestrator.backend`: `r2`, `s3`, `file`); `stateFor` maps one to the
 * other, and nothing else does.
 */
export type StateHome = "cloudflare" | "aws" | "local";

/**
 * The backend a host spec names (`state.orchestrator.backend`). Both folder backends are the
 * binary's `local` home: `file` is a folder that outlives the run (the data folder), `ephemeral`
 * one that ends with the machine (the runtime folder).
 */
export type StateBackendName = "r2" | "s3" | "file" | "ephemeral";

export interface StateBackend {
  readonly kind: "orchestrator";
  /** The backend the spec names: what `state export` records and `state move` changes. */
  readonly backend: StateBackendName;
  /** Which home the binary opens (`StackEntry.home`): the ONLY place the engine learns it. */
  readonly home: StateHome;
  /** The app name the state is kept under (`<home>/app/<name>/<stage>`). */
  readonly app: string;
  /** The stage: the host id. */
  readonly stage: string;
  /** The stack as the binary wants it: `<app>/<host id>`. */
  readonly stackName: string;
  /**
   * The backend URL, NON-SECRET. Readable without any credential, so a
   * workflow can name the backend (job summary) before `env()` — which
   * THROWS on missing credentials — is consulted.
   */
  readonly backendUrl: string;
  /**
   * ASYNC SETUP a backend needs before `env()` can answer: today only the AWS
   * home that opens with a role (`state.orchestrator.oidc`), which swaps the
   * runner's identity token for short-lived credentials. Idempotent and cached
   * for the process; absent where `env()` needs nothing asynchronous. Callers
   * that are about to run the binary go through `openState` (host/engine.ts),
   * which awaits it.
   */
  prepare?(deps: { fetch: FetchLike }): Promise<void>;
  /** Environment the binary and its children run with. */
  env(): NodeJS.ProcessEnv;
  /**
   * The home's objects, for what the engine keeps beside the binary's state (a person's pod
   * checkpoints): THROWS, naming why, for a home whose store the engine does not open itself.
   */
  objects(deps: { fetch?: typeof fetch }): StateObjects;
  describe(): string;
  /**
   * The home's objects, for `state export`, `import` and `move`: THROWS, naming why, for a home
   * that keeps part of its state where no object store reaches. Called after `prepare`.
   */
  objects(deps: { fetch?: typeof fetch }): StateObjects;
}
