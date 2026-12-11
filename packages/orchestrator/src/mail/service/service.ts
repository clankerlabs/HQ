/**
 * The mail service, runtime-free: `createMailService(deps)` returns the
 * Worker's `fetch` and `email` handlers, and `ClientObjectCore` is the Durable
 * Object. `entry.ts` injects the `cloudflare:*` pieces; tests inject fakes.
 *
 * Routes (docs/mail.md):
 *   GET  /v1/health
 *   GET  /v1/kit.js
 *   GET|OPTIONS|POST /v1/forms/{clientId}/{form}
 *   POST /v1/send/{clientId}
 *   /v1/lists/...  a client's mailing lists (lists.ts)
 */
import { MAIL_WIRE_VERSION } from "../contract.js";
import type { HandlerContext } from "./context.js";
import { formDescription, formPreflight, formSubmit } from "./forms.js";
import { receiveMail } from "./inbound.js";
import { KeyRing } from "./keys.js";
import { KIT_JS } from "./kit.js";
import { routeLists } from "./lists.js";
import { Registry } from "./registry.js";
import { sendMail } from "./send.js";
import type {
  ExecutionContextLike,
  InboundMessageLike,
  MailDeps,
  MailEnv,
} from "./types.js";
import { configOf, errorResponse, json, logEvent, nowOf } from "./util.js";

export { ClientObjectCore } from "./object.js";
export type { MailDeps, MailEnv } from "./types.js";

const FORM_PATH = /^\/v1\/forms\/([^/]{1,130})\/([^/]{1,40})$/;
const SEND_PATH = /^\/v1\/send\/([^/]{1,130})$/;

export interface MailService {
  fetch(
    request: Request,
    env: MailEnv,
    ctx?: ExecutionContextLike,
  ): Promise<Response>;
  email(
    message: InboundMessageLike,
    env: MailEnv,
    ctx?: ExecutionContextLike,
  ): Promise<void>;
}

export function createMailService(deps: MailDeps = {}): MailService {
  const registry = new Registry(() => nowOf(deps));
  const keys = new KeyRing();
  const context = (env: MailEnv): HandlerContext => ({
    env,
    deps,
    cfg: configOf(env),
    registry,
    keys,
  });

  async function route(request: Request, env: MailEnv): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    if (url.pathname === "/v1/health" && method === "GET")
      return json(200, { ok: true, v: MAIL_WIRE_VERSION });
    if (url.pathname === "/v1/kit.js" && method === "GET")
      return new Response(KIT_JS, {
        headers: {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "public, max-age=3600",
          "access-control-allow-origin": "*",
          "x-content-type-options": "nosniff",
        },
      });
    const form = FORM_PATH.exec(url.pathname);
    if (form) {
      const [, clientId, name] = form as unknown as [string, string, string];
      if (method === "POST")
        return formSubmit(context(env), request, clientId, name);
      if (method === "GET")
        return formDescription(context(env), request, clientId, name);
      if (method === "OPTIONS")
        return formPreflight(context(env), request, clientId, name);
    }
    const lists = await routeLists(context(env), request);
    if (lists) return lists;
    const send = SEND_PATH.exec(url.pathname);
    if (send && method === "POST")
      return sendMail(context(env), request, send[1]!);
    return errorResponse("NOT_FOUND", "No such route");
  }

  return {
    async fetch(request, env) {
      try {
        return await route(request, env);
      } catch {
        logEvent(deps, "mail.refused", "-", "internal");
        return errorResponse(
          "PROVIDER_FAILED",
          "The service could not complete the request",
        );
      }
    },
    async email(message, env) {
      try {
        await receiveMail(context(env), message);
      } catch {
        logEvent(deps, "mail.refused", "-", "internal");
        message.setReject("Temporary failure");
      }
    },
  };
}
