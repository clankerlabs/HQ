/**
 * A string comparison whose time does not depend on where the strings differ, for a
 * secret or a token compared outside Node (`timingSafeEqual` is Node's). Both strings are
 * walked to the longer length; a length difference is folded into the result, never an
 * early return.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const n = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < n; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}
