// What a release tag is and which of two is higher (semver 2.0.0 section 11), for the release notes: the
// previous release of a tag is the highest one below it. The same two functions as the source's own
// release script, which a test of the source holds equal; this copy is here so the replicator carries no
// file of the source's own pipeline. Plain Node, no dependency.

const RELEASE = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** @returns {{major:number,minor:number,patch:number,pre:string[]|null}|null} */
export function parse(tag) {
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
export function compare(a, b) {
  for (const k of ["major", "minor", "patch"]) {
    if (a[k] !== b[k]) return a[k] - b[k];
  }
  // A version WITHOUT a pre-release is higher than the same core with one.
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const n = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < n; i++) {
    const x = a.pre[i];
    const y = b.pre[i];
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
