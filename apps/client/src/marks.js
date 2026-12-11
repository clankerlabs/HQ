// src/marks.js -- what this browser remembers of a board is shared by every tab of it, so two tabs
// must not each rewrite the whole blob (the later one undoing what the other read). Marks only grow:
// merged by the larger value per channel and per thread, and the first look is the earliest one.
// Plain JavaScript (marks.test.js).

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function maxPerKey(a, b) {
  const out = {};
  for (const src of [a || {}, b || {}]) {
    for (const [k, v] of Object.entries(src)) {
      const n = number(v);
      if (n === null) continue;
      out[k] = out[k] === undefined ? n : Math.max(out[k], n);
    }
  }
  return out;
}

/** `stored` (what is in storage now, or null) and `mine` ({seen, since, threads}) -> the marks to keep. */
export function mergeMarks(stored, mine) {
  const a = number(stored && stored.since);
  const b = number(mine && mine.since);
  return {
    seen: maxPerKey(stored && stored.seen, mine && mine.seen),
    since: a === null ? b : b === null ? a : Math.min(a, b),
    threads: maxPerKey(stored && stored.threads, mine && mine.threads),
  };
}
