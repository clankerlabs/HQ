import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

// The web kit holds no look of its own: what a brand chooses (colour, label font, case and tracking) is a
// token of the consumer's theme, so no component may spell one as a literal class.
const UI = path.resolve(__dirname, "../src/ui");
const FILES = readdirSync(UI).filter((f) => f.endsWith(".tsx"));

const LITERALS: [string, RegExp][] = [
  [
    "a literal text case (uppercase, lowercase, capitalize)",
    /["' ](?:uppercase|lowercase|capitalize)["' ]/,
  ],
  ["a literal tracking (tracking-[…])", /tracking-\[/],
  [
    "a literal colour (a hex value or a palette class; the modal scrim, black at some opacity, is the one literal)",
    /#[0-9a-fA-F]{3,8}\b|\b(?:bg|text|border|ring|fill|stroke)-(?:(?:white|black)\b(?!\/)|(?:red|green|blue|pink|zinc|gray|slate|neutral|amber|yellow|purple|violet|emerald)-\d{2,3}\b)/,
  ],
  [
    "a literal label font (font-mono on a label: use font-label)",
    /font-mono[^"]*(?:uppercase|tracking)/,
  ],
];

it("the kit has components to check", () => {
  expect(FILES.length).toBeGreaterThan(8);
});

it.each(LITERALS)("no component sets %s", (_what, pattern) => {
  const hits = FILES.filter((f) =>
    pattern.test(readFileSync(path.join(UI, f), "utf8")),
  );
  expect(hits).toEqual([]);
});
