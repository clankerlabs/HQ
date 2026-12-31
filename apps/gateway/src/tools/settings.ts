// The tools server this host runs (`tools:` of the host spec): one integration server for the whole team, whose only way
// in is this gateway's sign-in.
//
// Settings: GATEWAY_TOOLS_ORIGIN (its public address), GATEWAY_TOOLS_ADDRESS (where it answers on the containers' network,
// the `TOOLS` binding), GATEWAY_TOOLS_SECRET (shared with it). Without them there is none.
import { podSettings } from "../auth/settings.ts";
import type { Env } from "../shared/env.ts";
import { parseManagers } from "../shared/names.ts";

export interface ToolsSettings {
  readonly origin: string;
  readonly publicOrigin: string;
  /** Who this gateway says it is, as the provider that signs people in there. */
  readonly issuer: string;
  /** The app's page a browser is sent to for it. */
  readonly authorize: string;
  readonly clientId: string;
  readonly callback: string;
  /** Where a service sends the browser after a sign-in to it (the server's own setting names it: host/tools.ts). */
  readonly toolsCallback: string;
  readonly secret: string;
  readonly server: Fetcher;
}

/** What the pair needs, or null when this host runs no tools server. */
export function toolsSettings(env: Env): ToolsSettings | null {
  const origin = (env.GATEWAY_TOOLS_ORIGIN ?? "").replace(/\/+$/, "");
  const publicOrigin = (env.GATEWAY_PUBLIC_ORIGIN ?? "").replace(/\/+$/, "");
  const { appOrigin } = podSettings(env);
  if (
    !origin ||
    !publicOrigin ||
    !appOrigin ||
    !env.GATEWAY_TOOLS_SECRET ||
    !env.GATEWAY_BROKER_SECRET ||
    !env.TOOLS
  )
    return null;
  return {
    origin,
    publicOrigin,
    issuer: `${publicOrigin}/sign-in`,
    authorize: `${appOrigin}/auth/tools`,
    clientId: new URL(origin).host,
    callback: `${origin}/api/auth/callback/sso`,
    toolsCallback: `${publicOrigin}/tools/callback`,
    secret: env.GATEWAY_TOOLS_SECRET,
    server: env.TOOLS,
  };
}

/** Is `url` the tools server that runs beside this gateway? */
export const isHosted = (env: Env, url: string): boolean =>
  toolsSettings(env)?.origin === new URL(url).origin;

/** The logins that manage this gateway, and so the tools server beside it. */
export const managersOf = (env: Env) =>
  parseManagers(env.GATEWAY_DEFAULT_MANAGERS).logins;

/**
 * WHO SOMEONE IS THERE is `<GitHub account number>-<seat>`. The number and never the login, because a login can be renamed
 * and taken by another person. The seat goes up when a person is removed: a person let in again is a new member, with none
 * of what they held before.
 */
export const memberId = (githubId: number, seat: number): string =>
  `${githubId}-${seat}`;

/** The address of a member: one this gateway vouches for, on its own host name. A person's real one is never asked for. */
export const memberEmail = (
  { publicOrigin }: ToolsSettings,
  id: string,
): string => `${id}@${new URL(publicOrigin).hostname}`;
