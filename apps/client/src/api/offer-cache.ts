// src/api/offer-cache.ts -- the integrations the team has (the app's own rows of `GET /connect`),
// asked once per app client and kept. Plain TypeScript
// (offer-cache.test.ts); the hook over it is chat/RunWorkflow.tsx `useOffered`.
//
// An answer -- offered or not -- is kept for the life of the app. A FAILED ask is not an
// answer: it is not kept as "not offered" until the page is reloaded, because one dropped
// request would hide the action for good. It is kept for `retryMs` (so a dozen composers
// mounting do not make a dozen asks) and then asked again.

const RETRY_MS = 8000;

/** An ask's answer: what the server offers (or null), and whether the ask itself failed. */
export interface OfferResult<Offer> {
  readonly offered: Offer | null;
  readonly failed: boolean;
}

interface Entry<Offer> {
  readonly promise: Promise<OfferResult<Offer>>;
  result: OfferResult<Offer> | null;
  at: number;
}

/** The ask: what the server offers now, if anything (a promise, or the value itself). */
export type LoadOffer<Offer> = () =>
  | Offer
  | null
  | undefined
  | Promise<Offer | null | undefined>;

export function createOfferCache<Offer = unknown>({
  now = Date.now,
  retryMs = RETRY_MS,
}: { now?: () => number; retryMs?: number } = {}) {
  const entries = new WeakMap<object, Entry<Offer>>(); // api -> {promise, result: {offered, failed} | null, at}

  const ask = (api: object, load: LoadOffer<Offer>): Entry<Offer> => {
    const entry: Entry<Offer> = {
      result: null,
      at: now(),
      promise: Promise.resolve()
        .then(load)
        .then(
          (offered): OfferResult<Offer> => ({
            offered: offered || null,
            failed: false,
          }),
          (): OfferResult<Offer> => ({ offered: null, failed: true }),
        )
        .then((result) => {
          entry.result = result;
          entry.at = now();
          return result;
        }),
    };
    entries.set(api, entry);
    return entry;
  };

  return {
    /** -> Promise<{offered, failed}>: the kept answer, or an ask (made again when a failure is older than `retryMs`). */
    get(api: object, load: LoadOffer<Offer>): Promise<OfferResult<Offer>> {
      let entry = entries.get(api);
      if (
        entry &&
        entry.result &&
        entry.result.failed &&
        now() - entry.at > retryMs
      )
        entry = undefined;
      if (!entry) entry = ask(api, load);
      return entry.promise;
    },
    /** What is known now, or undefined. */
    peek(api: object): OfferResult<Offer> | undefined {
      const entry = entries.get(api);
      return entry && entry.result ? entry.result : undefined;
    },
    retryMs,
  };
}
