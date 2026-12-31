// src/app/open-state.ts -- why a channel or a thread did not open: because it is not there, or because
// the network failed. The two say different things to a person: "not here" is final, "could not
// load" has a Try again. Plain TypeScript (open-state.test.ts).

/**
 * 'missing' for an answer that says it is not there (404) or not theirs to read (403); 'retry' for
 * everything else: no network, a timeout, a server error, a busy server.
 */
import { statusOf } from "../api/failure.ts";
export function openFailure(e: unknown): "missing" | "retry" {
  const status = statusOf(e);
  return status === 404 || status === 403 ? "missing" : "retry";
}
