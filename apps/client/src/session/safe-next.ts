// Where the sign-in may send a person back to. Plain TypeScript with no import of the UI, so a test
// runs it as it is (test/safe-next.test.ts).
import { LOGIN_PATH } from "../copy/index.ts";

const NEXT_MAX = 2000;

/**
 * A path of THIS origin to return to after sign-in, or '/'. Anything a browser would read as another
 * address is refused: a second leading slash (`//host`), a backslash (`/\host` is `//host` to it) and the
 * control characters it strips from a URL (a tab or newline in `/<tab>/host`).
 */
export function safeNext(next?: unknown): string {
  const s = typeof next === "string" ? next : "";
  if (!s.startsWith("/") || s.startsWith("//") || s.length > NEXT_MAX)
    return "/";
  // eslint-disable-next-line no-control-regex
  if (s.includes("\\") || /[\u0000-\u001f\u007f]/.test(s)) return "/";
  if (
    s === LOGIN_PATH ||
    s.startsWith(`${LOGIN_PATH}/`) ||
    s.startsWith(`${LOGIN_PATH}?`) ||
    s.startsWith(`${LOGIN_PATH}#`)
  )
    return "/";
  return s;
}
