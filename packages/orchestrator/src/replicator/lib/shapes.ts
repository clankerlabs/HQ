// The shapes of text a public copy does not carry: a ticket id, a decision dated and credited to a person,
// and the story of how something once broke. A comment or a page says what is true and why; the history
// stays in git. One rule each, written here once: the gate reads these, and so does whoever cleans a file.
//
// A line that matches any pattern of a shape is one finding. A
// false positive in a legitimate place is fixed by rewording that place, or by one per-file, per-rule entry
// in the export manifest's `gate.allow` with its reason, never by loosening a pattern for every file.
// Plain Node, no dependency.

const ISO = String.raw`\d{4}-\d{2}-\d{2}`;

export interface Shape {
  id: string;
  rule: string;
  patterns: readonly RegExp[];
  /** Read in source files only, never in a page. */
  codePatterns?: readonly RegExp[];
  /** A line that is never one, whatever it matches. */
  skipLine?: RegExp;
}

export const SHAPES: readonly Shape[] = [
  {
    id: "plan-id",
    rule: "a plan or review id, where the text should say what is true",
    patterns: [
      // A plan id: a T and three digits.
      /\bT[0-9]{3}\b/,
      // A decision of the plan, named by its number.
      /\bplan\s+D[0-9]{1,3}\b/,
      // A finding of the closed review, in brackets or after the word that names it.
      /[([]\s*[EGI][0-9]{1,2}\s*[)\]]/,
      /\b(?:finding|findings|review|fix(?:es)?|closes|closed|per)\s+[EGI][0-9]{1,2}\b/i,
      /\b[EGI][0-9]{1,2}\s+(?:to|through|and)\s+[EGI][0-9]{1,2}\b/,
    ],
  },
  {
    id: "dated-owner-note",
    rule: "a decision dated and credited to the owner or a user",
    patterns: [
      new RegExp(String.raw`\b(?:owner|user)\b\s*[:,]?\s*\(?${ISO}`, "i"),
      // A bare date in brackets that credits a decision. A release heading is a date of a release, not one.
      new RegExp(String.raw`\(\s*${ISO}\s*\)`),
    ],
    // A heading of a changelog or of release notes names the day of a release.
    skipLine: new RegExp(
      String.raw`^\s*#{1,6}\s+\S*\d+\.\d+[^()\n]*\(\s*${ISO}\s*\)\s*$`,
    ),
  },
  {
    id: "incident-narration",
    rule: "the story of how something once broke",
    patterns: [
      /\b(?:it|we|they|this|that|which|there|who)\s+used to\b/i,
      /\buntil we\b/i,
      /\bit shipped that way\b/i,
      /\bthe incident\b/i,
      /\blast time\b(?!\s*(?:zone|stamp|of day))/i,
      /\bused to (?:be|have)\b/i,
      /\bregression of\b/i,
      // What a shared thing once did to everyone, and the bill that took a team down.
      /\bwould take (?:every|all|down)\b/i,
      /\bspent\b[^.\n]{0,24}\ballowance\b/i,
      /\b(?:makes?|made|would make)\s+(?:one|a)\b[^.\n]{0,60}\b(?:visible in all|everyone's)\b/i,
      /\bpost-?mortem\b/i,
      // A day it happened, in prose or in a comment (a date inside a quote is data, not a comment).
      new RegExp(
        String.raw`\b(?:on|since|until|before|after|from|as of)\s+${ISO}`,
        "i",
      ),
    ],
    // A comment of a source file that names a day (a date inside a quote is data, not a comment). A page
    // is not a comment: its `#` is a heading.
    codePatterns: [
      new RegExp(
        String.raw`^\s*(?:\/\/|\/?\*+|#|--)(?:(?!["'\x60]).)*\b${ISO}\b`,
      ),
    ],
  },
];

/**
 * The lines of a text that match a shape: [{ shape, line }] (1-based). A page (`markdown`) has no
 * comments, so the comment patterns do not read it.
 */
export function findShapes(
  text: string,
  { markdown = false }: { markdown?: boolean } = {},
): { shape: Shape; line: number }[] {
  const found: { shape: Shape; line: number }[] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (line.length > 4000) continue;
    for (const s of SHAPES) {
      if (s.skipLine?.test(line)) continue;
      if (
        s.patterns.some((re) => re.test(line)) ||
        (!markdown && s.codePatterns?.some((re) => re.test(line)))
      )
        found.push({ shape: s, line: i + 1 });
    }
  }
  return found;
}
