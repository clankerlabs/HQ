import {
  DEFAULT_LIMITS,
  mailError,
  type ClientLimits,
  type MailErrorCode,
} from "../contract.js";
import type { MailDeps, MailEnv } from "./types.js";

/** The HTTP status each error code answers with. */
const ERROR_STATUS: Record<MailErrorCode, number> = {
  UNKNOWN_CLIENT: 404,
  UNKNOWN_FORM: 404,
  ORIGIN_NOT_ALLOWED: 403,
  CAPTCHA_FAILED: 403,
  INVALID_FIELD: 400,
  RATE_LIMITED: 429,
  QUOTA_EXCEEDED: 429,
  UNAUTHORIZED: 401,
  RECIPIENT_NOT_ALLOWED: 403,
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  PROVIDER_FAILED: 502,
  UNKNOWN_LIST: 404,
  LISTS_UNAVAILABLE: 501,
  LIST_NOT_ENABLED: 403,
};

export type LogEvent =
  | "mail.refused"
  | "mail.delivered"
  | "mail.deferred"
  | "mail.dropped";

/**
 * One structured line per event: the client and a REASON (a fixed word), never
 * a token, an address, a field value or a body.
 */
export function logEvent(
  deps: MailDeps,
  event: LogEvent,
  clientId: string,
  reason: string,
): void {
  const line = JSON.stringify({ event, clientId, reason });
  (deps.log ?? ((l: string) => console.log(l)))(line);
}

export const nowOf = (deps: MailDeps) => (deps.now ? deps.now() : Date.now());

export const idOf = (deps: MailDeps) =>
  deps.randomId ? deps.randomId() : globalThis.crypto.randomUUID();

export const fetchOf = (deps: MailDeps) =>
  deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));

const BASE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...BASE_HEADERS,
      ...headers,
    },
  });
}

export function errorResponse(
  code: MailErrorCode,
  message: string,
  details?: unknown,
  headers: Record<string, string> = {},
): Response {
  return json(ERROR_STATUS[code], mailError(code, message, details), headers);
}

export function redirect(
  location: string,
  headers: Record<string, string> = {},
): Response {
  return new Response(null, {
    status: 303,
    headers: { location, ...BASE_HEADERS, ...headers },
  });
}

/** The service's settings, read from the Worker's variables. */
export interface ServiceConfig {
  from: string;
  provider: string;
  /** What the provider can reach. Anything but `any` is `verified`. */
  recipients: "verified" | "any";
  allowOpenRecipients: boolean;
  maxima: ClientLimits;
  inboundDomain?: string;
}

export function configOf(env: MailEnv): ServiceConfig {
  const maxima = { ...DEFAULT_LIMITS };
  if (env.MAIL_MAXIMA) {
    try {
      const raw = JSON.parse(env.MAIL_MAXIMA) as Partial<ClientLimits>;
      for (const k of Object.keys(maxima) as (keyof ClientLimits)[]) {
        const v = raw?.[k];
        if (typeof v === "number" && Number.isInteger(v) && v >= 1)
          maxima[k] = v;
      }
    } catch {
      // A malformed MAIL_MAXIMA keeps the defaults: the component writes it.
    }
  }
  return {
    from: (env.MAIL_FROM ?? "").trim().toLowerCase(),
    provider: (env.MAIL_PROVIDER ?? "cloudflare").trim(),
    recipients: env.MAIL_RECIPIENTS === "any" ? "any" : "verified",
    allowOpenRecipients: env.MAIL_ALLOW_OPEN_RECIPIENTS === "true",
    maxima,
    ...(env.MAIL_INBOUND_DOMAIN
      ? { inboundDomain: env.MAIL_INBOUND_DOMAIN.trim().toLowerCase() }
      : {}),
  };
}

/** Read at most `max` bytes of a request body; `null` when it is larger. */
export async function readBody(
  request: Request,
  max: number,
): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > max) return null;
  const buf = new Uint8Array(await request.arrayBuffer());
  if (buf.byteLength > max) return null;
  return new TextDecoder().decode(buf);
}

/** The UTC day (`YYYY-MM-DD`) and hour bucket of a time. */
export const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const utcHour = (ms: number) => Math.floor(ms / 3_600_000);
