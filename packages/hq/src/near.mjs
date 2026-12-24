// The verb a mistyped word was meant to be: the nearest of the known ones, when it is near enough.

/** How many single-letter changes (a letter more, less, other, or two swapped) turn `a` into `b`. */
function distance(a, b) {
  const rows = [Array.from({ length: b.length + 1 }, (_, i) => i)];
  for (let i = 1; i <= a.length; i += 1) {
    rows[i] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const same = a[i - 1] === b[j - 1] ? 0 : 1;
      rows[i][j] = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + same,
        i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]
          ? rows[i - 2][j - 2] + 1
          : Infinity,
      );
    }
  }
  return rows[a.length][b.length];
}

/** The one of `known` nearest to `word`: at most one change for a short word, two for a longer one. */
export function suggestion(word, known) {
  if (known.includes(word)) return null;
  const near = known
    .map((k) => [distance(word, k), k])
    .sort((x, y) => x[0] - y[0])[0];
  return near && near[0] <= (word.length < 5 ? 1 : 2) ? near[1] : null;
}
