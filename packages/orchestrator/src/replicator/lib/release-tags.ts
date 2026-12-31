// What a release tag is and which of two is higher (semver 2.0.0 section 11), for the release notes: the
// previous release of a tag is the highest one below it. The same two functions as the source's own
// release script, which a test of the source holds equal; this copy is here so the replicator carries no
// file of the source's own pipeline. Plain Node, no dependency.

const RELEASE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export interface ReleaseVersion {
  major: number;
  minor: number;
  patch: number;
  /** The identifiers of a pre-release, or null for a final release. */
  pre: string[] | null;
}

/** The version a release tag names, or null when the text is not one. */
export function parse(tag: string): ReleaseVersion | null {
  const m = RELEASE.exec(tag);
  if (!m) return null;
  const pre = m[4] === undefined ? null : m[4].split(".");
  if (pre && pre.some((id) => id === "" || /^0\d+$/.test(id))) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre,
  };
}

/** semver 2.0.0 §11 precedence. Negative when a < b. */
export function compare(a: ReleaseVersion, b: ReleaseVersion): number {
  for (const k of ["major", "minor", "patch"] as const) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  // A version WITHOUT a pre-release is higher than the same core with one.
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const n = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < n; i++) {
    const x = a.pre[i]!;
    const y = b.pre[i]!;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (xn !== yn) {
      // Numeric identifiers sort BELOW alphanumeric ones.
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return a.pre.length - b.pre.length;
}

/** The highest release among `tags` that `keep` allows, or null. `keep` is asked only of a tag higher than the best so far. */
export function highestRelease(
  tags: readonly string[],
  keep: (version: ReleaseVersion, tag: string) => boolean,
): string | null {
  let best: { tag: string; version: ReleaseVersion } | null = null;
  for (const tag of tags) {
    const version = parse(tag);
    if (!version || (best && compare(version, best.version) <= 0)) continue;
    if (keep(version, tag)) best = { tag, version };
  }
  return best?.tag ?? null;
}
