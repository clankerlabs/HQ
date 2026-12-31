import test from "node:test";
import assert from "node:assert/strict";

import { mergeMarks } from "../src/device/marks.ts";

test("two tabs of one browser: read marks merge by the larger value per channel and per thread, never by the last writer", () => {
  const mine = { seen: { team: 5, ops: 2 }, since: 2000, threads: { 7: 100 } };
  const other = {
    seen: { team: 3, ops: 9, new: 1 },
    since: 1000,
    threads: { 7: 50, 8: 60 },
  };
  assert.deepEqual(mergeMarks(other, mine), {
    seen: { team: 5, ops: 9, new: 1 },
    since: 1000,
    threads: { 7: 100, 8: 60 },
  });
});

test("no stored marks: mine are kept as they are; none of mine: what is stored stands", () => {
  const mine = { seen: { team: 1 }, since: 5, threads: {} };
  assert.deepEqual(mergeMarks(null, mine), mine);
  assert.deepEqual(
    mergeMarks(
      { seen: { a: 1 }, since: null, threads: { 1: 2 } },
      { seen: {}, since: null, threads: {} },
    ),
    { seen: { a: 1 }, since: null, threads: { 1: 2 } },
  );
});

test("a mark that is not a number is ignored, and the first look is the earliest one known", () => {
  const merged = mergeMarks(
    { seen: { team: "x", ops: 4 }, since: null, threads: { 1: null } },
    { seen: { team: 2 }, since: 9, threads: {} },
  );
  assert.deepEqual(merged, {
    seen: { team: 2, ops: 4 },
    since: 9,
    threads: {},
  });
});
