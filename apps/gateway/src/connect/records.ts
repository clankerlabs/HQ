// The two readers of a person's connections, decrypted. The broker (`GET /broker/connections`, src/broker/routes.ts) hands a pod
// its SUBJECT's own rows and nobody else's, and no integration's; the gateway itself uses one integration for the person
// who asks (src/integrations). A token never leaves for anywhere else.
import { authStore } from "../auth/client.ts";
import type { Env } from "../shared/env.ts";
import { discover } from "./discovery.ts";
import { refreshTokens } from "./oauth.ts";
import { abandon } from "./revoke.ts";
import {
  connectServers,
  type ConnectServer,
  type Integration,
  isIntegration,
} from "./servers.ts";
import type { ConnectionRow } from "./store.ts";
import {
  connectKey,
  type OAuthTokens,
  openCredential,
  sealValue,
} from "./vault.ts";

/** A token is renewed when it expires within this long of being handed out. */
const RENEW_WITHIN_MS = 5 * 60 * 1000;

/** The value a row holds now, renewed first when it is about to run out; null when there is none to use any more. */
async function liveValue(
  env: Env,
  key: CryptoKey,
  server: ConnectServer,
  row: ConnectionRow,
): Promise<{ value: string } | "expired" | null> {
  const credential = await openCredential(key, row);
  if (!credential) return null;
  if ("key" in credential) return { value: credential.key };
  const live = await liveTokens(env, key, server, row, credential);
  if (!live) return null;
  return live.expires_at !== undefined && live.expires_at <= Date.now()
    ? "expired"
    : { value: live.access_token };
}

// Readers that arrive while a renewal runs share its answer: an issuer that rotates refresh tokens refuses the second.
const renewing = new Map<string, Promise<OAuthTokens | null>>();

function liveTokens(
  env: Env,
  key: CryptoKey,
  server: ConnectServer,
  row: ConnectionRow,
  held: OAuthTokens,
): Promise<OAuthTokens | null> {
  const { refresh_token, expires_at } = held;
  if (
    !refresh_token ||
    expires_at === undefined ||
    expires_at - Date.now() >= RENEW_WITHIN_MS
  )
    return Promise.resolve(held);
  const id = `${row.login}\n${row.name}`;
  const running =
    renewing.get(id) ??
    renew(env, key, server, row, { ...held, refresh_token }).finally(() =>
      renewing.delete(id),
    );
  renewing.set(id, running);
  return running;
}

/** The renewed tokens, stored; the held ones when the issuer gives none; null when the connection ended meanwhile. */
async function renew(
  env: Env,
  key: CryptoKey,
  server: ConnectServer,
  row: ConnectionRow,
  held: OAuthTokens & { refresh_token: string },
): Promise<OAuthTokens | null> {
  const fresh = await discover(server)
    .then((endpoints) => refreshTokens(endpoints, held))
    .catch(() => null);
  if (!fresh) return held;
  const store = authStore(env).connections;
  const { login, name } = row;
  if (
    await store.renew(
      row,
      await sealValue(key, login, name, fresh),
      fresh.expires_at ?? null,
    )
  )
    return fresh;
  // The access token just issued belongs to nobody now. (Never the refresh token: it may be the very one the row that
  // won still holds.)
  await abandon(env, key, server, login, {
    client_id: fresh.client_id,
    access_token: fresh.access_token,
  });
  const now = await store.one(login, name);
  const credential = now && (await openCredential(key, now));
  return credential && !("key" in credential) ? credential : null;
}

export interface PodConnections {
  readonly configured: boolean;
  readonly version: number;
  readonly connections: { name: string; value: string }[];
}

/**
 * A person's connections for their own pod, and the VERSION they are. A row of a service the fleet no longer declares, or
 * one that does not decrypt, is left out. A renewal moves the version past the one answered, so a pod that waits on it
 * reads once more and gets the same token. Without the key: none, and still the store's version, so that a waiting pod
 * does not spin.
 */
export async function connectionsFor(
  env: Env,
  login: string,
): Promise<PodConnections> {
  const { version, rows } = await authStore(env).connections.read(login);
  const key = await connectKey(env);
  if (!key) return { configured: false, version, connections: [] };
  const servers = connectServers(env);
  const connections: PodConnections["connections"] = [];
  for (const row of rows) {
    const server = servers.find((s) => s.name === row.name);
    // A connection to an integration is never handed to a pod, whatever the pod asks.
    if (!server || isIntegration(server)) continue;
    const live = await liveValue(env, key, server, row);
    if (live && live !== "expired")
      connections.push({ name: row.name, value: live.value });
  }
  return { configured: true, version, connections };
}

/** Holds the broker's read while the person's version is still `since`, at most `waitMs`. */
export const waitForConnections = (
  env: Env,
  login: string,
  since: number,
  waitMs: number,
): Promise<number> =>
  authStore(env).connections.waitForChange(login, since, waitMs);

/**
 *   off            this server has no connect key
 *   unknown        there is no such integration
 *   not_connected  the person has no connection to it
 *   expired        the token ran out and could not be renewed: connect again
 */
export type IntegrationConnection =
  | { state: "ok"; server: Integration; token: string }
  | { state: "not_connected" | "expired"; server: Integration }
  | { state: "off" | "unknown" };

/** One person's own connection to an integration, for the gateway's calls on their behalf: only its `api` may see the token. */
export async function integrationConnection(
  env: Env,
  login: string,
  name: string,
): Promise<IntegrationConnection> {
  const server = connectServers(env).find((s) => s.name === name);
  if (!server || !isIntegration(server)) return { state: "unknown" };
  const key = await connectKey(env);
  if (!key) return { state: "off" };
  const row = await authStore(env).connections.one(login, name);
  const live = row && (await liveValue(env, key, server, row));
  if (!live) return { state: "not_connected", server };
  return live === "expired"
    ? { state: "expired", server }
    : { state: "ok", server, token: live.value };
}
