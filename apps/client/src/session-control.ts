// src/session-control.ts -- the session of the app, driven by its lifecycle
// (session-lifecycle.ts). Plain TypeScript: who-am-I and sign-out are injected (src/api.ts),
// so `node --test` drives it (session-control.test.ts).
//
//  - the first answer decides signed in, signed out, or failed;
//  - the end of a session is learned when the person comes back to the tab (`check`, throttled)
//    and before a long action (`ensure`), not only at the next feed 401: a 401 on a live
//    session makes it `expired`, which leaves the screen as it is;
//  - an answer that is no verdict (offline, a 5xx) never expires a live session;
//  - signing out waits for the worker's cookie clear, gives up after a timeout, and says so
//    when it could not: it does not leave for the sign-in screen on a swallowed error.

import { transition } from '@clankerlabs/common/core/lifecycle';
import { session, type SessionContext, type SessionState } from './session-lifecycle.ts';

const SIGN_OUT_TIMEOUT_MS = 8000;
const RECHECK_MS = 10_000;

/** What a thrown failure may carry (an ApiError, a fetch that never answered, a timeout). */
interface Failure {
  status?: number;
  message?: string;
  name?: string;
  timedOut?: boolean;
}

/** Why a sign-out could not be completed. */
type SignOutError = 'timeout' | 'offline' | 'failed';

/** The injected pieces of a session. */
export interface SessionOptions<Me> {
  /** Who-am-I: resolves with the person, rejects with a failure carrying `status`. */
  whoami: () => Promise<Me>;
  /** The server's cookie clear. */
  logout: () => Promise<unknown>;
  onChange?: () => void;
  now?: () => number;
  logoutTimeoutMs?: number;
  recheckMs?: number;
}

/** What the screens read of the session. */
export interface SessionSnapshot<Me> {
  state: SessionState;
  me: Me | null;
  error: string | null;
  denied: boolean;
  signOutError: SignOutError | null;
  verifiedAt: number;
}

/** The session's controller. */
export interface SessionControl<Me> {
  snapshot(): SessionSnapshot<Me>;
  check(opts?: { force?: boolean }): Promise<SessionState>;
  unauthorized(): void;
  ensure(opts?: { maxAgeMs?: number }): Promise<boolean>;
  signOut(): Promise<'signed_out' | 'failed'>;
  retry(): Promise<SessionState>;
}

const failureOf = (e: unknown): Failure => (typeof e === 'object' && e !== null ? e : {});

const statusOf = (e: unknown): number | null => {
  const status = failureOf(e).status;
  return typeof status === 'number' && Number.isInteger(status) ? status : null;
};

export function createSession<Me = unknown>({
  whoami,
  logout,
  onChange = () => {},
  now = Date.now,
  logoutTimeoutMs = SIGN_OUT_TIMEOUT_MS,
  recheckMs = RECHECK_MS,
}: SessionOptions<Me>): SessionControl<Me> {
  let state: SessionState = session.initial;
  let me: Me | null = null;
  let error: string | null = null;
  let denied = false;
  let signOutError: SignOutError | null = null;
  let verifiedAt = 0;
  let checkedAt: number | null = null;
  let checking: Promise<SessionState> | null = null;
  let signingOut: Promise<'signed_out' | 'failed'> | null = null;

  // The state as it is NOW: `move` changes it behind any narrowing a caller has seen.
  const current = (): SessionState => state;

  const move = (event: string, ctx?: SessionContext) => {
    const r = transition(session, state, event, ctx);
    if (!r.ok) return null;
    const changed = r.state !== state;
    state = r.state;
    if (changed) onChange();
    return r;
  };

  const api: SessionControl<Me> = {
    snapshot: () => ({ state, me, error, denied, signOutError, verifiedAt }),

    /**
     * Ask who-am-I. Throttled (a tab regaining focus a dozen times is one question) unless
     * `force`; one at a time. -> the state after the answer.
     */
    check({ force = false }: { force?: boolean } = {}) {
      if (state === 'signing_out') return Promise.resolve(state);
      if (checking) return checking;
      if (!force && checkedAt !== null && now() - checkedAt < recheckMs) return Promise.resolve(state);
      checkedAt = now();
      checking = (async () => {
        try {
          const who = await whoami();
          if (current() === 'signing_out') return current();
          me = who || me;
          error = null;
          denied = false;
          verifiedAt = now();
          move('checked_ok');
        } catch (e) {
          if (current() === 'signing_out') return current();
          const failure = failureOf(e);
          const status = statusOf(e);
          if (status === 401) move('unauthorized');
          else if (status === 403) {
            error = failure.message || null;
            denied = true;
            move('denied');
          } else {
            error = failure.message || null;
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
    async ensure({ maxAgeMs = 60_000 }: { maxAgeMs?: number } = {}) {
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
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            logout(),
            new Promise<never>((_, reject) => {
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
          signOutError = failureOf(e).timedOut ? 'timeout' : statusOf(e) === 0 || failureOf(e).name === 'TypeError' ? 'offline' : 'failed';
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
