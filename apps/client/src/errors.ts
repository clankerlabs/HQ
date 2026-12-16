// src/errors.ts -- what a failure says to a person. Plain TypeScript (errors.test.ts).
//
// Every error a screen can show is ONE SENTENCE of what happened and what to do
// (copy.ts ERRORS, RUN.errors, CONNECT.errors): never a status, never a code,
// never the server's own text. `friendly` picks the sentence for a failure -- by
// its code if copy.ts words that code, else by its HTTP status, else the generic
// line -- and `report` keeps the technical detail where a developer looks: the
// console.

import { CONNECT, ERRORS, RUN } from './copy.ts';

/** What a failure may carry: an ApiError, a FeedError, a thrown Error, or nothing of the sort. */
interface Failure {
  readonly status?: unknown;
  readonly code?: unknown;
  readonly name?: unknown;
  readonly offline?: unknown;
  readonly message?: unknown;
}

const failureOf = (e: unknown): Failure | null => (typeof e === 'object' && e !== null ? e : null);

// The sentences by name and the sentence names by code, read by a string key.
const SENTENCES: Readonly<Record<string, unknown>> = ERRORS;
const BY_CODE: Readonly<Record<string, string | undefined>> = ERRORS.byCode;
const RUN_ERRORS: Readonly<Record<string, string | undefined>> = RUN.errors;
const CONNECT_ERRORS: Readonly<Record<string, string | undefined>> = CONNECT.errors;

/**
 * The sentence for a failure: `{ status, code }` (an ApiError, a FeedError, a
 * fetch that never answered as `{ status: 0 }`), or anything thrown.
 */
export function friendly(e: unknown): string {
  const f = failureOf(e);
  const code = f && typeof f.code === 'string' ? f.code : '';
  const status = f && typeof f.status === 'number' && Number.isInteger(f.status) ? f.status : null;
  if (code) {
    const key = BY_CODE[code];
    if (key) {
      const sentence = SENTENCES[key];
      if (typeof sentence === 'string') return sentence;
    }
    // The sheets' and connections' own sentences for their codes (one code, one sentence).
    const own = RUN_ERRORS[code] || CONNECT_ERRORS[code];
    if (typeof own === 'string') return own;
  }
  if (status === 0) return ERRORS.offline;
  if (status === 400 || status === 422) return ERRORS.rejected;
  if (status === 401) return ERRORS.signedOut;
  if (status === 403) return ERRORS.noAccess;
  if (status === 404) return ERRORS.notFound;
  if (status === 409) return ERRORS.changed;
  if (status === 413) return ERRORS.tooBig;
  if (status === 429) return ERRORS.tooMany;
  if (status !== null && status >= 500) return ERRORS.down;
  // A fetch that threw before any answer (no network, a closed socket): the person is offline.
  if (f && (f.name === 'TypeError' || f.offline === true)) return ERRORS.offline;
  return ERRORS.generic;
}

/** The technical detail of a failure, for the console (a browser only: a test stays quiet). */
export function report(where: string, e: unknown, detail?: unknown): void {
  if (typeof globalThis.document === 'undefined' || typeof console === 'undefined') return;
  const f = failureOf(e);
  console.debug(`[${where}]`, f && f.status !== undefined ? f.status : '', (f && f.code) || '', detail || (f && f.message) || '');
}
