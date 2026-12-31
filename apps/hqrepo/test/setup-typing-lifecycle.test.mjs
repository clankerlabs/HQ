// The setup block's typing lifecycle (src/setup-typing-lifecycle.ts): every (state, event) pair decided, and
// the whole run from the block coming on screen to every command shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHARS_PER_TICK, DELAY_MS, SETTLED, WAITING, nextTyping, position } from "../src/setup-typing-lifecycle.ts";

const lengths = [5, 2];
const typing = (row, col, after) => ({ phase: "typing", row, col, after });
const ok = (state) => ({ ok: true, state });
const refused = (move) => assert.equal(move.ok, false, "refused") ?? move;

test("waiting: seen starts the typing, a pick settles it, a tick is refused", () => {
  assert.deepEqual(nextTyping(WAITING, "seen", lengths), ok(typing(0, 0, "start")));
  assert.deepEqual(nextTyping(WAITING, "pick", lengths), ok(SETTLED));
  assert.match(refused(nextTyping(WAITING, "tick", lengths)).reason, /waiting setup block takes no tick/);
});

test("typing: a tick types two characters, finishes a line, then the last line settles; a pick settles; seen is refused", () => {
  assert.equal(CHARS_PER_TICK, 2);
  // 5 characters: 2, 4, then the third tick passes the end of the line.
  let s = typing(0, 0, "start");
  s = nextTyping(s, "tick", lengths).state;
  assert.deepEqual(s, typing(0, 2, "char"));
  s = nextTyping(s, "tick", lengths).state;
  assert.deepEqual(s, typing(0, 4, "char"));
  s = nextTyping(s, "tick", lengths).state;
  assert.deepEqual(s, typing(1, 0, "line"));
  // 2 characters: one tick finishes the last line, and nothing is left to type.
  s = nextTyping(s, "tick", lengths).state;
  assert.deepEqual(s, SETTLED);
  assert.deepEqual(nextTyping(typing(0, 2, "char"), "pick", lengths), ok(SETTLED));
  assert.match(refused(nextTyping(typing(0, 2, "char"), "seen", lengths)).reason, /typing setup block takes no seen/);
});

test("settled: a pick stays settled, a tick (a timer that ran late) and seen are refused", () => {
  assert.deepEqual(nextTyping(SETTLED, "pick", lengths), ok(SETTLED));
  assert.match(refused(nextTyping(SETTLED, "tick", lengths)).reason, /settled setup block takes no tick/);
  assert.match(refused(nextTyping(SETTLED, "seen", lengths)).reason, /settled setup block takes no seen/);
});

test("the delay waits longer after the first line is shown and after a finished line than between characters", () => {
  assert.deepEqual(DELAY_MS, { start: 300, char: 18, line: 650 });
});

test("position: the first command empty while waiting, the typed part while typing, every command whole when settled", () => {
  assert.deepEqual(position(WAITING, 5), { row: 0, col: 0 });
  assert.deepEqual(position(typing(2, 6, "char"), 5), { row: 2, col: 6 });
  assert.deepEqual(position(SETTLED, 5), { row: 5, col: 0 });
  assert.deepEqual(position(SETTLED, 3), { row: 3, col: 0 }, "a tab with fewer commands is whole too");
});
