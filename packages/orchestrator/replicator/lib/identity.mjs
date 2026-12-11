// Rewrites this repository's identity to the public copy's, in every exported text file. The source
// identity is the values of its replica.json; the target is the values the exporter renders for the
// owner. Longer strings go first, so a URL is never half-rewritten by a shorter one inside it.

const isText = (buf) => !buf.subarray(0, 8000).includes(0);

const pick = (o, k) => (typeof o?.[k] === "string" && o[k] ? o[k] : null);
const lower = (v) => (v ? v.toLowerCase() : null);

/** The ordered pairs for a source replica and a target one (objects with the same keys). */
export function identityPairs(source, target) {
  const s = (k) => pick(source, k);
  const t = (k) => pick(target, k);
  const pairs = [
    [s("docsUrl"), t("docsUrl")],
    [s("schemaBase"), t("schemaBase")],
    [s("defaultApiOrigin"), t("defaultApiOrigin")],
    [s("engineRepository"), t("engineRepository")],
    [lower(s("engineRepository")), lower(t("engineRepository"))],
    [s("imageNamespace"), t("imageNamespace")],
    [lower(s("imageNamespace")), lower(t("imageNamespace"))],
    // The owner's display name, so a copy of a copy names its own owner and not the one before it. A name
    // this short is a word of the text more often than a name, so it is not rewritten.
    [
      (s("ownerName") ?? "").length >= 5 ? s("ownerName") : null,
      t("ownerName"),
    ],
  ];
  const seen = new Set();
  return pairs
    .filter(([from, to]) => from && to && !seen.has(from) && seen.add(from))
    .sort((a, b) => b[0].length - a[0].length);
}

/**
 * The owner's login, as pairs of its own: the account of the source's `engineRepository` becomes the
 * target's, written as it is, in lower case and with a capital. It is applied after the manifest's reviewed
 * rewrites (which word phrases that carry it, a contact address, a domain), only where the name is not
 * part of a longer word (`@owner/package`, `owner/name`, `ownerSpec`, `getOwner`, not `owners`), and only
 * for a name of 4 characters or more: a shorter login is a word of the text too often to rewrite, and the
 * gate refuses what is left of it. A copy that is itself a source needs it, because its own owner is in
 * its tree wherever the first copy's rewrites put it (the package scope, the examples, the prose, the names
 * of its helpers).
 */
export function ownerPairs(source, target) {
  const owner = (o) => {
    const repo =
      typeof o?.engineRepository === "string" ? o.engineRepository : "";
    return repo.includes("/") ? repo.split("/")[0] : null;
  };
  const from = owner(source);
  const to = owner(target);
  if (!from || !to || from === to || from.length < 4) return [];
  const capital = (v) => v.charAt(0).toUpperCase() + v.slice(1);
  const seen = new Set();
  // The capitalised form also starts a word of a camel-case name (`getOwnerSpec`), so a lower-case letter may
  // come before it; the others start at a boundary.
  return [
    [from, to, "word"],
    [from.toLowerCase(), to.toLowerCase(), "word"],
    [capital(from.toLowerCase()), capital(to.toLowerCase()), "camel"],
  ].filter(([f]) => !seen.has(f) && seen.add(f));
}

const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Rewrites every occurrence; returns { buf, count }. Non-text input is returned untouched. A pair is
 * `[from, to]` (the text wherever it is), `[from, to, "word"]` (only where it is not part of a longer
 * word: no letter or digit before it, no lower-case letter or digit after it) or `[from, to, "camel"]`
 * (the same, but a lower-case letter may come before it).
 */
export function rewriteBuffer(buf, pairs) {
  if (!isText(buf)) return { buf, count: 0 };
  let text = buf.toString("utf8");
  let count = 0;
  for (const [from, to, word] of pairs) {
    if (!text.includes(from)) continue;
    if (word) {
      const before = word === "camel" ? "(?<![A-Z0-9])" : "(?<![A-Za-z0-9])";
      const re = new RegExp(`${before}${escapeRegExp(from)}(?![a-z0-9])`, "g");
      text = text.replace(re, () => {
        count++;
        return to;
      });
    } else {
      count += text.split(from).length - 1;
      text = text.split(from).join(to);
    }
  }
  return { buf: count ? Buffer.from(text, "utf8") : buf, count };
}
