// Limits on the endpoints nobody has signed in to.
//
// Each of these makes this server call GitHub (or writes a row for Better Auth) for whoever asks. A limit per client
// address stops one source from using them to burn GitHub's rate limit or to fill the object's storage; a second, global
// limit per endpoint bounds the whole even when the address is not trustworthy.
//
// The address is `cf-connecting-ip` (set by Cloudflare in front of the tunnel) or, without it, the LAST `x-forwarded-for`
// entry (the one the nearest proxy added; the ones before it are the client's own to write). The app's backend calls the
// sign-in start from its own address for every visitor, so it states the visitor's in two headers of its own: the address,
// and a MAC over it and the minute under a secret only the app and this server hold (GATEWAY_EDGE_SECRET). The address is
// the visitor's only when the MAC verifies; a header without one, or with a wrong or stale one, is ignored. The web flow's
// limits are generous (a bound, not a fairness rule) for as long as the app does not state the visitor.
import type { Env, Settings } from "../shared/env.ts";
import { hmacHex, sameHex } from "../shared/encoding.ts";
import { fail } from "../shared/http.ts";
import { authStore } from "./client.ts";

interface OpenLimit {
  readonly name: string;
  readonly perAddress: number;
  readonly all: number;
}
const LIMITS: ReadonlyMap<string, OpenLimit> = new Map([
  ["POST /auth/token", { name: "token", perAddress: 20, all: 600 }],
  ["POST /auth/device", { name: "device", perAddress: 20, all: 600 }],
  [
    "POST /auth/device/token",
    { name: "device-token", perAddress: 120, all: 1200 },
  ],
  [
    "POST /auth/sign-in/social",
    { name: "web-start", perAddress: 120, all: 1200 },
  ],
  [
    "GET /auth/callback/github",
    { name: "web-callback", perAddress: 120, all: 1200 },
  ],
  [
    "POST /sign-in/token",
    { name: "sign-in-token", perAddress: 600, all: 1200 },
  ],
]);
const WINDOW_MS = 60_000;

/** The headers the app's backend states the visitor's address in (apps/client/pages/_worker.ts holds its own copy of the names). */
const EDGE_ADDRESS_HEADER = "x-gateway-client-ip";
const EDGE_MAC_HEADER = "x-gateway-client-mac";
const EDGE_SECRET_MIN_LENGTH = 16;
const EDGE_SKEW_MINUTES = 1;
const address = (value: string | null | undefined): string =>
  /^[0-9a-fA-F:.]{2,45}$/.test(value?.trim() ?? "")
    ? (value ?? "").trim().toLowerCase()
    : "";

/** The secret the app's backend and this server share, or "" (unset, or too short to be one). */
function edgeSecret(env: Settings): string {
  const secret = env.GATEWAY_EDGE_SECRET?.trim() ?? "";
  return secret.length >= EDGE_SECRET_MIN_LENGTH ? secret : "";
}

/** The visitor's address the app's backend vouches for, or "" (no secret, no header, a bad or stale MAC). */
async function vouchedAddress(
  env: Settings,
  request: Request,
): Promise<string> {
  const secret = edgeSecret(env);
  const stated = address(request.headers.get(EDGE_ADDRESS_HEADER));
  const [, minute, mac] =
    /^(\d{1,12})\.([0-9a-f]{64})$/.exec(
      request.headers.get(EDGE_MAC_HEADER)?.trim() ?? "",
    ) ?? [];
  if (!secret || !stated || !minute || !mac) return "";
  if (
    Math.abs(Number(minute) - Math.floor(Date.now() / 60_000)) >
    EDGE_SKEW_MINUTES
  )
    return "";
  return sameHex(
    mac,
    await hmacHex(secret, `edge-v1\n${stated}\n${Number(minute)}`),
  )
    ? stated
    : "";
}

async function clientAddress(env: Settings, request: Request): Promise<string> {
  return (
    (await vouchedAddress(env, request)) ||
    address(request.headers.get("cf-connecting-ip")) ||
    address(request.headers.get("x-forwarded-for")?.split(",").at(-1)) ||
    "unknown"
  );
}

let noticeShown = false;
function noticeWithoutSecret(env: Settings): void {
  if (noticeShown || edgeSecret(env)) return;
  noticeShown = true;
  console.warn(
    JSON.stringify({
      auth: "edge_secret_unset",
      detail:
        "GATEWAY_EDGE_SECRET is not set (or shorter than 16 characters): the web sign-in limits count the app's own address, not the visitor's",
    }),
  );
}

/** A 429 when this address, or `route` (`POST /auth/token`) as a whole, is over its limit; else null. */
export async function openLimited(
  env: Env,
  request: Request,
  route: string,
): Promise<Response | null> {
  const limit = LIMITS.get(route);
  if (!limit) return null;
  if (limit.name.startsWith("web-")) noticeWithoutSecret(env);
  // GATEWAY_OPEN_RATE_SCALE multiplies every limit: for a deployment whose people all share one address, and for the test
  // suites, which sign in far more often than any person does.
  const scale = Math.min(
    1000,
    Math.max(1, Math.floor(Number(env.GATEWAY_OPEN_RATE_SCALE)) || 1),
  );
  const { limits } = authStore(env);
  const counted = [
    { scope: `ip:${await clientAddress(env, request)}`, max: limit.perAddress },
    { scope: "all", max: limit.all },
  ];
  for (const { scope, max } of counted) {
    const hit = await limits.hit(`open:${limit.name}:${scope}`, {
      limit: max * scale,
      window_ms: WINDOW_MS,
    });
    if (!hit.ok)
      return fail(
        429,
        "rate_limited",
        `too many requests; try again in ${hit.retry_after_s} s`,
        {},
        { "retry-after": String(hit.retry_after_s) },
      );
  }
  return null;
}
