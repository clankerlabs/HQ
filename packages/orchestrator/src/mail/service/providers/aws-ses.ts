import { mailbox, MimeError, unsubscribeHeaders } from "../mime.js";
import { signV4 } from "../sigv4.js";
import type { MailDeps, MailEnv } from "../types.js";
import { fetchOf } from "../util.js";
import { httpFailure, ProviderError } from "./error.js";
import type { MailProvider } from "./index.js";

/** SESv2 `SendEmail` over HTTPS, signed with SigV4. */
export function sesProvider(env: MailEnv, deps: MailDeps): MailProvider {
  return {
    name: "aws-ses",
    async send(message) {
      const region = env.MAIL_SES_REGION;
      const accessKeyId = env.MAIL_SES_ACCESS_KEY_ID;
      const secretAccessKey = env.MAIL_SES_SECRET_ACCESS_KEY;
      if (
        !region ||
        !/^[a-z0-9-]+$/.test(region) ||
        !accessKeyId ||
        !secretAccessKey
      )
        throw new ProviderError("ses_settings_missing", true);
      let from: string;
      try {
        from = mailbox(message.from.name, message.from.address);
      } catch (e) {
        if (e instanceof MimeError)
          throw new ProviderError("mime_refused", true);
        throw e;
      }
      let headers: { Name: string; Value: string }[] | undefined;
      try {
        headers = message.unsubscribeUrl
          ? unsubscribeHeaders(message.unsubscribeUrl).map(([Name, Value]) => ({
              Name,
              Value,
            }))
          : undefined;
      } catch (e) {
        if (e instanceof MimeError)
          throw new ProviderError("mime_refused", true);
        throw e;
      }
      const body = JSON.stringify({
        FromEmailAddress: from,
        Destination: { ToAddresses: [message.to] },
        ...(message.replyTo ? { ReplyToAddresses: [message.replyTo] } : {}),
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: "UTF-8" },
            Body: {
              Text: { Data: message.text, Charset: "UTF-8" },
              ...(message.html !== undefined
                ? { Html: { Data: message.html, Charset: "UTF-8" } }
                : {}),
            },
            ...(headers ? { Headers: headers } : {}),
          },
        },
      });
      const url = `https://email.${region}.amazonaws.com/v2/email/outbound-emails`;
      const signed = await signV4({
        method: "POST",
        url,
        headers: { "content-type": "application/json" },
        body,
        accessKeyId,
        secretAccessKey,
        region,
        service: "ses",
        date: message.date,
      });
      let res: Response;
      try {
        res = await fetchOf(deps)(url, {
          method: "POST",
          headers: signed.headers,
          body,
          redirect: "manual",
        });
      } catch {
        throw new ProviderError("ses_network", false);
      }
      if (!res.ok) throw httpFailure("ses", res.status);
    },
  };
}
