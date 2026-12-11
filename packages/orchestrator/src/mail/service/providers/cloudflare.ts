import { buildMime, MimeError } from "../mime.js";
import type { MailDeps, MailEnv } from "../types.js";
import { ProviderError } from "./error.js";
import type { MailProvider } from "./index.js";

/**
 * The Worker's own `send_email` binding: a raw MIME message per recipient.
 * Without a paid sending service it reaches verified destinations only, which
 * is what `MAIL_RECIPIENTS=verified` tells the rest of the service.
 */
export function cloudflareProvider(env: MailEnv, deps: MailDeps): MailProvider {
  return {
    name: "cloudflare",
    async send(message) {
      const binding = env.SEND_EMAIL;
      const Ctor = deps.EmailMessage;
      if (!binding || !Ctor) throw new ProviderError("binding_missing", true);
      let raw: string;
      try {
        raw = buildMime(message);
      } catch (e) {
        if (e instanceof MimeError)
          throw new ProviderError("mime_refused", true);
        throw e;
      }
      try {
        await binding.send(new Ctor(message.from.address, message.to, raw));
      } catch {
        throw new ProviderError("binding_failed", false);
      }
    },
  };
}
