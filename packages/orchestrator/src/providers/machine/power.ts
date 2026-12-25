import type { FetchLike } from "../ingress/cloudflare-tunnel.js";

/** What a call about a server's power is made with: the cloud's credentials as environment, and the engine's seams. */
export interface PowerCall {
  env: Readonly<Record<string, string | undefined>>;
  fetch: FetchLike;
  now: () => Date;
}

/** A server that costs nothing for its machine while it is stopped, and keeps its disk and its address. */
export interface ServerPower {
  state(call: PowerCall): Promise<"running" | "stopping" | "stopped">;
  /** Starts a stopped server; returns once the cloud took the order, not once it answers. */
  start(call: PowerCall): Promise<void>;
}
