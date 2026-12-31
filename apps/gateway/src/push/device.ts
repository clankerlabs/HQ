// A device of a person's: the address and the keys their browser made for this gateway (`PushSubscription`).
import { unbase64 } from "../shared/encoding.ts";
import { at } from "../shared/json.ts";

export interface Device {
  readonly endpoint: string;
  /** The browser's public key, and its secret, in base64url. */
  readonly p256dh: string;
  readonly auth: string;
  /** The origin of the web app the device opens. */
  readonly app: string;
}

/**
 * The push services of the browsers' makers. The endpoint is an address the browser hands over, so it is only ever dialled
 * when it is one of these: a person cannot make this server call anything else.
 */
const PUSH_HOSTS = [
  "fcm.googleapis.com",
  ".push.apple.com",
  ".push.services.mozilla.com",
  ".notify.windows.com",
];
const ENDPOINT_MAX = 1000;

const isLoopback = (host: string): boolean =>
  host === "localhost" || host === "127.0.0.1";

/** `local`: an address of this machine is taken too, for a test double. */
interface Allowed {
  readonly local?: boolean;
}

/** The endpoint when it is a push service's own https address, else null. */
export function pushEndpoint(
  value: unknown,
  { local = false }: Allowed = {},
): string | null {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.href.length > ENDPOINT_MAX || url.username || url.password)
    return null;
  if (local && url.protocol === "http:" && isLoopback(url.hostname))
    return url.href;
  if (url.protocol !== "https:" || url.port) return null;
  return PUSH_HOSTS.some((h) =>
    h.startsWith(".") ? url.hostname.endsWith(h) : url.hostname === h,
  )
    ? url.href
    : null;
}

function keyOf(value: unknown, bytes: number): string | null {
  try {
    return typeof value === "string" && unbase64(value).length === bytes
      ? value
      : null;
  } catch {
    return null;
  }
}

/** What a browser handed over, checked, or null. */
export function parseDevice(
  body: unknown,
  allowed: Allowed = {},
): Device | null {
  const endpoint = pushEndpoint(at(body, "subscription", "endpoint"), allowed);
  const p256dh = keyOf(at(body, "subscription", "keys", "p256dh"), 65);
  const auth = keyOf(at(body, "subscription", "keys", "auth"), 16);
  const app = URL.parse(String(at(body, "app")));
  if (
    !endpoint ||
    !p256dh ||
    !auth ||
    !app ||
    !(
      app.protocol === "https:" ||
      (app.protocol === "http:" && isLoopback(app.hostname))
    )
  )
    return null;
  return { endpoint, p256dh, auth, app: app.origin };
}
