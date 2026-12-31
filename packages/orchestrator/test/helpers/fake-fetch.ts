import type { FetchLike } from "../../src/providers/ingress/cloudflare-tunnel.ts";

export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | undefined;
  /** The redirect mode the caller asked for (`manual` on the org membership check). */
  redirect?: "manual" | "follow" | undefined;
}

type RouteAnswer =
  | { status?: number; body: unknown; headers?: Record<string, string> }
  | undefined;
export type Route = (call: Call) => RouteAnswer | Promise<RouteAnswer>;

/** A fetch that records every call and answers from an ordered list of routes. */
/**
 * The Tailscale OAuth token exchange as the real endpoint answers it: 200 with
 * a token for the one client the test secrets hold, 401 for anything else —
 * a missing credential arrives as the literal string "undefined" and the
 * real API refuses it exactly like a wrong one (host-diagnostics).
 */
export function tailscaleOAuthRoute(
  client: { clientId: string; clientSecret: string },
  token = "ts-access",
): Route {
  return (c) => {
    if (!c.url.endsWith("/oauth/token")) return undefined;
    const form = new URLSearchParams(String(c.body ?? ""));
    const ok =
      form.get("client_id") === client.clientId &&
      form.get("client_secret") === client.clientSecret;
    return ok
      ? { body: { access_token: token } }
      : { status: 401, body: { message: "invalid client" } };
  };
}

export function fakeFetch(routes: Route[]): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init = {}) => {
    const call: Call = {
      url,
      method: init.method ?? "GET",
      headers: init.headers ?? {},
      body: init.body,
      redirect: init.redirect,
    };
    calls.push(call);
    for (const route of routes) {
      const r = await route(call);
      if (r) {
        const status = r.status ?? 200;
        const text =
          typeof r.body === "string" ? r.body : JSON.stringify(r.body);
        const headers = new Map(
          Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
        );
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () => text,
          headers: {
            get: (name: string) => headers.get(name.toLowerCase()) ?? null,
          },
        };
      }
    }
    return {
      ok: false,
      status: 599,
      text: async () => `unrouted ${call.method} ${url}`,
    };
  };
  return { fetch, calls };
}

export const writes = (c: Call) =>
  c.method !== "GET"
    ? { body: { success: true, result: { id: "w" } } }
    : undefined;

export const mutations = (calls: Call[]) =>
  calls
    .filter((c) => c.method !== "GET")
    .map((c) => `${c.method} ${c.url.split("/zones/")[1]}`);
