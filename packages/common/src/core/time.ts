/**
 * ONE relative-time formatter. "JUST NOW", "5M AGO", "3H AGO", "2D AGO", then an absolute
 * `YYYY.MM.DD` past the cutover; the forward twin says "IN 10M". Lowercase on request.
 *
 * The date stamp is the DEVICE's calendar, not UTC: `toISOString().slice(0, 10)` rendered
 * an evening timestamp as tomorrow for everyone west of Greenwich.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CUTOVER_DAYS = 7;

export interface RelativeTimeOptions {
  case?: "upper" | "lower";
  /** What an empty or unreadable instant renders as. Default: the empty string. */
  fallback?: string;
  /** The current time, for a test or a frozen render. Default: `Date.now()`. */
  now?: number;
}

function localDateStamp(then: number): string {
  const d = new Date(then);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}.${p(d.getMonth() + 1)}.${p(d.getDate())}`;
}

function instant(
  iso: string | number | Date | null | undefined,
): number | null {
  if (iso === null || iso === undefined || iso === "") return null;
  const t = iso instanceof Date ? iso.getTime() : new Date(iso).getTime();
  return Number.isFinite(t) ? t : null;
}

/** A PAST instant. A future one is handed to `formatFutureTime`, never "just now". */
export function formatRelativeTime(
  iso: string | number | Date | null | undefined,
  opts: RelativeTimeOptions = {},
): string {
  const then = instant(iso);
  if (then === null) return opts.fallback ?? "";
  const now = opts.now ?? Date.now();
  const diff = now - then;
  const upper = (opts.case ?? "upper") === "upper";
  if (diff < 0) return formatFutureTime(then, opts);
  if (diff < DAY * CUTOVER_DAYS) {
    if (diff < MINUTE) return upper ? "JUST NOW" : "just now";
    if (diff < HOUR) {
      const m = Math.floor(diff / MINUTE);
      return upper ? `${m}M AGO` : `${m}m ago`;
    }
    if (diff < DAY) {
      const h = Math.floor(diff / HOUR);
      return upper ? `${h}H AGO` : `${h}h ago`;
    }
    const d = Math.floor(diff / DAY);
    return upper ? `${d}D AGO` : `${d}d ago`;
  }
  return localDateStamp(then);
}

/** A FUTURE instant: "IN 10M", "IN 3H", "IN 2D". One already past degrades to the past formatter. */
export function formatFutureTime(
  iso: string | number | Date | null | undefined,
  opts: RelativeTimeOptions = {},
): string {
  const then = instant(iso);
  if (then === null) return opts.fallback ?? "";
  const now = opts.now ?? Date.now();
  const ahead = then - now;
  const upper = (opts.case ?? "upper") === "upper";
  if (ahead <= 0) return formatRelativeTime(then, opts);
  if (ahead < DAY * CUTOVER_DAYS) {
    if (ahead < MINUTE) return upper ? "NOW" : "now";
    if (ahead < HOUR) {
      const m = Math.floor(ahead / MINUTE);
      return upper ? `IN ${m}M` : `in ${m}m`;
    }
    if (ahead < DAY) {
      const h = Math.floor(ahead / HOUR);
      return upper ? `IN ${h}H` : `in ${h}h`;
    }
    const d = Math.floor(ahead / DAY);
    return upper ? `IN ${d}D` : `in ${d}d`;
  }
  return localDateStamp(then);
}
