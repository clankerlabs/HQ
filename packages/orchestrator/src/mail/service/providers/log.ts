import type { MailDeps } from "../types.ts";
import type { MailProvider } from "./index.ts";

/**
 * Records each message in `deps.outbox` (tests, local runs) and delivers
 * nothing. Its log line, like every other, carries no content.
 */
export function logProvider(deps: MailDeps): MailProvider {
  return {
    name: "log",
    async send(message) {
      deps.outbox?.push(structuredClone(message));
    },
  };
}
