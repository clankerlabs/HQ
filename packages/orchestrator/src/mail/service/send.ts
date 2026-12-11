/**
 * `/v1/send/{clientId}`: the one way a client's backend mails. Its bearer token
 * is checked against the sha256 values its own stage registered; who it may
 * mail is the record's rule bounded by what the service consents to and what
 * its provider can reach. A recipient outside that is SKIPPED, not a failure.
 */
import {
  RecordError,
  TOKEN_PREFIX,
  effectiveLimits,
  parseSendRequest,
  type ClientRecord,
  type MailErrorCode,
  type SendRequest,
} from "../contract.js";
import { constantTimeEqual, sha256Hex } from "../crypto.js";
import { callObject, type HandlerContext } from "./context.js";
import type { Delivery, SendCommand } from "./object.js";
import type { ServiceConfig } from "./util.js";
import { errorResponse, idOf, json, logEvent, readBody } from "./util.js";

const MAX_SEND_BODY = 64 * 1024;
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;

/** Does the token match one the client registered? Every entry is compared, so timing says nothing. */
export async function tokenMatches(
  record: ClientRecord,
  header: string | null,
): Promise<boolean> {
  const m = /^Bearer\s+(\S+)$/.exec(header ?? "");
  if (!m || !m[1]!.startsWith(TOKEN_PREFIX) || m[1]!.length > 512) return false;
  const hash = await sha256Hex(m[1]!);
  let ok = false;
  for (const h of record.tokenSha256) ok = constantTimeEqual(hash, h) || ok;
  return ok;
}

/** Why a recipient may not be mailed, or `undefined` when it may. */
function recipientRefusal(
  record: ClientRecord,
  cfg: ServiceConfig,
  to: string,
): MailErrorCode | undefined {
  const inNotify = record.notify.includes(to);
  const allowed =
    inNotify || (record.recipients === "any" && cfg.allowOpenRecipients);
  const deliverable = cfg.recipients === "any" || inNotify;
  return allowed && deliverable ? undefined : "RECIPIENT_NOT_ALLOWED";
}

export async function sendMail(
  ctx: HandlerContext,
  request: Request,
  clientId: string,
): Promise<Response> {
  const record = await ctx.registry.record(ctx.env.REGISTRY, clientId);
  if (!record) return errorResponse("UNKNOWN_CLIENT", "No such client");
  if (!(await tokenMatches(record, request.headers.get("authorization")))) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "unauthorized");
    return errorResponse("UNAUTHORIZED", "A valid bearer token is required");
  }
  const text = await readBody(request, MAX_SEND_BODY);
  let req: SendRequest;
  try {
    if (text === null) throw new RecordError("body", "is too large");
    req = parseSendRequest(JSON.parse(text));
  } catch (e) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "invalid_input");
    return errorResponse(
      "INVALID_INPUT",
      e instanceof RecordError ? e.message : "The body must be JSON",
      { field: e instanceof RecordError ? e.path : "body" },
    );
  }
  const idem = request.headers.get("idempotency-key");
  if (idem !== null && !IDEMPOTENCY_KEY.test(idem)) {
    logEvent(ctx.deps, "mail.refused", record.clientId, "invalid_input");
    return errorResponse(
      "INVALID_INPUT",
      "Idempotency-Key must be 1 to 200 visible characters",
      {
        field: "Idempotency-Key",
      },
    );
  }

  const recipients: SendCommand["recipients"] = [];
  const deliveries: Delivery[] = [];
  for (const to of new Set(req.to)) {
    const refusal = recipientRefusal(record, ctx.cfg, to);
    if (refusal) {
      logEvent(
        ctx.deps,
        "mail.refused",
        record.clientId,
        "recipient_not_allowed",
      );
      recipients.push({ to, skipped: refusal });
      continue;
    }
    recipients.push({ to });
    deliveries.push({
      kind: "mail",
      to,
      displayName: record.displayName,
      ...(req.replyTo ? { replyTo: req.replyTo } : {}),
      subject: req.subject,
      text: req.text,
    });
  }
  const command: SendCommand = {
    clientId: record.clientId,
    messageId: idOf(ctx.deps),
    limits: effectiveLimits(record, ctx.cfg.maxima),
    ...(idem !== null ? { idempotencyKey: idem } : {}),
    recipients,
    deliveries,
  };
  let answer;
  try {
    answer = await callObject(ctx.env, record.clientId, "send", command);
  } catch {
    return errorResponse(
      "PROVIDER_FAILED",
      "The mail could not be queued; try again",
    );
  }
  if (!answer.ok)
    return errorResponse(
      answer.code,
      "This client sends no more mail today",
      undefined,
      {
        "retry-after": String(answer.retryAfter),
      },
    );
  if (!("result" in answer))
    return errorResponse(
      "PROVIDER_FAILED",
      "The mail could not be queued; try again",
    );
  return json(200, answer.result);
}
