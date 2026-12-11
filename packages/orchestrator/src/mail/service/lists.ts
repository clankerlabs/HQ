/**
 * `/v1/lists/...`: a client's mailing lists (docs/mail.md "Lists").
 *
 *   GET|OPTIONS|POST /v1/lists/{clientId}/{list}/subscribe   a browser: the sign-up form
 *   GET              /v1/lists/confirm?t=                     the link in the confirmation mail
 *   GET|POST         /v1/lists/unsubscribe?t=                 the link in every message (RFC 8058 one-click)
 *   GET              /v1/lists/{clientId}/{list}              the client's backend: the active count
 *   POST             /v1/lists/{clientId}/{list}/send         the client's backend: one message to every address
 *
 * The record decides which lists exist; the client's own Durable Object keeps
 * the addresses (list-store.ts). An address never appears in a log line, a
 * webhook, an error or an answer.
 */
import {
  CAPTCHA_FIELD,
  HONEYPOT_FIELD,
  MAIL_WIRE_VERSION,
  RecordError,
  effectiveLimits,
  normalizeListAddress,
  parseListSendRequest,
  type ClientRecord,
  type ListDefinition,
  type ListInfo,
  type ListSendResult,
  type MailErrorCode,
} from "../contract.js";
import { sha256Hex } from "../crypto.js";
import { callList, corsFor, type HandlerContext } from "./context.js";
import {
  captchaPasses,
  errorLocation,
  parseInput,
  wantsJson,
} from "./forms.js";
import { hashIp } from "./keys.js";
import {
  badLinkPage,
  confirmedPage,
  notEnabledPage,
  unsubscribedPage,
} from "./list-pages.js";
import {
  PENDING_TTL_MS,
  confirmToken,
  parseConfirmToken,
  parseUnsubscribeToken,
  randomSecret,
  subscriberId,
  type ConfirmCommand,
  type ListAnswer,
  type ListSendCommand,
  type SubscribeCommand,
  type UnsubscribeCommand,
} from "./list-store.js";
import type { Delivery } from "./object.js";
import { tokenMatches } from "./send.js";
import type { ServiceConfig } from "./util.js";
import {
  errorResponse,
  idOf,
  json,
  logEvent,
  readBody,
  redirect,
} from "./util.js";

const SUBSCRIBE_PATH = /^\/v1\/lists\/([^/]{1,130})\/([^/]{1,40})\/subscribe$/;
const SEND_PATH = /^\/v1\/lists\/([^/]{1,130})\/([^/]{1,40})\/send$/;
const INFO_PATH = /^\/v1\/lists\/([^/]{1,130})\/([^/]{1,40})$/;
const MAX_FORM_BODY = 16 * 1024;
const MAX_LIST_SEND_BODY = 1024 * 1024;

/** Why this service cannot mail subscribers, or `null` when it can. */
function listsRefusal(cfg: ServiceConfig): string | null {
  if (cfg.recipients !== "any") return "provider_reaches_verified_only";
  if (!cfg.allowOpenRecipients) return "open_recipients_not_allowed";
  return null;
}

/** A list is open only when its record says `enabled: true` (and names its sender). */
const isEnabled = (
  list: ListDefinition | undefined,
): list is ListDefinition & { enabled: true; from: string } =>
  list?.enabled === true && typeof list.from === "string";

const NOT_ENABLED_MESSAGE =
  "This list is not enabled: its client has not opened it yet";

const UNAVAILABLE_MESSAGE =
  "This service cannot mail subscribers: its mail provider must reach any address (recipients any, aws-ses or http) and the service must allow open recipients";

async function loadList(
  ctx: HandlerContext,
  clientId: string,
  name: string,
): Promise<{ record: ClientRecord | null; list: ListDefinition | undefined }> {
  const record = await ctx.registry.record(ctx.env.REGISTRY, clientId);
  const lists = record?.lists;
  const list =
    lists && Object.prototype.hasOwnProperty.call(lists, name)
      ? lists[name]
      : undefined;
  return { record, list };
}

/** Route a `/v1/lists/` request, or `null` when the path is not one of the lists'. */
export async function routeLists(
  ctx: HandlerContext,
  request: Request,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (!path.startsWith("/v1/lists/")) return null;
  if (path === "/v1/lists/confirm" && method === "GET")
    return confirm(ctx, url);
  if (
    path === "/v1/lists/unsubscribe" &&
    (method === "GET" || method === "POST")
  )
    return unsubscribe(ctx, url);
  const sub = SUBSCRIBE_PATH.exec(path);
  if (sub) {
    const [, clientId, name] = sub as unknown as [string, string, string];
    if (method === "POST") return subscribe(ctx, request, clientId, name);
    if (method === "GET") return description(ctx, request, clientId, name);
    if (method === "OPTIONS") return preflight(ctx, request, clientId, name);
    return null;
  }
  const send = SEND_PATH.exec(path);
  if (send && method === "POST")
    return sendList(ctx, request, send[1]!, send[2]!);
  const info = INFO_PATH.exec(path);
  if (info && method === "GET") return count(ctx, request, info[1]!, info[2]!);
  return null;
}

/** `GET`: the sign-up form's public description, in the shape the form kit reads. */
async function description(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  name: string,
): Promise<Response> {
  const { record, list } = await loadList(ctx, clientId, name);
  if (!record) return errorResponse("UNKNOWN_CLIENT", "No such client");
  const cors = corsFor(
    record,
    request.headers.get("origin"),
    "GET, POST, OPTIONS",
  );
  if (!list)
    return errorResponse("UNKNOWN_LIST", "No such list", undefined, cors);
  if (!isEnabled(list))
    return errorResponse(
      "LIST_NOT_ENABLED",
      NOT_ENABLED_MESSAGE,
      undefined,
      cors,
    );
  return json(
    200,
    {
      v: MAIL_WIRE_VERSION,
      clientId: record.clientId,
      list: name,
      fields: [{ name: "email", type: "email", required: true }],
      ...(record.captchaSiteKey
        ? { captchaSiteKey: record.captchaSiteKey }
        : {}),
      privacyUrl: record.privacyUrl,
    },
    { ...cors, "cache-control": "public, max-age=60" },
  );
}

async function preflight(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  name: string,
): Promise<Response> {
  const { record } = await loadList(ctx, clientId, name);
  if (!record) return errorResponse("UNKNOWN_CLIENT", "No such client");
  const origin = request.headers.get("origin");
  if (!origin || !record.origins.includes(origin))
    return errorResponse("ORIGIN_NOT_ALLOWED", "This origin may not post here");
  return new Response(null, {
    status: 204,
    headers: corsFor(record, origin, "GET, POST, OPTIONS"),
  });
}

/** The confirmation mail: fixed text that echoes nothing the visitor typed. */
function confirmationText(
  record: ClientRecord,
  name: string,
  url: string,
): string {
  const days = PENDING_TTL_MS / 86_400_000;
  return [
    "Hello,",
    "",
    `Someone asked to get the ${name} list of ${record.displayName} by email at this address. To confirm, open this link:`,
    "",
    url,
    "",
    `The link works for ${days} days. If you did not ask for this, ignore this mail and nothing more is sent.`,
    "",
    `How your address is handled: ${record.privacyUrl}`,
    "",
  ].join("\n");
}

async function subscribe(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  name: string,
): Promise<Response> {
  const { record, list } = await loadList(ctx, clientId, name);
  if (!record) {
    logEvent(ctx.deps, "mail.refused", "-", "unknown_client");
    return errorResponse("UNKNOWN_CLIENT", "No such client");
  }
  const origin = request.headers.get("origin");
  const cors = corsFor(record, origin);
  const asJson = wantsJson(request);
  const base: ClientRecord = {
    ...record,
    thanksUrl: list?.thanksUrl ?? record.thanksUrl,
  };
  const fail = (
    code: MailErrorCode,
    message: string,
    details?: { field?: string; reason?: string },
    extra: Record<string, string> = {},
  ): Response => {
    logEvent(
      ctx.deps,
      "mail.refused",
      record.clientId,
      details?.reason ? `${code}:${details.reason}` : code,
    );
    return asJson
      ? errorResponse(code, message, details, { ...cors, ...extra })
      : redirect(
          errorLocation(base, request.headers.get("referer"), code, details),
          { ...cors, ...extra },
        );
  };

  if (!origin || !record.origins.includes(origin))
    return fail("ORIGIN_NOT_ALLOWED", "This origin may not post here");
  if (!list) return fail("UNKNOWN_LIST", "No such list");
  // Before the body is read: a list that is not enabled stores nothing and mails nothing.
  if (!isEnabled(list)) return fail("LIST_NOT_ENABLED", NOT_ENABLED_MESSAGE);
  const unavailable = listsRefusal(ctx.cfg);
  if (unavailable)
    return fail("LISTS_UNAVAILABLE", UNAVAILABLE_MESSAGE, {
      reason: unavailable,
    });

  const text = await readBody(request, MAX_FORM_BODY);
  const input = text === null ? null : await parseInput(request, text);
  if (!input)
    return fail(
      "INVALID_INPUT",
      "Send the form as form fields or a JSON object",
    );

  // The one answer a sign-up gets, whatever the address was: accepted.
  const accepted = () =>
    asJson
      ? json(202, { accepted: true }, cors)
      : redirect(base.thanksUrl, cors);

  if (
    typeof input[HONEYPOT_FIELD] === "string" &&
    input[HONEYPOT_FIELD] !== ""
  ) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "honeypot");
    return accepted();
  }
  if (record.sealed?.captchaSecret) {
    const ip = request.headers.get("cf-connecting-ip");
    if (!(await captchaPasses(ctx, record, input[CAPTCHA_FIELD], ip)))
      return fail("CAPTCHA_FAILED", "The anti-abuse check did not pass");
  }
  const checked = normalizeListAddress(input.email);
  if (!checked.ok)
    return fail("INVALID_FIELD", `The field email is ${checked.reason}`, {
      field: "email",
      reason: checked.reason,
    });

  const keys = await ctx.keys.of(ctx.env);
  const secret = randomSecret();
  const url = `${new URL(request.url).origin}/v1/lists/confirm?t=${confirmToken(record.clientId, secret)}`;
  const confirm: Extract<Delivery, { kind: "mail" }> = {
    kind: "mail",
    to: checked.address,
    displayName: list.from,
    ...(list.replyTo ? { replyTo: list.replyTo } : {}),
    subject: `${record.displayName}: please confirm your subscription`,
    text: confirmationText(record, name, url),
  };
  const command: SubscribeCommand = {
    clientId: record.clientId,
    list: name,
    limits: effectiveLimits(record, ctx.cfg.maxima),
    ipHash: await hashIp(
      keys,
      record.clientId,
      request.headers.get("cf-connecting-ip") ?? "unknown",
    ),
    subId: await subscriberId(name, checked.address),
    email: checked.address,
    tokenHash: await sha256Hex(secret),
    confirm,
  };
  let answer: ListAnswer;
  try {
    answer = await callList<ListAnswer>(
      ctx.env,
      record.clientId,
      "subscribe",
      command,
    );
  } catch {
    return fail("PROVIDER_FAILED", "The sign-up could not be saved; try again");
  }
  if (!answer.ok)
    return fail(
      answer.code,
      answer.code === "RATE_LIMITED"
        ? "Too many requests from this address; try again later"
        : "This form takes no more requests today",
      undefined,
      { "retry-after": String(answer.retryAfter) },
    );
  return accepted();
}

async function confirm(ctx: HandlerContext, url: URL): Promise<Response> {
  const token = parseConfirmToken(url.searchParams.get("t"));
  if (!token) return badLinkPage();
  const record = await ctx.registry.record(ctx.env.REGISTRY, token.clientId);
  if (!record) return badLinkPage();
  // Only an enabled list can gain a subscriber: the object checks the pending row's list against these.
  const cmd: ConfirmCommand = {
    tokenHash: await sha256Hex(token.secret),
    enabled: Object.entries(record.lists ?? {})
      .filter(([, l]) => isEnabled(l))
      .map(([n]) => n),
  };
  let answer: {
    ok: true;
    confirmed: { list: string } | "not_enabled" | null;
  };
  try {
    answer = await callList(ctx.env, record.clientId, "confirm", cmd);
  } catch {
    return badLinkPage();
  }
  if (answer.confirmed === "not_enabled") {
    logEvent(ctx.deps, "mail.refused", record.clientId, "list_not_enabled");
    return notEnabledPage();
  }
  if (!answer.confirmed) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "confirm_refused");
    return badLinkPage();
  }
  return confirmedPage(
    record.displayName,
    answer.confirmed.list,
    record.privacyUrl,
  );
}

async function unsubscribe(ctx: HandlerContext, url: URL): Promise<Response> {
  const keys = await ctx.keys.of(ctx.env);
  const token = await parseUnsubscribeToken(keys, url.searchParams.get("t"));
  if (!token) {
    logEvent(ctx.deps, "mail.refused", "-", "unsubscribe_refused");
    return badLinkPage();
  }
  const cmd: UnsubscribeCommand = { list: token.list, subId: token.subId };
  try {
    await callList(ctx.env, token.clientId, "unsubscribe", cmd);
  } catch {
    return errorResponse("PROVIDER_FAILED", "Please try the link again");
  }
  // The registry may have dropped the client or the list: leaving always works.
  const record = await ctx.registry.record(ctx.env.REGISTRY, token.clientId);
  return unsubscribedPage(record?.displayName ?? null, token.list);
}

/** The client's backend: its bearer token and a list its record declares. */
async function authorised(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  name: string,
): Promise<
  { record: ClientRecord; list: ListDefinition } | { response: Response }
> {
  const { record, list } = await loadList(ctx, clientId, name);
  if (!record)
    return { response: errorResponse("UNKNOWN_CLIENT", "No such client") };
  if (!(await tokenMatches(record, request.headers.get("authorization")))) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "unauthorized");
    return {
      response: errorResponse(
        "UNAUTHORIZED",
        "A valid bearer token is required",
      ),
    };
  }
  if (!list) return { response: errorResponse("UNKNOWN_LIST", "No such list") };
  return { record, list };
}

async function count(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  name: string,
): Promise<Response> {
  const auth = await authorised(ctx, request, clientId, name);
  if ("response" in auth) return auth.response;
  let answer: { ok: true; active: number };
  try {
    answer = await callList(ctx.env, auth.record.clientId, "count", {
      list: name,
    });
  } catch {
    return errorResponse("PROVIDER_FAILED", "The count could not be read");
  }
  const info: ListInfo = {
    v: MAIL_WIRE_VERSION,
    list: name,
    enabled: isEnabled(auth.list),
    active: answer.active,
    mailable: listsRefusal(ctx.cfg) === null,
  };
  return json(200, info);
}

async function sendList(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  name: string,
): Promise<Response> {
  const auth = await authorised(ctx, request, clientId, name);
  if ("response" in auth) return auth.response;
  const { record, list } = auth;
  if (!isEnabled(list)) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "list_not_enabled");
    return errorResponse("LIST_NOT_ENABLED", NOT_ENABLED_MESSAGE);
  }
  // Loud, never a silent skip: with a provider that cannot reach subscribers nothing is queued.
  const unavailable = listsRefusal(ctx.cfg);
  if (unavailable) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "lists_unavailable");
    return errorResponse("LISTS_UNAVAILABLE", UNAVAILABLE_MESSAGE, {
      reason: unavailable,
    });
  }
  const text = await readBody(request, MAX_LIST_SEND_BODY);
  let req;
  try {
    if (text === null) throw new RecordError("body", "is too large");
    req = parseListSendRequest(JSON.parse(text));
  } catch (e) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "invalid_input");
    return errorResponse(
      "INVALID_INPUT",
      e instanceof RecordError ? e.message : "The body must be JSON",
      { field: e instanceof RecordError ? e.path : "body" },
    );
  }
  const command: ListSendCommand = {
    clientId: record.clientId,
    list: name,
    limits: effectiveLimits(record, ctx.cfg.maxima),
    idempotencyKey: req.idempotencyKey,
    messageId: idOf(ctx.deps),
    displayName: list.from,
    ...(list.replyTo ? { replyTo: list.replyTo } : {}),
    subject: list.subjectPrefix
      ? `${list.subjectPrefix} ${req.subject}`
      : req.subject,
    text: req.text,
    ...(req.html !== undefined ? { html: req.html } : {}),
    origin: new URL(request.url).origin,
    privacyUrl: record.privacyUrl,
  };
  let answer: ListAnswer<{
    active: number;
    accepted: number;
    alreadySent: number;
    deferred: number;
    retryAfter: number;
  }>;
  try {
    answer = await callList(ctx.env, record.clientId, "send", command);
  } catch {
    return errorResponse(
      "PROVIDER_FAILED",
      "The messages could not be queued; try again",
    );
  }
  if (!answer.ok)
    return errorResponse(answer.code, "This client sends no more today");
  const counts: ListSendResult = {
    v: MAIL_WIRE_VERSION,
    list: name,
    active: answer.active,
    accepted: answer.accepted,
    alreadySent: answer.alreadySent,
    deferred: answer.deferred,
  };
  // Part of the list is left for a retry: say so loudly, with counts only.
  if (answer.deferred > 0)
    return errorResponse(
      "QUOTA_EXCEEDED",
      "This client's daily sends ran out; retry with the same idempotencyKey to finish",
      {
        accepted: counts.accepted,
        alreadySent: counts.alreadySent,
        deferred: counts.deferred,
      },
      { "retry-after": String(answer.retryAfter) },
    );
  return json(200, counts);
}
