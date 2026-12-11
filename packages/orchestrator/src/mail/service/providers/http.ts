import { mailbox, MimeError, unsubscribeHeaders } from "../mime.js";
import type { MailDeps, MailEnv, OutboundMessage } from "../types.js";
import { fetchOf } from "../util.js";
import { httpFailure, ProviderError } from "./error.js";
import type { MailProvider } from "./index.js";

interface Preset {
  url?: string;
  headers(token: string): Record<string, string>;
  body(m: OutboundMessage, from: string): unknown;
}

/** The unsubscribe headers of a message as a name-to-value map (the link was checked before the body is built). */
function unsubscribeMap(m: OutboundMessage): Record<string, string> {
  return m.unsubscribeUrl
    ? Object.fromEntries(unsubscribeHeaders(m.unsubscribeUrl))
    : {};
}

/** The HTTP mail APIs the service speaks, by name; `generic` is a plain JSON shape any relay can take. */
export const HTTP_PRESETS: Record<string, Preset> = {
  resend: {
    url: "https://api.resend.com/emails",
    headers: (token) => ({ authorization: `Bearer ${token}` }),
    body: (m, from) => ({
      from,
      to: [m.to],
      subject: m.subject,
      text: m.text,
      ...(m.html !== undefined ? { html: m.html } : {}),
      ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      ...(m.unsubscribeUrl ? { headers: unsubscribeMap(m) } : {}),
    }),
  },
  postmark: {
    url: "https://api.postmarkapp.com/email",
    headers: (token) => ({
      "x-postmark-server-token": token,
      accept: "application/json",
    }),
    body: (m, from) => ({
      From: from,
      To: m.to,
      Subject: m.subject,
      TextBody: m.text,
      ...(m.html !== undefined ? { HtmlBody: m.html } : {}),
      ...(m.replyTo ? { ReplyTo: m.replyTo } : {}),
      ...(m.unsubscribeUrl
        ? {
            Headers: Object.entries(unsubscribeMap(m)).map(([Name, Value]) => ({
              Name,
              Value,
            })),
          }
        : {}),
    }),
  },
  generic: {
    headers: (token) => ({ authorization: `Bearer ${token}` }),
    body: (m, from) => ({
      from,
      to: [m.to],
      subject: m.subject,
      text: m.text,
      ...(m.html !== undefined ? { html: m.html } : {}),
      ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      ...(m.unsubscribeUrl ? { headers: unsubscribeMap(m) } : {}),
    }),
  },
};

export function httpProvider(env: MailEnv, deps: MailDeps): MailProvider {
  return {
    name: "http",
    async send(message) {
      const preset = HTTP_PRESETS[env.MAIL_HTTP_PRESET ?? "generic"];
      const url = env.MAIL_HTTP_URL || preset?.url;
      const token = env.MAIL_HTTP_TOKEN;
      if (!preset || !url || !url.startsWith("https://") || !token)
        throw new ProviderError("http_settings_missing", true);
      let from: string;
      try {
        from = mailbox(message.from.name, message.from.address);
        if (message.unsubscribeUrl) unsubscribeHeaders(message.unsubscribeUrl);
      } catch (e) {
        if (e instanceof MimeError)
          throw new ProviderError("mime_refused", true);
        throw e;
      }
      let res: Response;
      try {
        res = await fetchOf(deps)(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...preset.headers(token),
          },
          body: JSON.stringify(preset.body(message, from)),
          redirect: "manual",
        });
      } catch {
        throw new ProviderError("http_network", false);
      }
      if (!res.ok) throw httpFailure("http", res.status);
    },
  };
}
