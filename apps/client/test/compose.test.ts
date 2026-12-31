// test/compose.test.ts -- text put into a composer from outside is taken by the composer it
// is for, left for another, and cleared when nobody takes it.

import test from "node:test";
import assert from "node:assert/strict";

import {
  COMPOSE_TTL_MS,
  composeExpiresIn,
  composeFor,
} from "../src/composer/compose.ts";

const NOW = 1_000_000;
const req = (extra = {}) => ({
  channel: "team",
  re: null,
  text: "again",
  nonce: NOW - 1000,
  ...extra,
});

test("the composer it is for takes it", () => {
  assert.equal(composeFor(req(), { channel: "team", re: null }, NOW), "take");
  assert.equal(
    composeFor(req({ re: "t1" }), { channel: "team", re: "t1" }, NOW),
    "take",
  );
  assert.equal(
    composeFor(req({ re: undefined }), { channel: "team" }, NOW),
    "take",
    "no thread is no thread",
  );
});

test("another composer leaves it for the one it is for", () => {
  assert.equal(composeFor(req(), { channel: "ops", re: null }, NOW), "wait");
  assert.equal(
    composeFor(req({ re: "t1" }), { channel: "team", re: null }, NOW),
    "wait",
    "the channel box is not the thread box",
  );
});

test("one nobody took in time is stale, whoever asks: it lands nowhere", () => {
  const old = req({ nonce: NOW - COMPOSE_TTL_MS - 1 });
  assert.equal(composeFor(old, { channel: "team", re: null }, NOW), "stale");
  assert.equal(composeFor(old, { channel: "ops", re: null }, NOW), "stale");
  assert.equal(composeFor(null, { channel: "team" }, NOW), "none");
  assert.equal(
    composeFor({ channel: "team" }, { channel: "team" }, NOW),
    "none",
    "no text is nothing",
  );
});

test("the time left to be taken", () => {
  assert.equal(composeExpiresIn(req({ nonce: NOW }), NOW), COMPOSE_TTL_MS);
  assert.equal(
    composeExpiresIn(req({ nonce: NOW - COMPOSE_TTL_MS - 5 }), NOW),
    0,
  );
  assert.equal(composeExpiresIn(null, NOW), 0);
});
