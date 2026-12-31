// What the Worker is bound to: the four Durable Object namespaces, the tools server's address and the settings.
// Every setting is text (a binding of the config src/server/serve.ts renders, where each is described); a secret is a
// `fromEnvironment` binding of the same shape. All are optional: what a missing one means is where it is read.
import type { Auth } from "../auth/object.ts";
import type { BoardObject } from "../board/object.ts";
import type { BoardRegistry } from "../board/registry.ts";
import type { Workspace } from "../workspace/object.ts";

/** The settings that are text and no secret (`GITHUB_SETTINGS` and `TUNABLES`, src/server/serve.ts). */
type Setting =
  | "GATEWAY_ACCESS_RECHECK_S"
  | "GATEWAY_ACCESS_UNKNOWN_MS"
  | "GATEWAY_ADMIT"
  | "GATEWAY_AGENT_FORGET_MS"
  | "GATEWAY_AGENT_OFFLINE_MS"
  | "GATEWAY_ALARM_MS"
  | "GATEWAY_APP_ORIGIN"
  | "GATEWAY_AUTH"
  | "GATEWAY_BOARD_GUESTS"
  | "GATEWAY_BOARD_PEERS"
  | "GATEWAY_BOARD_TEAMS"
  | "GATEWAY_BROKER_EPOCH"
  | "GATEWAY_BROKER_REQUIRE_EXPIRY"
  | "GATEWAY_BROKER_TOKEN_TTL_DAYS"
  | "GATEWAY_CONNECT_SERVERS"
  | "GATEWAY_DEFAULT_MANAGERS"
  | "GATEWAY_DEFAULT_WORKSPACE"
  | "GATEWAY_DEVICE_FLOW"
  | "GATEWAY_GITHUB_API"
  | "GATEWAY_GITHUB_APP_ID"
  | "GATEWAY_GITHUB_CLIENT_ID"
  | "GATEWAY_GITHUB_ORG"
  | "GATEWAY_GITHUB_REPOS"
  | "GATEWAY_GITHUB_URL"
  | "GATEWAY_GITHUB_USERS"
  | "GATEWAY_IDENTITY_ID"
  | "GATEWAY_NARROW_DEFAULT_BOARD"
  | "GATEWAY_OPEN_RATE_SCALE"
  | "GATEWAY_PEERS"
  | "GATEWAY_POD_ORIGIN"
  | "GATEWAY_POD_ZONE"
  | "GATEWAY_PUBLIC_ORIGIN"
  | "GATEWAY_REVOKE_RETRY_MS"
  | "GATEWAY_TOKEN_TTL_DAYS"
  | "GATEWAY_TOOLS_CHECK_MS"
  | "GATEWAY_TOOLS_ORIGIN";

/** The settings that are secret (`SECRET_SETTINGS`, src/server/serve.ts). */
type Secret =
  | "GATEWAY_BROKER_SECRET"
  | "GATEWAY_BROKER_SECRET_PREVIOUS"
  | "GATEWAY_CONNECT_KEY"
  | "GATEWAY_EDGE_SECRET"
  | "GATEWAY_GITHUB_APP_KEY"
  | "GATEWAY_GITHUB_CLIENT_SECRET"
  | "GATEWAY_IDENTITY_KEY"
  | "GATEWAY_TOOLS_SECRET";

/** The settings alone: what a function that reads configuration and calls nothing takes. */
export type Settings = { readonly [name in Setting | Secret]?: string };

export interface Env extends Settings {
  readonly WORKSPACE: DurableObjectNamespace<Workspace>;
  readonly AUTH: DurableObjectNamespace<Auth>;
  readonly BOARD: DurableObjectNamespace<BoardObject>;
  readonly BOARD_REGISTRY: DurableObjectNamespace<BoardRegistry>;
  /** The tools server this host runs, on the containers' own network; unbound when it runs none. */
  readonly TOOLS?: Fetcher;
}
