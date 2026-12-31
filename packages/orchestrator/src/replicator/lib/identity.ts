// Rewrites this repository's identity to the public copy's, in every exported text file. The source
// identity is the values of its replica.json; the target is the values the exporter renders for the
// owner. Longer strings go first, so a URL is never half-rewritten by a shorter one inside it.
import { escapeRegExp } from "./values.ts";
import type { Replica } from "./config.ts";
import { isText } from "./text.ts";

/**
 * `[from, to]` (the text wherever it is), `[from, to, "word"]` (only where it is not part of a longer word:
 * no letter or digit before it, no lower-case letter or digit after it) or `[from, to, "camel"]` (the same,
 * but a lower-case letter may come before it).
 */
export type RewritePair = readonly [
  from: string,
  to: string,
  bound?: "word" | "camel",
];

const lower = (v: string | undefined) => v?.toLowerCase();

/** The ordered pairs for a source replica and a target one. */
export function identityPairs(source: Replica, target: Replica): RewritePair[] {
  const pairs: [string | undefined, string | undefined][] = [
    [source.docsUrl, target.docsUrl],
    [source.schemaBase, target.schemaBase],
    [source.defaultApiOrigin, target.defaultApiOrigin],
    [source.engineRepository, target.engineRepository],
    [lower(source.engineRepository), lower(target.engineRepository)],
    [source.imageNamespace, target.imageNamespace],
    [lower(source.imageNamespace), lower(target.imageNamespace)],
    // The owner's display name, so a copy of a copy names its own owner and not the one before it. A name
    // this short is a word of the text more often than a name, so it is not rewritten.
    [
      (source.ownerName ?? "").length >= 5 ? source.ownerName : undefined,
      target.ownerName,
    ],
  ];
  const byFrom = new Map<string, string>();
  for (const [from, to] of pairs)
    if (from && to && !byFrom.has(from)) byFrom.set(from, to);
  return [...byFrom].sort((a, b) => b[0].length - a[0].length);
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
export function ownerPairs(source: Replica, target: Replica): RewritePair[] {
  const owner = (replica: Replica) =>
    /^([^/]+)\//.exec(replica.engineRepository ?? "")?.[1];
  const from = owner(source);
  const to = owner(target);
  if (!from || !to || from === to || from.length < 4) return [];
  const capital = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
  // The capitalised form also starts a word of a camel-case name (`getOwnerSpec`), so a lower-case letter may
  // come before it; the others start at a boundary.
  const pairs: RewritePair[] = [
    [from, to, "word"],
    [from.toLowerCase(), to.toLowerCase(), "word"],
    [capital(from.toLowerCase()), capital(to.toLowerCase()), "camel"],
  ];
  return pairs.filter(
    ([text], i) => pairs.findIndex((p) => p[0] === text) === i,
  );
}

/** Rewrites every occurrence, and counts them. Input that is not text is returned untouched. */
export function rewriteBuffer(
  buf: Buffer,
  pairs: readonly RewritePair[],
): { buf: Buffer; count: number } {
  if (!isText(buf)) return { buf, count: 0 };
  let text = buf.toString("utf8");
  let count = 0;
  for (const [from, to, bound] of pairs) {
    if (!text.includes(from)) continue;
    if (bound) {
      const before = bound === "camel" ? "(?<![A-Z0-9])" : "(?<![A-Za-z0-9])";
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
