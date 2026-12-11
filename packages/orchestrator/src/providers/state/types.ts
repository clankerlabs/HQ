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

/** Where the infrastructure binary keeps its state and encrypted store: a bucket in one of these, or a folder. */
export type StateHome = "cloudflare" | "aws" | "local";

export interface StateBackend {
  readonly kind: "orchestrator";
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
  describe(): string;
}
