// The lines a unified patch shows, by file and side: what a comment on a review may be anchored to.

/** From a line to a line, both included. */
type LineRange = readonly [first: number, last: number];
export type Side = "old" | "new";
export type PatchLines = ReadonlyMap<
  string,
  Readonly<Record<Side, readonly LineRange[]>>
>;

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** A path as `--- a/x` or `+++ b/x` writes it: without its prefix, its timestamp and its quotes; null for /dev/null. */
function pathOf(text: string): string | null {
  const [name = ""] = text.split("\t");
  const path =
    name.length > 1 && name.startsWith('"') && name.endsWith('"')
      ? name.slice(1, -1)
      : name;
  return path === "/dev/null" ? null : path.replace(/^[ab]\//, "");
}

/** A hunk's body is consumed by its counts, so a removed line that reads `-- x` is never taken for a file header. */
export function patchLines(patch: string): PatchLines {
  const files = new Map<string, Record<Side, LineRange[]>>();
  let oldPath: string | null = null;
  let current: Record<Side, LineRange[]> | null = null;
  const left = { old: 0, new: 0 };
  for (const line of patch.split(/\r?\n/)) {
    if (left.old > 0 || left.new > 0) {
      if (line.startsWith("\\")) continue;
      if (!line.startsWith("+")) left.old -= 1;
      if (!line.startsWith("-")) left.new -= 1;
    } else if (line.startsWith("diff ")) {
      oldPath = null;
      current = null;
    } else if (line.startsWith("--- ")) {
      oldPath = pathOf(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      const path = pathOf(line.slice(4)) ?? oldPath;
      if (!path) continue;
      current = files.get(path) ?? { old: [], new: [] };
      files.set(path, current);
    } else {
      const hunk = HUNK_RE.exec(line);
      if (!hunk || !current) continue;
      const [, oldStart, oldCount = "1", newStart, newCount = "1"] = hunk;
      left.old = Number(oldCount);
      left.new = Number(newCount);
      if (left.old > 0)
        current.old.push([Number(oldStart), Number(oldStart) + left.old - 1]);
      if (left.new > 0)
        current.new.push([Number(newStart), Number(newStart) + left.new - 1]);
    }
  }
  return files;
}

export const showsLine = (
  lines: PatchLines,
  path: string,
  side: Side,
  line: number,
): boolean =>
  (lines.get(path)?.[side] ?? []).some(
    ([first, last]) => line >= first && line <= last,
  );
