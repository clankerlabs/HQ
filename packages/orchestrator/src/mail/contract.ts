/**
 * The mail wire contract, version 1: what a client's stage registers, what a
 * form or a backend sends, and what the service hands back. ONE module, pure and
 * dependency-free, read by the service Worker (bundled), by the `MailService`
 * and `MailClient` components (in the program) and by the tests. docs/mail.md is
 * the adopter page; this file is the definition.
 *
 * Scale rules this shape exists for (docs/mail.md "Many apps"):
 * - a client is data (a registry entry its own stage writes), never code;
 * - the provider is the service's choice, never a client's;
 * - a client holds its own token (only the sha256 is registered) and nothing of
 *   another client's.
 */

export const MAIL_WIRE_VERSION = 1 as const;

/** `{app}.{stage}`: lower-case words, one dot. The registry key and the URL segment. */
export const CLIENT_ID = /^[a-z][a-z0-9-]{0,62}\.[a-z][a-z0-9-]{0,62}$/;
/** A form's name inside a client (`access`, `demo`). */
const FORM_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** The local part a client receives mail on (`{alias}@{inbound domain}`). */
export const ALIAS = /^[a-z][a-z0-9-]{0,63}$/;
/** A list's name inside a client (`blog`, `releases`). */
export const LIST_NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** A field's name: what the HTML form posts and the webhook carries. It starts with a letter, so it can never be the honeypot. */
const FIELD_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/** The hidden field a person never fills; a value in it is a bot. */
export const HONEYPOT_FIELD = "_hp";
/** The field the anti-abuse widget writes its token into. */
export const CAPTCHA_FIELD = "cf-turnstile-response";

/** A client's bearer token starts with this, so a leaked one is recognisable. */
export const TOKEN_PREFIX = "mk_";

export const WEBHOOK_HEADERS = {
  signature: "x-mail-signature",
  timestamp: "x-mail-timestamp",
  delivery: "x-mail-delivery",
} as const;
/** A receiver refuses a webhook older or newer than this. @public */
export const WEBHOOK_MAX_SKEW_SECONDS = 300;

/** Every error code the service answers; clients branch on these, never on the message. @public */
export const MAIL_ERROR_CODES = [
  "UNKNOWN_CLIENT",
  "UNKNOWN_FORM",
  "ORIGIN_NOT_ALLOWED",
  "CAPTCHA_FAILED",
  "INVALID_FIELD",
  "RATE_LIMITED",
  "QUOTA_EXCEEDED",
  "UNAUTHORIZED",
  "RECIPIENT_NOT_ALLOWED",
  "INVALID_INPUT",
  "NOT_FOUND",
  "PROVIDER_FAILED",
  "UNKNOWN_LIST",
  "LISTS_UNAVAILABLE",
  "LIST_NOT_ENABLED",
] as const;
export type MailErrorCode = (typeof MAIL_ERROR_CODES)[number];

export interface MailErrorBody {
  error: { code: MailErrorCode; message: string; details?: unknown };
}

export function mailError(
  code: MailErrorCode,
  message: string,
  details?: unknown,
): MailErrorBody {
  return {
    error: { code, message, ...(details === undefined ? {} : { details }) },
  };
}

type FieldType = "text" | "email" | "select" | "textarea";

export interface FormField {
  name: string;
  type: FieldType;
  /** How the operator mail labels it. Defaults to the name. */
  label?: string;
  required?: boolean;
  /** Characters kept; longer input is refused. Default 200 (textarea 4000). */
  max?: number;
  /** The accepted values of a `select`. */
  options?: string[];
}

export interface FormDefinition {
  fields: FormField[];
  /** Refuse an `email` field on a free-mail domain (gmail.com, …). */
  workEmail?: boolean;
  /** The operator mail's subject. Default `New {form} request`. */
  subject?: string;
}

/** One named mailing list of a client: what its mail is called and where its pages lead. */
export interface ListDefinition {
  /**
   * Whether the list is open. Default `false`: while it is, sign-up, confirm and
   * send answer `LIST_NOT_ENABLED` and store nothing (leaving always works).
   */
  enabled?: boolean;
  /** The sender's display name in this list's mail (the address is the service's own). Required once `enabled`. */
  from?: string;
  /** Put before every subject (`[Blog]`). One short line. */
  subjectPrefix?: string;
  /** Where a subscriber's reply goes. Default: none. */
  replyTo?: string;
  /** Where a sign-up posted without JavaScript is sent back to. Default: the client's `thanksUrl`. */
  thanksUrl?: string;
}

export interface ClientLimits {
  /** Form submissions one address (hashed) may make per hour. */
  submissionsPerIpHour: number;
  /** Form submissions the client accepts per UTC day. */
  submissionsPerDay: number;
  /** `/v1/send` calls the client may make per UTC day. */
  sendsPerDay: number;
}

export const DEFAULT_LIMITS: ClientLimits = {
  submissionsPerIpHour: 5,
  submissionsPerDay: 200,
  sendsPerDay: 200,
};

/** What a client's stage writes into the registry (the KV value under `client:{clientId}`). */
export interface ClientRecord {
  v: typeof MAIL_WIRE_VERSION;
  clientId: string;
  /** The sender's display name (`"{displayName}" <no-reply@…>`). */
  displayName: string;
  /** sha256 (hex) of each accepted bearer token: two entries during a rotation. */
  tokenSha256: string[];
  /** Origins a browser form may post from (`https://example.com`). */
  origins: string[];
  /** Where a form posted without JavaScript is sent back to (303). */
  thanksUrl: string;
  /** Linked by the form kit and every mail to a requester. */
  privacyUrl: string;
  /** The operator inboxes: every submission and inbound mail is sent here. */
  notify: string[];
  /** Who `/v1/send` may mail: the `notify` list only, or any address (needs the service's consent). */
  recipients: "notify" | "any";
  /** Mail the requester a confirmation (needs a provider that reaches any address). */
  confirmations: boolean;
  /** The local part this client receives mail on. */
  inboundAlias?: string;
  /** Where the service delivers signed submissions and inbound mail. */
  webhook?: { url: string };
  forms: Record<string, FormDefinition>;
  /** The mailing lists the service keeps for this client (`POST /v1/lists/{clientId}/{list}/subscribe`). */
  lists?: Record<string, ListDefinition>;
  limits?: Partial<ClientLimits>;
  /** The anti-abuse widget's public key, for the form kit. */
  captchaSiteKey?: string;
  /** Secrets only the service may read, sealed to its public key (see crypto.ts `seal`). */
  sealed?: { captchaSecret?: string };
}

export class RecordError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.path = path;

    this.name = "RecordError";
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function httpsUrl(path: string, v: unknown): string {
  if (typeof v !== "string") throw new RecordError(path, "must be a URL");
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new RecordError(path, "must be a URL");
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:"))
    throw new RecordError(path, "must be https");
  return v;
}

function origin(path: string, v: unknown): string {
  const s = httpsUrl(path, v);
  const u = new URL(s);
  if (u.origin !== s.replace(/\/$/, ""))
    throw new RecordError(path, "must be an origin (scheme and host only)");
  return u.origin;
}

function email(path: string, v: unknown): string {
  if (typeof v !== "string" || !EMAIL.test(v) || v.length > 320)
    throw new RecordError(path, "must be an email address");
  return v.toLowerCase();
}

function positiveInt(path: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1_000_000)
    throw new RecordError(path, "must be a whole number from 1 to 1000000");
  return v;
}

/** Parse a form definition, refusing what the service could not validate. */
function parseForm(path: string, raw: unknown): FormDefinition {
  const f = raw as FormDefinition;
  if (!f || typeof f !== "object" || !Array.isArray(f.fields))
    throw new RecordError(path, "must have `fields`");
  if (f.fields.length === 0 || f.fields.length > 20)
    throw new RecordError(`${path}.fields`, "must hold 1 to 20 fields");
  const seen = new Set<string>();
  const fields = f.fields.map((x, i) => {
    const p = `${path}.fields[${i}]`;
    if (!x || typeof x.name !== "string" || !FIELD_NAME.test(x.name))
      throw new RecordError(p, "name must be lower-case letters, digits, _");
    if (seen.has(x.name)) throw new RecordError(p, "name is used twice");
    seen.add(x.name);
    if (!["text", "email", "select", "textarea"].includes(x.type))
      throw new RecordError(p, "type must be text, email, select or textarea");
    if (x.type === "select") {
      if (
        !Array.isArray(x.options) ||
        x.options.length === 0 ||
        x.options.some((o) => typeof o !== "string" || o.length > 100)
      )
        throw new RecordError(p, "a select needs its options");
    }
    const out: FormField = { name: x.name, type: x.type };
    if (x.label !== undefined) out.label = String(x.label).slice(0, 100);
    if (x.required) out.required = true;
    if (x.max !== undefined) out.max = positiveInt(`${p}.max`, x.max);
    if (x.options) out.options = [...x.options];
    return out;
  });
  if (f.workEmail && !fields.some((x) => x.type === "email"))
    throw new RecordError(path, "`workEmail` needs an email field");
  return {
    fields,
    ...(f.workEmail ? { workEmail: true } : {}),
    ...(f.subject ? { subject: String(f.subject).slice(0, 150) } : {}),
  };
}

function plainLine(path: string, v: unknown, max: number): string {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v.length > max ||
    /["\r\n<>]/.test(v)
  )
    throw new RecordError(path, `must be 1 to ${max} plain characters`);
  return v.trim();
}

/** Parse a client's lists, refusing what the service could not run. */
function parseLists(raw: unknown): Record<string, ListDefinition> {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new RecordError("lists", "must be an object");
  const names = Object.keys(raw);
  if (names.length > 5) throw new RecordError("lists", "at most 5 lists");
  const out: Record<string, ListDefinition> = {};
  for (const name of names) {
    const p = `lists.${name}`;
    if (!LIST_NAME.test(name))
      throw new RecordError(p, "name must be lower-case letters, digits, -");
    const l = (raw as Record<string, ListDefinition>)[name];
    if (!l || typeof l !== "object")
      throw new RecordError(p, "must be an object");
    if (l.enabled !== undefined && typeof l.enabled !== "boolean")
      throw new RecordError(`${p}.enabled`, "must be true or false");
    if (l.enabled === true && l.from === undefined)
      throw new RecordError(
        `${p}.from`,
        "the sender's display name is required once the list is enabled",
      );
    out[name] = {
      ...(l.enabled === true ? { enabled: true } : {}),
      ...(l.from !== undefined
        ? { from: plainLine(`${p}.from`, l.from, 80) }
        : {}),
      ...(l.subjectPrefix !== undefined
        ? {
            subjectPrefix: plainLine(`${p}.subjectPrefix`, l.subjectPrefix, 40),
          }
        : {}),
      ...(l.replyTo !== undefined
        ? { replyTo: email(`${p}.replyTo`, l.replyTo) }
        : {}),
      ...(l.thanksUrl !== undefined
        ? { thanksUrl: httpsUrl(`${p}.thanksUrl`, l.thanksUrl) }
        : {}),
    };
  }
  return out;
}

/** Parse a registry entry. The service and the component run the SAME check. */
export function parseRecord(raw: unknown): ClientRecord {
  const r = raw as ClientRecord;
  if (!r || typeof r !== "object")
    throw new RecordError("record", "not an object");
  if (r.v !== MAIL_WIRE_VERSION)
    throw new RecordError("v", `must be ${MAIL_WIRE_VERSION}`);
  if (typeof r.clientId !== "string" || !CLIENT_ID.test(r.clientId))
    throw new RecordError("clientId", "must be `{app}.{stage}`");
  if (
    typeof r.displayName !== "string" ||
    !r.displayName.trim() ||
    r.displayName.length > 80 ||
    /["\r\n<>]/.test(r.displayName)
  )
    throw new RecordError("displayName", "must be 1 to 80 plain characters");
  if (
    !Array.isArray(r.tokenSha256) ||
    r.tokenSha256.length === 0 ||
    r.tokenSha256.length > 2 ||
    r.tokenSha256.some((h) => typeof h !== "string" || !HEX64.test(h))
  )
    throw new RecordError(
      "tokenSha256",
      "must hold one or two sha256 hex values",
    );
  if (!Array.isArray(r.origins) || r.origins.length > 20)
    throw new RecordError("origins", "must be a list of up to 20 origins");
  const origins = r.origins.map((o, i) => origin(`origins[${i}]`, o));
  if (!Array.isArray(r.notify) || r.notify.length === 0 || r.notify.length > 10)
    throw new RecordError("notify", "must hold 1 to 10 addresses");
  const notify = r.notify.map((a, i) => email(`notify[${i}]`, a));
  if (r.recipients !== "notify" && r.recipients !== "any")
    throw new RecordError("recipients", "must be `notify` or `any`");
  if (r.inboundAlias !== undefined && !ALIAS.test(r.inboundAlias))
    throw new RecordError(
      "inboundAlias",
      "must be lower-case letters, digits, -",
    );
  if (!r.forms || typeof r.forms !== "object")
    throw new RecordError("forms", "must be an object");
  const names = Object.keys(r.forms);
  if (names.length > 10) throw new RecordError("forms", "at most 10 forms");
  const forms: Record<string, FormDefinition> = {};
  for (const name of names) {
    if (!FORM_NAME.test(name))
      throw new RecordError(
        `forms.${name}`,
        "name must be lower-case letters, digits, -",
      );
    forms[name] = parseForm(`forms.${name}`, r.forms[name]);
  }
  const lists = parseLists(r.lists);
  const limits: Partial<ClientLimits> = {};
  for (const k of Object.keys(DEFAULT_LIMITS) as (keyof ClientLimits)[])
    if (r.limits?.[k] !== undefined)
      limits[k] = positiveInt(`limits.${k}`, r.limits[k]);
  return {
    v: MAIL_WIRE_VERSION,
    clientId: r.clientId,
    displayName: r.displayName.trim(),
    tokenSha256: [...r.tokenSha256],
    origins,
    thanksUrl: httpsUrl("thanksUrl", r.thanksUrl),
    privacyUrl: httpsUrl("privacyUrl", r.privacyUrl),
    notify,
    recipients: r.recipients,
    confirmations: r.confirmations === true,
    ...(r.inboundAlias ? { inboundAlias: r.inboundAlias } : {}),
    ...(r.webhook
      ? { webhook: { url: httpsUrl("webhook.url", r.webhook.url) } }
      : {}),
    forms,
    ...(Object.keys(lists).length ? { lists } : {}),
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(r.captchaSiteKey ? { captchaSiteKey: String(r.captchaSiteKey) } : {}),
    ...(r.sealed?.captchaSecret
      ? { sealed: { captchaSecret: String(r.sealed.captchaSecret) } }
      : {}),
  };
}

/** A client's limits, clamped to the service's maxima: a client can lower, never raise past them. */
export function effectiveLimits(
  record: Pick<ClientRecord, "limits">,
  maxima: ClientLimits,
): ClientLimits {
  const out = { ...DEFAULT_LIMITS };
  for (const k of Object.keys(out) as (keyof ClientLimits)[])
    out[k] = Math.min(record.limits?.[k] ?? DEFAULT_LIMITS[k], maxima[k]);
  return out;
}

/** The registry keys. One namespace holds every client of one service stage. */
export const registryKey = (clientId: string) => `client:${clientId}`;
export const aliasKey = (alias: string) => `alias:${alias}`;

/** The default receiving alias: the app's name on the shared stages, `{app}-{stage}` on any other. */
export function defaultAlias(app: string, stage: string): string {
  return stage === "production" || stage === "staging"
    ? app
    : `${app}-${stage}`;
}

/** Free-mail domains a `workEmail` form refuses. Short on purpose: the obvious ones. */
const FREE_MAIL_DOMAINS: readonly string[] = [
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "aol.com",
  "icloud.com",
  "me.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "gmx.de",
  "mail.com",
  "yandex.com",
  "zoho.com",
];

export type SubmissionResult =
  | { ok: true; fields: Record<string, string>; email?: string }
  | { ok: false; field: string; reason: string };

/** Validate one submission against its form. Unknown fields are dropped, never echoed. */
export function validateSubmission(
  form: FormDefinition,
  input: Record<string, unknown>,
): SubmissionResult {
  const fields: Record<string, string> = {};
  let firstEmail: string | undefined;
  for (const f of form.fields) {
    const raw = input[f.name];
    const value =
      typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim() : "";
    if (!value) {
      if (f.required) return { ok: false, field: f.name, reason: "required" };
      continue;
    }
    const max = f.max ?? (f.type === "textarea" ? 4000 : 200);
    if (value.length > max)
      return { ok: false, field: f.name, reason: "too_long" };
    if (f.type !== "textarea" && /\n/.test(value))
      return { ok: false, field: f.name, reason: "invalid" };
    if (f.type === "email") {
      if (!EMAIL.test(value) || value.length > 320)
        return { ok: false, field: f.name, reason: "invalid" };
      const domain = value.split("@")[1]!.toLowerCase();
      if (form.workEmail && FREE_MAIL_DOMAINS.includes(domain))
        return { ok: false, field: f.name, reason: "work_email" };
      firstEmail ??= value.toLowerCase();
      fields[f.name] = value.toLowerCase();
      continue;
    }
    if (f.type === "select" && !f.options!.includes(value))
      return { ok: false, field: f.name, reason: "invalid" };
    fields[f.name] = value;
  }
  return { ok: true, fields, ...(firstEmail ? { email: firstEmail } : {}) };
}

/** What the service POSTs to a client's webhook. */
export interface WebhookPayload {
  v: typeof MAIL_WIRE_VERSION;
  deliveryId: string;
  clientId: string;
  kind: "submission" | "inbound";
  /** The form's name (`submission`). */
  form?: string;
  /** The validated fields (`submission`). */
  fields?: Record<string, string>;
  /** The sender, subject and plain text (`inbound`). */
  from?: string;
  subject?: string;
  text?: string;
  receivedAt: string;
}

/** The string the service signs and a receiver verifies (Ed25519). */
export function webhookCanonical(
  timestamp: string,
  deliveryId: string,
  bodySha256Hex: string,
): string {
  return `v1.${timestamp}.${deliveryId}.${bodySha256Hex}`;
}

/** What a backend sends to `POST /v1/send/{clientId}`. */
export interface SendRequest {
  to: string[];
  subject: string;
  text: string;
  replyTo?: string;
}

export function parseSendRequest(raw: unknown): SendRequest {
  const r = raw as SendRequest;
  if (!r || typeof r !== "object")
    throw new RecordError("body", "not an object");
  if (!Array.isArray(r.to) || r.to.length === 0 || r.to.length > 10)
    throw new RecordError("to", "must hold 1 to 10 addresses");
  const to = r.to.map((a, i) => email(`to[${i}]`, a));
  if (
    typeof r.subject !== "string" ||
    !r.subject.trim() ||
    r.subject.length > 200 ||
    /[\r\n]/.test(r.subject)
  )
    throw new RecordError(
      "subject",
      "must be one line of up to 200 characters",
    );
  if (typeof r.text !== "string" || !r.text.trim() || r.text.length > 20_000)
    throw new RecordError("text", "must be 1 to 20000 characters");
  return {
    to,
    subject: r.subject.trim(),
    text: r.text,
    ...(r.replyTo ? { replyTo: email("replyTo", r.replyTo) } : {}),
  };
}

/** What `/v1/send` answers: per recipient, delivered, queued for retry, or skipped with the reason. */
export interface SendResult {
  messageId: string;
  results: {
    to: string;
    status: "delivered" | "queued" | "skipped";
    code?: MailErrorCode;
  }[];
}

/** The address a list stores: lower-case, one plain mailbox that a message header can carry. */
const LIST_ADDRESS =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export type ListAddressResult =
  | { ok: true; address: string }
  | { ok: false; reason: "required" | "too_long" | "invalid" };

/** Validate and normalise a subscriber's address. Never echoes it. */
export function normalizeListAddress(raw: unknown): ListAddressResult {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!v) return { ok: false, reason: "required" };
  if (v.length > 254) return { ok: false, reason: "too_long" };
  return LIST_ADDRESS.test(v)
    ? { ok: true, address: v }
    : { ok: false, reason: "invalid" };
}

/** What a backend sends to `POST /v1/lists/{clientId}/{list}/send`. */
export interface ListSendRequest {
  subject: string;
  text: string;
  html?: string;
  /** One value per message (a post's id): a retry with it sends nothing twice. */
  idempotencyKey: string;
}

const LIST_TEXT_MAX = 100_000;
const LIST_HTML_MAX = 200_000;
const LIST_IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;

export function parseListSendRequest(raw: unknown): ListSendRequest {
  const r = raw as ListSendRequest;
  if (!r || typeof r !== "object")
    throw new RecordError("body", "not an object");
  if (
    typeof r.subject !== "string" ||
    !r.subject.trim() ||
    r.subject.length > 200 ||
    /[\r\n]/.test(r.subject)
  )
    throw new RecordError(
      "subject",
      "must be one line of up to 200 characters",
    );
  if (
    typeof r.text !== "string" ||
    !r.text.trim() ||
    r.text.length > LIST_TEXT_MAX
  )
    throw new RecordError("text", `must be 1 to ${LIST_TEXT_MAX} characters`);
  if (
    r.html !== undefined &&
    (typeof r.html !== "string" ||
      !r.html.trim() ||
      r.html.length > LIST_HTML_MAX)
  )
    throw new RecordError("html", `must be 1 to ${LIST_HTML_MAX} characters`);
  if (
    typeof r.idempotencyKey !== "string" ||
    !LIST_IDEMPOTENCY_KEY.test(r.idempotencyKey)
  )
    throw new RecordError(
      "idempotencyKey",
      "must be 1 to 200 visible characters",
    );
  return {
    subject: r.subject.trim(),
    text: r.text,
    ...(r.html !== undefined ? { html: r.html } : {}),
    idempotencyKey: r.idempotencyKey,
  };
}

/** What `GET /v1/lists/{clientId}/{list}` answers: counts only, never an address. */
export interface ListInfo {
  v: typeof MAIL_WIRE_VERSION;
  list: string;
  /** Whether the client's record has opened the list. */
  enabled: boolean;
  active: number;
  /** Whether the service's provider can mail subscribers at all (docs/mail.md "Lists"). */
  mailable: boolean;
}

/** What `POST /v1/lists/{clientId}/{list}/send` answers: counts only. */
export interface ListSendResult {
  v: typeof MAIL_WIRE_VERSION;
  list: string;
  /** Addresses on the list now. */
  active: number;
  /** Messages accepted for delivery by this call. */
  accepted: number;
  /** Addresses an earlier call with the same key already took. */
  alreadySent: number;
  /** Addresses left for a retry because the client's daily cap ran out. */
  deferred: number;
}

/** The token separator: a client id holds `.` and `-`, a list `-`, never `~`. */
export const LIST_TOKEN_SEPARATOR = "~";
