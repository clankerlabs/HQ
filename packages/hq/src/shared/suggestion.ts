// The verb a mistyped word was meant to be: the nearest of the known ones, when it is near enough.

/** How many single-letter changes (a letter more, less, other, or two swapped) turn `a` into `b`. */
function distance(a: string, b: string): number {
  let before: number[] = [];
  let last = Array.from({ length: b.length + 1 }, (_, i) => i);
  const at = (row: readonly number[], j: number) => row[j] ?? Infinity;
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const swapped = i > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1];
      row[j] = Math.min(
        at(last, j) + 1,
        at(row, j - 1) + 1,
        at(last, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1),
        swapped ? at(before, j - 2) + 1 : Infinity,
      );
    }
    before = last;
    last = row;
  }
  return at(last, b.length);
}

/** The one of `known` nearest to `word`: at most one change for a short word, two for a longer one. */
export function suggestion(
  word: string,
  known: readonly string[],
): string | null {
  const [near] = known
    .map((verb) => ({ verb, changes: distance(word, verb) }))
    .sort((x, y) => x.changes - y.changes);
  const most = word.length < 5 ? 1 : 2;
  return near && near.changes > 0 && near.changes <= most ? near.verb : null;
}
