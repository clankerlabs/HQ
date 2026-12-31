// How often an address may be used: at most `max` times in a window that starts with its first use. The window and its
// count are columns of the address's own row, read and moved in one statement, so calls that arrive together cannot all
// see room.
import { rows } from "../shared/sql.ts";

const WINDOW_MS = 60_000;

/** Takes one place in the window of the row `id`: when that window started, or null when it is full (or the row is gone). */
export function takePlace(
  sql: SqlStorage,
  table: "hooks" | "release_checks",
  id: string,
  max: number,
  now: number,
): number | null {
  const [taken] = rows<{ win_start: number }>(
    sql,
    `UPDATE ${table} SET win_start = CASE WHEN ?1 - win_start >= ${WINDOW_MS} THEN ?1 ELSE win_start END, win_count = CASE WHEN ?1 - win_start >= ${WINDOW_MS} THEN 1 ELSE win_count + 1 END
      WHERE id = ?2 AND (?1 - win_start >= ${WINDOW_MS} OR win_count < ?3) RETURNING win_start`,
    now,
    id,
    max,
  );
  return taken?.win_start ?? null;
}

/** Gives a place back, if the window is still the one it was taken in. */
export function givePlaceBack(
  sql: SqlStorage,
  table: "hooks",
  id: string,
  windowStart: number,
): void {
  rows(
    sql,
    `UPDATE ${table} SET win_count = MAX(0, win_count - 1) WHERE id = ? AND win_start = ?`,
    id,
    windowStart,
  );
}

/** Seconds until the window that started then is over. */
export const secondsLeft = (windowStart: number, now: number): number =>
  Math.max(1, Math.ceil((windowStart + WINDOW_MS - now) / 1000));
