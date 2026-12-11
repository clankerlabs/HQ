/**
 * The mail service Worker: the ONLY file that imports a `cloudflare:*` module.
 * Bundled by scripts/build-mail-service.mjs to mail/service.mjs, which the
 * `MailService` component uploads. Generic: no client, domain or owner is
 * named anywhere in the service; every client is a registry entry.
 */
import { EmailMessage } from "cloudflare:email";
import {
  ClientObjectCore,
  createMailService,
  type MailDeps,
  type MailEnv,
} from "./service.js";
import type { DurableStateLike } from "./types.js";

const deps: MailDeps = {
  EmailMessage,
  // Bound here: a Worker's `fetch` called off its global throws "Illegal invocation".
  fetch: (input, init) => fetch(input, init),
};

const service = createMailService(deps);

export default {
  fetch: service.fetch,
  email: service.email,
};

/** One per client (`idFromName(clientId)`): limits, caps, dedupe and the delivery queue. */
export class MailClientObject extends ClientObjectCore {
  constructor(state: DurableStateLike, env: MailEnv) {
    super(state, env, deps);
  }
}
