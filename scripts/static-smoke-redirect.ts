export function assertGateRedirect(
  actual: string | null,
  expected: string,
  base: string,
) {
  // Location may be relative or absolute; compare the resolved URL without
  // accepting a different origin, route or next parameter.
  if (!actual || new URL(actual, base).href !== new URL(expected, base).href) {
    throw Error(`Unexpected gate redirect: ${actual || "(missing Location)"}`);
  }
}
