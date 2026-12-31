// The services a person may connect: GATEWAY_CONNECT_SERVERS, a JSON list the engine renders from the repositories'
// `agents.http[].connect` blocks and the fleet file's `integrations[]`:
//
//   [{ name, label, url, scopes: [...], mintUrl | null, revokeUrl | null, api?, manage? }]
//
// `url` is the server's MCP endpoint; nothing about OAuth is configured. An entry with `api` is an INTEGRATION: a
// connection the gateway itself uses for the person, at that address, and no pod receives. `mintUrl` and `revokeUrl` are
// the product's contract with the server, not OAuth plumbing.
import { isObject } from "@clankerlabs/common/core/values";
import type { Settings } from "../shared/env.ts";
import { list, parseJson, string } from "../shared/json.ts";

export interface ConnectServer {
  readonly name: string;
  readonly label: string;
  readonly url: string;
  readonly scopes: readonly string[];
  readonly mintUrl: string | null;
  readonly revokeUrl: string | null;
  readonly api?: string;
  readonly manage?: true;
}
export type Integration = ConnectServer & { readonly api: string };
export const isIntegration = (server: ConnectServer): server is Integration =>
  server.api !== undefined;

const CONNECT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCOPE_RE = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;
const LABEL_MAX = 80;

const isLoopback = (host: string): boolean =>
  host === "localhost" || host === "[::1]" || /^127\./.test(host);

/** An https address with no credentials and no fragment (plain http only for this machine), or null. */
export function httpsUrl(value: unknown): string | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (
    !url ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && isLoopback(url.hostname)))
  )
    return null;
  return url.username || url.password || url.hash ? null : url.href;
}

/** An address a service handed out: as `httpsUrl`, and on this machine only when the service itself is. */
export function discoveredUrl(
  value: unknown,
  serverUrl: string,
): string | null {
  const url = httpsUrl(value);
  return url &&
    isLoopback(new URL(url).hostname) &&
    !isLoopback(new URL(serverUrl).hostname)
    ? null
    : url;
}

/** One entry of the setting, or null when it is not one. */
function serverOf(entry: unknown): ConnectServer | null {
  if (!isObject(entry)) return null;
  const name = string(entry.name);
  const url = httpsUrl(entry.url);
  const mintUrl = httpsUrl(entry.mintUrl);
  const revokeUrl = httpsUrl(entry.revokeUrl);
  if (
    !CONNECT_NAME_RE.test(name) ||
    !url ||
    (entry.mintUrl && !mintUrl) ||
    (entry.revokeUrl && !revokeUrl)
  )
    return null;
  const label = string(entry.label).trim().slice(0, LABEL_MAX) || name;
  const scopes = list(entry.scopes).filter(
    (s): s is string => typeof s === "string" && SCOPE_RE.test(s),
  );
  const server: ConnectServer = {
    name,
    label,
    url,
    scopes,
    mintUrl,
    revokeUrl,
  };
  if (!entry.api) return server;
  // An integration holds the person's OAuth token, never a minted key, and its API is on the host the token is for.
  const api = httpsUrl(entry.api)?.replace(/\/+$/, "");
  if (
    !api ||
    new URL(api).search ||
    new URL(url).search ||
    new URL(api).origin !== new URL(url).origin ||
    mintUrl ||
    revokeUrl
  )
    return null;
  return { ...server, api, ...(entry.manage === true ? { manage: true } : {}) };
}

/**
 * The services a person may connect; an entry that is not one is left out.
 * @public Read by name from tests/gateway-settings.test.ts (a `node -e` import, which knip cannot see).
 */
export function connectServers(env: Settings): ConnectServer[] {
  const servers = new Map<string, ConnectServer>();
  for (const entry of list(parseJson(env.GATEWAY_CONNECT_SERVERS ?? ""))) {
    const server = serverOf(entry);
    if (server && !servers.has(server.name)) servers.set(server.name, server);
  }
  return [...servers.values()];
}

/**
 * What people call the service behind a server: the label of the integration on the same host when there is one, else the
 * server's own. Only ever shown, never matched.
 */
export function serviceLabel(
  server: ConnectServer,
  servers: readonly ConnectServer[],
): string {
  const { host } = new URL(server.url);
  return (
    servers.find((s) => isIntegration(s) && new URL(s.url).host === host) ??
    server
  ).label;
}

/** Where people go for the service: the host name of its address, without a leading `www.`. Only ever shown. */
export const serviceHost = (server: Pick<ConnectServer, "url">): string =>
  new URL(server.url).hostname.replace(/^www\./, "");

/** The name of the integration at `origin` (the tools server this host runs), or null when none is declared there. */
export const integrationAt = (env: Settings, origin: string): string | null =>
  connectServers(env).find(
    (s) => isIntegration(s) && new URL(s.api).origin === origin,
  )?.name ?? null;
