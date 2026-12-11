// src/session-control.js -- the session of the app, driven by its machine
// (session.machine.js). Plain JavaScript: who-am-I and sign-out are injected (src/api.js),
// so `node --test` drives it (session-control.test.js).
//
//  - the first answer decides signed in, signed out, or failed;
//  - the end of a session is learned when the person comes back to the tab (`check`, throttled)
//    and before a long action (`ensure`), not only at the next feed 401: a 401 on a live
//    session makes it `expired`, which leaves the screen as it is;
//  - an answer that is no verdict (offline, a 5xx) never expires a live session;
//  - signing out waits for the worker's cookie clear, gives up after a timeout, and says so
//    when it could not: it does not leave for the sign-in screen on a swallowed error.

import { step } from '@clankerlabs/common/core/machine';
import { session } from './session.machine.js';

const SIGN_OUT_TIMEOUT_MS = 8000;
const RECHECK_MS = 10_000;

const statusOf = (e) => (e && Number.isInteger(e.status) ? e.status : null);

export function createSession({ whoami, logout, onChange = () => {}, now = Date.now, logoutTimeoutMs = SIGN_OUT_TIMEOUT_MS, recheckMs = RECHECK_MS }) {
  let state = session.initial;
  let me = null;
  let error = null;
  let denied = false;
  let signOutError = null;
  let verifiedAt = 0;
  let checkedAt = null;
  let checking = null;
  let signingOut = null;

  const move = (event, ctx) => {
    const r = step(session, state, event, ctx);
    if (!r.ok) return null;
    const changed = r.state !== state;
    state = r.state;
    if (changed) onChange();
    return r;
  };

  const api = {
    snapshot: () => ({ state, me, error, denied, signOutError, verifiedAt }),

    /**
     * Ask who-am-I. Throttled (a tab regaining focus a dozen times is one question) unless
     * `force`; one at a time. -> the state after the answer.
     */
    check({ force = false } = {}) {
      if (state === 'signing_out') return Promise.resolve(state);
      if (checking) return checking;
      if (!force && checkedAt !== null && now() - checkedAt < recheckMs) return Promise.resolve(state);
      checkedAt = now();
      checking = (async () => {
        try {
          const who = await whoami();
          if (state === 'signing_out') return state;
          me = who || me;
          error = null;
          denied = false;
          verifiedAt = now();
          move('checked_ok');
        } catch (e) {
          if (state === 'signing_out') return state;
          const status = statusOf(e);
          if (status === 401) move('unauthorized');
          else if (status === 403) {
            error = (e && e.message) || null;
            denied = true;
            move('denied');
          } else {
            error = (e && e.message) || null;
            move('unreachable');
          }
        } finally {
          checking = null;
          onChange();
        }
        return state;
      })();
      return checking;
    },

    /** Some call came back 401 (the live feed, a write): the session has ended. */
    unauthorized() {
      move('unauthorized');
      onChange();
    },

    /**
     * Before something long (a recording, a big upload): is the session still live? A recent
     * answer is trusted; an old one is asked again. Offline is not a reason to refuse.
     */
    async ensure({ maxAgeMs = 60_000 } = {}) {
      if (state === 'signed_in' && now() - verifiedAt <= maxAgeMs) return true;
      await api.check({ force: true });
      return state === 'signed_in';
    },

    /** Sign out and wait for the cookie to be cleared. -> 'signed_out' | 'failed' (and `signOutError` says why). */
    signOut() {
      if (signingOut) return signingOut;
      const was = state;
      if (!move('sign_out')) return Promise.resolve(state === 'signed_out' ? 'signed_out' : 'failed');
      signOutError = null;
      signingOut = (async () => {
        let timer = null;
        try {
          await Promise.race([
            logout(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timedOut: true })), logoutTimeoutMs);
            }),
          ]);
          move('logout_done');
          return 'signed_out';
        } catch (e) {
          // The token was already gone: the cookie is what is left, and the worker clears it.
          if (statusOf(e) === 401) {
            move('logout_done');
            return 'signed_out';
          }
          signOutError = e && e.timedOut ? 'timeout' : statusOf(e) === 0 || (e && e.name === 'TypeError') ? 'offline' : 'failed';
          move('logout_failed', { was });
          return 'failed';
        } finally {
          clearTimeout(timer);
          signingOut = null;
          onChange();
        }
      })();
      return signingOut;
    },

    /** The first answer failed: ask again. */
    retry() {
      if (!move('retry')) return Promise.resolve(state);
      error = null;
      denied = false;
      checkedAt = null;
      return api.check({ force: true });
    },
  };
  return api;
}
