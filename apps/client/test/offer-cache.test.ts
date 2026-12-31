// test/offer-cache.test.ts -- the integrations the team has are asked for once per
// app and kept; a failed ask is kept only for a moment and then asked again, instead of
// meaning "not offered" until the page is reloaded.

import test from "node:test";
import assert from "node:assert/strict";

import { createOfferCache } from "../src/api/offer-cache.ts";

const OFFER = [{ name: "tools", label: "Tools" }];

type Offer = typeof OFFER;

function setup() {
  let clock = 1000;
  const calls = { n: 0 };
  const state: { next: () => Promise<Offer | null> } = {
    next: async () => OFFER,
  };
  const cache = createOfferCache<Offer>({ now: () => clock, retryMs: 5000 });
  const load = () => {
    calls.n += 1;
    return state.next();
  };
  return {
    cache,
    calls,
    state,
    load,
    api: {},
    advance: (ms: number) => (clock += ms),
  };
}

test("an answer is kept for the life of the app: asked once, however many composers ask", async () => {
  const t = setup();
  const [a, b] = await Promise.all([
    t.cache.get(t.api, t.load),
    t.cache.get(t.api, t.load),
  ]);
  assert.deepEqual(a, { offered: OFFER, failed: false });
  assert.deepEqual(b, { offered: OFFER, failed: false });
  await t.cache.get(t.api, t.load);
  assert.equal(t.calls.n, 1);
  assert.deepEqual(t.cache.peek(t.api), { offered: OFFER, failed: false });
});

test('"not offered" is an answer too, and is kept', async () => {
  const t = setup();
  t.state.next = async () => null;
  assert.deepEqual(await t.cache.get(t.api, t.load), {
    offered: null,
    failed: false,
  });
  await t.cache.get(t.api, t.load);
  assert.equal(t.calls.n, 1);
});

test("a failed ask is not an answer: it is asked again after a moment, and the action appears", async () => {
  const t = setup();
  t.state.next = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await t.cache.get(t.api, t.load), {
    offered: null,
    failed: true,
  });
  // right away: the same failure, no storm of asks
  assert.deepEqual(await t.cache.get(t.api, t.load), {
    offered: null,
    failed: true,
  });
  assert.equal(t.calls.n, 1);
  // the network is back, and a moment has passed
  t.state.next = async () => OFFER;
  t.advance(5001);
  assert.deepEqual(await t.cache.get(t.api, t.load), {
    offered: OFFER,
    failed: false,
  });
  assert.equal(t.calls.n, 2);
  t.advance(60_000);
  await t.cache.get(t.api, t.load);
  assert.equal(t.calls.n, 2, "and then kept");
});

test("each app client has its own answer", async () => {
  const t = setup();
  const other = {};
  await t.cache.get(t.api, t.load);
  await t.cache.get(other, t.load);
  assert.equal(t.calls.n, 2);
});

test("peek before anything was asked knows nothing", () => {
  const t = setup();
  assert.equal(t.cache.peek(t.api), undefined);
});
