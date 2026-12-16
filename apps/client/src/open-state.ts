// src/open-state.ts -- why a channel or a thread did not open: because it is not there, or because
// the network failed. The two say different things to a person: "not here" is final, "could not
// load" has a Try again. Plain TypeScript (open-state.test.ts).

/**
 * 'missing' for an answer that says it is not there (404) or not theirs to read (403); 'retry' for
 * everything else: no network, a timeout, a server error, a busy server.
 */
export function openFailure(e: unknown): 'missing' | 'retry' {
  const status = typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' && Number.isInteger(e.status) ? e.status : null;
  return status === 404 || status === 403 ? 'missing' : 'retry';
}
