// The keys the gateway verifies with: GATEWAY_BROKER_SECRET, and for the length of a rotation
// GATEWAY_BROKER_SECRET_PREVIOUS (`orchestrator secrets rotate GATEWAY_BROKER_SECRET --overlap`, ended by
// `--finish`). Every signature is made under the current secret alone; every VERIFY (the pod cookie, a hook
// URL's MAC, the broker capability and its expiry proof) goes through `verifyWithAny`, so a token minted
// before the rotation keeps working until the previous key is removed, and not a moment after.
import type { Settings } from "../env.ts";

/** The shortest previous key taken: the length the engine mints (32 bytes as hex is 64 characters). */
const PREVIOUS_KEY_MIN_LENGTH = 32;
/** The most often one surface's previous-key use is written to the log, in milliseconds. */
const AUDIT_EVERY_MS = 60_000;

// What this isolate has seen of the previous key, for the log and the tests: no request's own state.
const previousUses: Record<string, number> = {};
const lastAudit: Record<string, number> = {};
let warnedShort = false;

/**
 * The keys a verification tries, in order: the secret, then the previous key when one is usable. A
 * previous key alone is no key (nothing signs under it), one equal to the secret adds nothing, an empty one is
 * an absent one, and one shorter than 32
 * characters is ignored with one warning at its first read that never holds the value.
 */
export function brokerKeys(env: Settings): string[] {
  const current = env.GATEWAY_BROKER_SECRET ?? "";
  if (!current) return [];
  const previous = env.GATEWAY_BROKER_SECRET_PREVIOUS ?? "";
  if (!previous || previous === current) return [current];
  if (previous.length < PREVIOUS_KEY_MIN_LENGTH) {
    if (!warnedShort) {
      warnedShort = true;
      console.warn(
        `GATEWAY_BROKER_SECRET_PREVIOUS is shorter than ${PREVIOUS_KEY_MIN_LENGTH} characters, so it is ignored: tokens signed under the old secret are not accepted`,
      );
    }
    return [current];
  }
  return [current, previous];
}

/**
 * Run `check(key)` (true when the token verifies under that key) for EVERY key and answer the key that
 * verified, or null. The previous key is tried even when the secret already matched, so the time a request
 * takes does not say which key it was signed under. A use that only the previous key allowed is counted
 * under `surface` and written to the log (names and counts, never a value), so an operator sees when the
 * overlap is no longer used and `--finish` is safe.
 */
export async function verifyWithAny(
  env: Settings,
  check: (key: string) => Promise<boolean>,
  surface: string,
): Promise<string | null> {
  const results: { key: string; ok: boolean }[] = [];
  for (const key of brokerKeys(env))
    results.push({ key, ok: await check(key) });
  const matched = results.findIndex((r) => r.ok);
  if (matched > 0) noteUse(surface);
  return results[matched]?.key ?? null;
}

function noteUse(surface: string) {
  previousUses[surface] = (previousUses[surface] ?? 0) + 1;
  const now = Date.now();
  if (now - (lastAudit[surface] ?? 0) < AUDIT_EVERY_MS) return;
  lastAudit[surface] = now;
  console.log(
    JSON.stringify({
      gateway: "broker-key",
      key: "previous",
      surface,
      uses: previousUses[surface],
    }),
  );
}

/** What this process has seen of the previous key: the verifications only it allowed, by surface. Counts only. */
export function keyOverlapStats() {
  return { previousUses: { ...previousUses } };
}

/** Back to nothing seen (tests). */
export function resetKeyOverlap() {
  for (const k of Object.keys(previousUses)) delete previousUses[k];
  for (const k of Object.keys(lastAudit)) delete lastAudit[k];
  warnedShort = false;
}
