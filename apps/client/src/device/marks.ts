// src/device/marks.ts -- what this browser remembers of a board is shared by every tab of it, so two tabs
// must not each rewrite the whole blob (the later one undoing what the other read). Marks only grow:
// merged by the larger value per channel and per thread, and the first look is the earliest one.
// Plain TypeScript (marks.test.ts).

/** The marks to keep: the read position per channel and per thread, and this browser's first look. */
export interface Marks {
  readonly seen: Readonly<Record<string, number>>;
  readonly since: number | null;
  readonly threads: Readonly<Record<string, number>>;
}

/** What storage or a tab hands over: any field may be missing or not a number. */
export interface RawMarks {
  readonly seen?: unknown;
  readonly since?: unknown;
  readonly threads?: unknown;
}

const number = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

/** What `Object.entries` reads of a value: an object's own keys; anything else has none that count. */
const objectOf = (v: unknown): object =>
  typeof v === "object" && v !== null ? v : {};

function maxPerKey(a: unknown, b: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const src of [objectOf(a), objectOf(b)]) {
    for (const [k, v] of Object.entries(src)) {
      const n = number(v);
      if (n === null) continue;
      const kept = out[k];
      out[k] = kept === undefined ? n : Math.max(kept, n);
    }
  }
  return out;
}

/** `stored` (what is in storage now, or null) and `mine` ({seen, since, threads}) -> the marks to keep. */
export function mergeMarks(
  stored: RawMarks | null | undefined,
  mine: RawMarks | null | undefined,
): Marks {
  const a = number(stored && stored.since);
  const b = number(mine && mine.since);
  return {
    seen: maxPerKey(stored && stored.seen, mine && mine.seen),
    since: a === null ? b : b === null ? a : Math.min(a, b),
    threads: maxPerKey(stored && stored.threads, mine && mine.threads),
  };
}
