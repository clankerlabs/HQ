// src/errors.js -- what a failure says to a person. Plain JavaScript (errors.test.js).
//
// Every error a screen can show is ONE SENTENCE of what happened and what to do
// (copy.js ERRORS, RUN.errors, CONNECT.errors): never a status, never a code,
// never the server's own text. `friendly` picks the sentence for a failure -- by
// its code if copy.js words that code, else by its HTTP status, else the generic
// line -- and `report` keeps the technical detail where a developer looks: the
// console.

import { CONNECT, ERRORS, RUN } from './copy.js';

/**
 * The sentence for a failure: `{ status, code }` (an ApiError, a FeedError, a
 * fetch that never answered as `{ status: 0 }`), or anything thrown.
 */
export function friendly(e) {
  const code = e && typeof e.code === 'string' ? e.code : '';
  const status = e && Number.isInteger(e.status) ? e.status : null;
  if (code) {
    const key = ERRORS.byCode[code];
    if (key) return ERRORS[key];
    // The sheets' and connections' own sentences for their codes (one code, one sentence).
    const own = RUN.errors[code] || CONNECT.errors[code];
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
  if (e && (e.name === 'TypeError' || e.offline === true)) return ERRORS.offline;
  return ERRORS.generic;
}

/** The technical detail of a failure, for the console (a browser only: a test stays quiet). */
export function report(where, e, detail) {
  if (typeof globalThis.document === 'undefined' || typeof console === 'undefined') return;
  console.debug(`[${where}]`, e && e.status !== undefined ? e.status : '', (e && e.code) || '', detail || (e && e.message) || '');
}
