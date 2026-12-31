/**
 * The ONE seam between the service and whoever carries the mail. The service's
 * configuration picks the provider; a client never names one. A provider is
 * handed one message at a time and nothing else.
 */
import type { MailDeps, MailEnv, OutboundMessage } from "../types.ts";
import { cloudflareProvider } from "./cloudflare.ts";
import { sesProvider } from "./aws-ses.ts";
import { httpProvider } from "./http.ts";
import { logProvider } from "./log.ts";
import { ProviderError } from "./error.ts";

export { ProviderError } from "./error.ts";

export interface MailProvider {
  readonly name: string;
  send(message: OutboundMessage): Promise<void>;
}

export function providerFor(env: MailEnv, deps: MailDeps): MailProvider {
  switch ((env.MAIL_PROVIDER ?? "cloudflare").trim()) {
    case "cloudflare":
      return cloudflareProvider(env, deps);
    case "aws-ses":
      return sesProvider(env, deps);
    case "http":
      return httpProvider(env, deps);
    case "log":
      return logProvider(deps);
    default:
      return {
        name: "unknown",
        send: () => Promise.reject(new ProviderError("provider_unknown", true)),
      };
  }
}
