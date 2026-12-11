/**
 * `/v1/forms/{clientId}/{form}`: the one way every form on every site posts.
 * The record decides everything: which origins may post, which fields exist,
 * whether a widget check applies, who is mailed and where the webhook goes.
 */
import {
  CAPTCHA_FIELD,
  CLIENT_ID,
  HONEYPOT_FIELD,
  MAIL_WIRE_VERSION,
  effectiveLimits,
  validateSubmission,
  type ClientRecord,
  type FormDefinition,
  type MailErrorCode,
  type WebhookPayload,
} from "../contract.js";
import { open, sha256Hex } from "../crypto.js";
import { callObject, corsFor, type HandlerContext } from "./context.js";
import { hashIp } from "./keys.js";
import type { Delivery, SubmitCommand } from "./object.js";
import {
  errorResponse,
  fetchOf,
  idOf,
  json,
  logEvent,
  nowOf,
  readBody,
  redirect,
} from "./util.js";

/** The largest form body the service reads. */
const MAX_FORM_BODY = 256 * 1024;
const TURNSTILE_VERIFY =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const wantsJson = (request: Request) =>
  /application\/json/i.test(request.headers.get("content-type") ?? "") ||
  /application\/json/i.test(request.headers.get("accept") ?? "");

async function load(ctx: HandlerContext, clientId: string, formName: string) {
  const record = await ctx.registry.record(ctx.env.REGISTRY, clientId);
  const form = record ? record.forms[formName] : undefined;
  return { record, form };
}

/** `GET`: the form's public description, for the kit (fields, the widget's site key, the privacy link). */
export async function formDescription(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  formName: string,
): Promise<Response> {
  const { record, form } = await load(ctx, clientId, formName);
  if (!record) return errorResponse("UNKNOWN_CLIENT", "No such client");
  const cors = corsFor(
    record,
    request.headers.get("origin"),
    "GET, POST, OPTIONS",
  );
  if (!form)
    return errorResponse("UNKNOWN_FORM", "No such form", undefined, cors);
  return json(
    200,
    {
      v: MAIL_WIRE_VERSION,
      clientId: record.clientId,
      form: formName,
      fields: form.fields.map((f) => ({
        name: f.name,
        type: f.type,
        ...(f.label !== undefined ? { label: f.label } : {}),
        ...(f.required ? { required: true } : {}),
        ...(f.max !== undefined ? { max: f.max } : {}),
        ...(f.options ? { options: [...f.options] } : {}),
      })),
      ...(record.captchaSiteKey
        ? { captchaSiteKey: record.captchaSiteKey }
        : {}),
      privacyUrl: record.privacyUrl,
    },
    { ...cors, "cache-control": "public, max-age=60" },
  );
}

export async function formPreflight(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  formName: string,
): Promise<Response> {
  const { record } = await load(ctx, clientId, formName);
  if (!record) return errorResponse("UNKNOWN_CLIENT", "No such client");
  const origin = request.headers.get("origin");
  if (!origin || !record.origins.includes(origin))
    return errorResponse("ORIGIN_NOT_ALLOWED", "This origin may not post here");
  return new Response(null, {
    status: 204,
    headers: corsFor(record, origin, "GET, POST, OPTIONS"),
  });
}

/** Where a form posted without JavaScript goes back to with an error: the page it came from when that page is the client's, else the thanks page. */
export function errorLocation(
  record: ClientRecord,
  referer: string | null,
  code: MailErrorCode,
  details?: { field?: string; reason?: string },
): string {
  let base = new URL(record.thanksUrl);
  if (referer) {
    try {
      const r = new URL(referer);
      if (record.origins.includes(r.origin)) base = r;
    } catch {
      // Not a URL: the thanks page.
    }
  }
  for (const k of ["mail_error", "field", "reason"])
    base.searchParams.delete(k);
  base.searchParams.set("mail_error", code);
  if (details?.field) base.searchParams.set("field", details.field);
  if (details?.reason) base.searchParams.set("reason", details.reason);
  base.hash = "";
  return base.toString();
}

/** The body as flat string fields; `null` when it is neither a form nor a JSON object. */
export async function parseInput(
  request: Request,
  text: string,
): Promise<Record<string, unknown> | null> {
  const type = (request.headers.get("content-type") ?? "").toLowerCase();
  const out: Record<string, unknown> = {};
  if (type.startsWith("application/json")) {
    try {
      const v = JSON.parse(text) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) return null;
      for (const [k, x] of Object.entries(v))
        if (typeof x === "string") out[k] = x;
      return out;
    } catch {
      return null;
    }
  }
  if (type.startsWith("application/x-www-form-urlencoded")) {
    new URLSearchParams(text).forEach((v, k) => {
      if (!(k in out)) out[k] = v;
    });
    return out;
  }
  if (type.startsWith("multipart/form-data")) {
    try {
      const fd = await new Response(text, {
        headers: { "content-type": type },
      }).formData();
      fd.forEach((v, k) => {
        if (typeof v === "string" && !(k in out)) out[k] = v;
      });
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

export async function captchaPasses(
  ctx: HandlerContext,
  record: ClientRecord,
  token: unknown,
  ip: string | null,
): Promise<boolean> {
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  let secret: string;
  try {
    const keys = await ctx.keys.of(ctx.env);
    secret = await ctx.registry.derive(record, "captchaSecret", () =>
      open(
        keys.sealing.privateKey,
        keys.sealing.publicKey,
        record.sealed!.captchaSecret!,
      ),
    );
  } catch {
    logEvent(ctx.deps, "mail.refused", record.clientId, "captcha_unsealable");
    return false;
  }
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set("remoteip", ip);
  try {
    const res = await fetchOf(ctx.deps)(TURNSTILE_VERIFY, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) return false;
    const v = (await res.json()) as { success?: unknown };
    return v.success === true;
  } catch {
    return false;
  }
}

function operatorText(
  record: ClientRecord,
  formName: string,
  form: FormDefinition,
  fields: Record<string, string>,
  id: string,
): string {
  const lines = [`${record.displayName}: a new "${formName}" request.`, ""];
  for (const f of form.fields) {
    const v = fields[f.name];
    if (v === undefined) continue;
    const label = f.label ?? f.name;
    if (v.includes("\n")) {
      lines.push(`${label}:`, ...v.split("\n").map((l) => `  ${l}`));
    } else lines.push(`${label}: ${v}`);
  }
  lines.push("", `Reference: ${id}`);
  return lines.join("\n");
}

/** The requester's confirmation: a fixed text that echoes nothing they typed. */
function confirmationText(record: ClientRecord): string {
  return [
    "Hello,",
    "",
    `Thank you for your request to ${record.displayName}. It has reached the team. Any reply will come to this address.`,
    "",
    "You do not need to do anything else. If you did not send this request, you can ignore this mail.",
    "",
    `How your details are handled: ${record.privacyUrl}`,
    "",
  ].join("\n");
}

export async function formSubmit(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
  formName: string,
): Promise<Response> {
  const { record, form } = await load(ctx, clientId, formName);
  if (!record) {
    logEvent(
      ctx.deps,
      "mail.refused",
      CLIENT_ID.test(clientId) ? clientId : "-",
      "unknown_client",
    );
    return errorResponse("UNKNOWN_CLIENT", "No such client");
  }
  const origin = request.headers.get("origin");
  const cors = corsFor(record, origin);
  const asJson = wantsJson(request);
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
          errorLocation(record, request.headers.get("referer"), code, details),
          {
            ...cors,
            ...extra,
          },
        );
  };

  if (!origin || !record.origins.includes(origin))
    return fail("ORIGIN_NOT_ALLOWED", "This origin may not post here");
  if (!form) return fail("UNKNOWN_FORM", "No such form");

  const text = await readBody(request, MAX_FORM_BODY);
  const input = text === null ? null : await parseInput(request, text);
  if (!input)
    return fail(
      "INVALID_INPUT",
      "Send the form as form fields or a JSON object",
    );

  const accepted = (id: string) =>
    asJson
      ? json(202, { accepted: true, id }, cors)
      : redirect(record.thanksUrl, cors);

  if (
    typeof input[HONEYPOT_FIELD] === "string" &&
    input[HONEYPOT_FIELD] !== ""
  ) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "honeypot");
    return accepted(idOf(ctx.deps));
  }

  const ip = request.headers.get("cf-connecting-ip");
  if (record.sealed?.captchaSecret) {
    if (!(await captchaPasses(ctx, record, input[CAPTCHA_FIELD], ip)))
      return fail("CAPTCHA_FAILED", "The anti-abuse check did not pass");
  }

  const checked = validateSubmission(form, input);
  if (!checked.ok)
    return fail(
      "INVALID_FIELD",
      `The field ${checked.field} is ${checked.reason}`,
      {
        field: checked.field,
        reason: checked.reason,
      },
    );

  const keys = await ctx.keys.of(ctx.env);
  const id = idOf(ctx.deps);
  const subject = form.subject ?? `New ${formName} request`;
  const deliveries: Delivery[] = record.notify.map((to) => ({
    kind: "mail",
    to,
    displayName: record.displayName,
    ...(checked.email ? { replyTo: checked.email } : {}),
    subject,
    text: operatorText(record, formName, form, checked.fields, id),
  }));
  if (record.confirmations && ctx.cfg.recipients === "any" && checked.email)
    deliveries.push({
      kind: "mail",
      to: checked.email,
      displayName: record.displayName,
      replyTo: record.notify[0]!,
      subject: `${record.displayName}: we received your request`,
      text: confirmationText(record),
    });
  if (record.webhook) {
    const payload: WebhookPayload = {
      v: MAIL_WIRE_VERSION,
      deliveryId: id,
      clientId: record.clientId,
      kind: "submission",
      form: formName,
      fields: checked.fields,
      receivedAt: new Date(nowOf(ctx.deps)).toISOString(),
    };
    deliveries.push({
      kind: "webhook",
      url: record.webhook.url,
      deliveryId: id,
      body: JSON.stringify(payload),
    });
  }

  const command: SubmitCommand = {
    clientId: record.clientId,
    id,
    limits: effectiveLimits(record, ctx.cfg.maxima),
    ipHash: await hashIp(keys, record.clientId, ip ?? "unknown"),
    ...(checked.email
      ? { dedupeKey: await sha256Hex(`${formName}\u0000${checked.email}`) }
      : {}),
    deliveries,
  };
  let answer;
  try {
    answer = await callObject(ctx.env, record.clientId, "submit", command);
  } catch {
    return fail(
      "PROVIDER_FAILED",
      "The request could not be queued; try again",
    );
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
  return accepted("id" in answer ? answer.id : id);
}
