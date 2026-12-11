// src/offer-cache.js -- whether the server offers "Run on <service>" (the app-only connection
// `GET /connect` lists), asked once per app client and kept. Plain JavaScript
// (offer-cache.test.js); the hook over it is chat/RunWorkflow.jsx `useOffered`.
//
// An answer -- offered or not -- is kept for the life of the app. A FAILED ask is not an
// answer: it is not kept as "not offered" until the page is reloaded, because one dropped
// request would hide the action for good. It is kept for `retryMs` (so a dozen composers
// mounting do not make a dozen asks) and then asked again.

const RETRY_MS = 8000;

export function createOfferCache({ now = Date.now, retryMs = RETRY_MS } = {}) {
  const entries = new WeakMap(); // api -> {promise, result: {offered, failed} | null, at}

  const ask = (api, load) => {
    const entry = { result: null, at: now(), promise: null };
    entry.promise = Promise.resolve()
      .then(load)
      .then(
        (offered) => ({ offered: offered || null, failed: false }),
        () => ({ offered: null, failed: true }),
      )
      .then((result) => {
        entry.result = result;
        entry.at = now();
        return result;
      });
    entries.set(api, entry);
    return entry;
  };

  return {
    /** -> Promise<{offered, failed}>: the kept answer, or an ask (made again when a failure is older than `retryMs`). */
    get(api, load) {
      let entry = entries.get(api);
      if (entry && entry.result && entry.result.failed && now() - entry.at > retryMs) entry = null;
      if (!entry) entry = ask(api, load);
      return entry.promise;
    },
    /** What is known now, or undefined. */
    peek(api) {
      const entry = entries.get(api);
      return entry && entry.result ? entry.result : undefined;
    },
    retryMs,
  };
}
