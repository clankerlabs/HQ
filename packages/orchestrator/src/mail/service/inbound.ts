/**
 * The `email()` handler: a mail to a client's alias is forwarded to its notify
 * list and handed to its webhook. On the shared receiving domain the client is
 * the SUBADDRESS (`requests+{alias}@…`, one routing rule for every client);
 * anywhere else (a client's branded address) it is the local part, any `+tag`
 * stripped.
 */
import {
  MAIL_WIRE_VERSION,
  effectiveLimits,
  type ClientRecord,
  type WebhookPayload,
} from "../contract.js";
import { callObject, type HandlerContext } from "./context.js";
import { parseInbound, readCapped } from "./inbound-mime.js";
import { plainHeaderText } from "./mime.js";
import type { InboundCommand } from "./object.js";
import type { InboundMessageLike } from "./types.js";
import { idOf, logEvent, nowOf } from "./util.js";

/** Bytes of an inbound mail the service reads to build its webhook. */
const MAX_INBOUND_PARSE = 1024 * 1024;
/** Characters of plain text the webhook carries. */
const MAX_INBOUND_TEXT = 4000;

/** The aliases a recipient address may name, most specific first. */
export function aliasCandidates(
  to: string,
  inboundDomain: string | undefined,
): string[] {
  const addr = to.trim().toLowerCase().replace(/^<|>$/g, "");
  const at = addr.lastIndexOf("@");
  if (at <= 0) return [];
  const local = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus < 0) return [local];
  const base = local.slice(0, plus);
  const tag = local.slice(plus + 1);
  const shared = !inboundDomain || domain === inboundDomain;
  return shared && tag ? [tag, base] : [base];
}

async function resolve(
  ctx: HandlerContext,
  to: string,
): Promise<ClientRecord | null> {
  for (const alias of aliasCandidates(to, ctx.cfg.inboundDomain)) {
    const clientId = await ctx.registry.clientForAlias(ctx.env.REGISTRY, alias);
    if (!clientId) continue;
    const record = await ctx.registry.record(ctx.env.REGISTRY, clientId);
    // The alias entry must agree with the record it points at (a stale alias routes nowhere).
    if (record && record.inboundAlias === alias) return record;
  }
  return null;
}

export async function receiveMail(
  ctx: HandlerContext,
  message: InboundMessageLike,
): Promise<void> {
  const record = await resolve(ctx, message.to);
  if (!record) {
    logEvent(ctx.deps, "mail.refused", "-", "unknown_alias");
    message.setReject("Unknown address");
    return;
  }
  for (const to of record.notify) {
    try {
      await message.forward(to);
      logEvent(ctx.deps, "mail.delivered", record.clientId, "forward");
    } catch {
      logEvent(ctx.deps, "mail.dropped", record.clientId, "forward_failed");
    }
  }
  if (!record.webhook) return;

  let parsed: ReturnType<typeof parseInbound>;
  try {
    parsed = parseInbound(
      await readCapped(message.raw, MAX_INBOUND_PARSE),
      MAX_INBOUND_TEXT,
    );
  } catch {
    parsed = { text: "" };
  }
  const deliveryId = idOf(ctx.deps);
  const payload: WebhookPayload = {
    v: MAIL_WIRE_VERSION,
    deliveryId,
    clientId: record.clientId,
    kind: "inbound",
    from: plainHeaderText(parsed.from ?? message.from).slice(0, 320),
    subject: plainHeaderText(
      parsed.subject ?? message.headers.get("subject") ?? "",
    ).slice(0, 300),
    text: parsed.text,
    receivedAt: new Date(nowOf(ctx.deps)).toISOString(),
  };
  const command: InboundCommand = {
    clientId: record.clientId,
    limits: effectiveLimits(record, ctx.cfg.maxima),
    deliveries: [
      {
        kind: "webhook",
        url: record.webhook.url,
        deliveryId,
        body: JSON.stringify(payload),
      },
    ],
  };
  try {
    await callObject(ctx.env, record.clientId, "inbound", command);
  } catch {
    logEvent(ctx.deps, "mail.dropped", record.clientId, "inbound_queue_failed");
  }
}
