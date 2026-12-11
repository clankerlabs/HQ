/**
 * The oldest Tailscale this replica runs anywhere: the base image, a host and
 * what `doctor` and `verify` call current. From 1.106 on, two devices that both run it
 * use a hybrid post-quantum key exchange (ML-KEM-768 with X25519), so a pod, a host and
 * a developer's device on 1.106 or later protect their traffic against recording today
 * and decrypting later.
 *
 * The number is named in `images/base/tailscale.pin.json`, which the Dockerfile copies (the
 * build stops below it) and the base-image CI job reads. This constant is the same number for
 * the programs that run away from the repository (the host's Pulumi program renders the
 * first-boot script from a copy of this source, with no `images/` beside it), so it is written
 * here and `tests/tailscale-pin.test.ts` holds the two equal.
 */
export const TAILSCALE_MIN_VERSION = "1.106";

/** The numbers of a version such as `1.106.4` or `1.107.0-t1a2b3c`; undefined when it does not start with them. */
function numbers(version: string): number[] | undefined {
  const m = /^v?(\d+(?:\.\d+)*)/.exec(version.trim());
  return m ? m[1]!.split(".").map(Number) : undefined;
}

/** Is `have` the same release as `min`, or a later one? An unreadable `have` is not. */
export function tailscaleVersionAtLeast(
  have: string,
  min: string = TAILSCALE_MIN_VERSION,
): boolean {
  const a = numbers(have);
  const b = numbers(min);
  if (!a || !b) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}
