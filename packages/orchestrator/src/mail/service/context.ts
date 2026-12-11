import type { ClientRecord } from "../contract.js";
import type { KeyRing } from "./keys.js";
import type { CommandAnswer } from "./object.js";
import type { Registry } from "./registry.js";
import type { MailDeps, MailEnv } from "./types.js";
import type { ServiceConfig } from "./util.js";

/** What every handler is given: the request's bindings and the isolate's caches. */
export interface HandlerContext {
  env: MailEnv;
  deps: MailDeps;
  cfg: ServiceConfig;
  registry: Registry;
  keys: KeyRing;
}

/** Hand a command to the client's own Durable Object. */
export async function callObject(
  env: MailEnv,
  clientId: string,
  path: "submit" | "send" | "inbound",
  command: unknown,
): Promise<CommandAnswer> {
  const stub = env.CLIENTS.get(env.CLIENTS.idFromName(clientId));
  const res = await stub.fetch(`https://mail-client/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`client object answered ${res.status}`);
  return (await res.json()) as CommandAnswer;
}

/** Hand a list command to the client's own Durable Object; the answer's shape is the command's. */
export async function callList<T>(
  env: MailEnv,
  clientId: string,
  command: "subscribe" | "confirm" | "unsubscribe" | "count" | "send",
  body: unknown,
): Promise<T> {
  const stub = env.CLIENTS.get(env.CLIENTS.idFromName(clientId));
  const res = await stub.fetch(`https://mail-client/lists/${command}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`client object answered ${res.status}`);
  return (await res.json()) as T;
}

/** CORS headers for an origin the record allows, and none for any other. */
export function corsFor(
  record: ClientRecord,
  origin: string | null,
  methods = "POST, OPTIONS",
): Record<string, string> {
  if (!origin || !record.origins.includes(origin)) return { vary: "Origin" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": methods,
    "access-control-allow-headers": "Content-Type, Accept",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}
