/**
 * hq's mark: HQ in the fewest squares that still read as HQ (7 by 5), each square extruded into a
 * block, the way a pixel logo is drawn in squares. The front of every block is the letter;
 * a lit top and a shaded side give it depth. The tail of the Q is the one lime block.
 * The favicon (public/icon.svg) is the same drawing, written by scripts/icon.mjs from this grid.
 */
export const HQ_GRID = [
  "█░█░███",
  "█░█░█░█",
  "███░█░█",
  "█░█░██░",
  "█░█░░░█",
];
export const TAIL = { row: 4, col: 6 };

/** The blocks of the mark, in the order they are painted (back to front), with their three faces. */
function blocks(cell: number) {
  const depth = cell * 0.42;
  const out: { key: string; tail: boolean; front: string; top: string; side: string }[] = [];
  for (let row = HQ_GRID.length - 1; row >= 0; row -= 1) {
    for (let col = 0; col < HQ_GRID[row]!.length; col += 1) {
      if (HQ_GRID[row]![col] !== "█") continue;
      const x = col * cell;
      const y = row * cell + depth;
      out.push({
        key: `${row}-${col}`,
        tail: row === TAIL.row && col === TAIL.col,
        front: `M${x} ${y}h${cell}v${cell}h${-cell}z`,
        top: `M${x} ${y}l${depth} ${-depth}h${cell}l${-depth} ${depth}z`,
        side: `M${x + cell} ${y}l${depth} ${-depth}v${cell}l${-depth} ${depth}z`,
      });
    }
  }
  return { blocks: out, width: HQ_GRID[0]!.length * cell + depth, height: HQ_GRID.length * cell + depth };
}

export default function Wordmark({ cell = 7, label }: { cell?: number; label?: string }) {
  const { blocks: list, width, height } = blocks(cell);
  return (
    <svg className="hq-mark" width={width} height={height} viewBox={`0 0 ${width} ${height}`}
      role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {list.map(b => (
        <g key={b.key} className={b.tail ? "is-tail" : undefined}>
          <path className="hq-mark-side" d={b.side} />
          <path className="hq-mark-top" d={b.top} />
          <path className="hq-mark-front" d={b.front} />
        </g>
      ))}
    </svg>
  );
}
