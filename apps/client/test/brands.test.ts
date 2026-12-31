// test/brands.test.ts -- every brand pack (brands/<id>/) is whole: a name, the token contract in both themes,
// and text that reads (WCAG AA, 4.5:1) on every surface it sits on.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pickBrand } from "../brands/pick.ts";

const BRANDS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "brands",
);
const PACKS = fs
  .readdirSync(BRANDS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

const COLOURS = [
  "background",
  "foreground",
  "body",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "subtle-foreground",
  "dim",
  "accent",
  "accent-foreground",
  "destructive",
  "success",
  "warning",
  "rule",
  "border",
  "input",
  "ring",
  "code",
  "sidebar",
];
const SHAPE = [
  "--label-case",
  "--label-tracking",
  "--font-sans",
  "--font-mono",
  "--font-brand",
  "--font-label",
  "--radius-md",
];

// What is read, on what it sits on.
const SURFACES = ["background", "card", "secondary", "code", "sidebar"];
const TEXT = [
  "foreground",
  "body",
  "muted-foreground",
  "subtle-foreground",
  "dim",
  "primary",
  "success",
  "warning",
  "destructive",
];
// A pack whose palette predates this check lists what it misses in `contrast-exceptions.json` (per theme, the
// exact text of each miss), so that its list can only shrink: a pair that now passes, or one that gets
// worse, fails the test.
const exceptions = (dir: string): Record<string, readonly string[]> => {
  const file = path.join(dir, "contrast-exceptions.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
};
const PAIRS = [
  ["primary-foreground", "primary"],
  ["secondary-foreground", "secondary"],
  ["accent-foreground", "accent"],
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
];

/** The custom properties a block of a theme file sets: `.dark` or the `:root` blocks. */
function tokens(css: string, selector: ":root" | ".dark"): Map<string, string> {
  const out = new Map<string, string>();
  const block = new RegExp(
    `(?:^|\\n)${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`,
    "g",
  );
  for (const m of css.matchAll(block))
    for (const d of (m[1] ?? "").matchAll(/(--[a-z-]+):\s*([^;]+);/g))
      out.set(
        d[1] as string,
        (d[2] as string).replace(/\/\*.*?\*\//g, "").trim(),
      );
  return out;
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (c: number) =>
    c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4;
  return (
    0.2126 * lin((n >> 16) & 255) +
    0.7152 * lin((n >> 8) & 255) +
    0.0722 * lin(n & 255)
  );
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
};

test("there is a pack for the app to wear", () => {
  assert.ok(PACKS.length >= 1);
});

test("pickBrand names the folder it looked in when the pack is not there", () => {
  assert.throws(
    () => pickBrand(BRANDS, "nope"),
    /brands[\\/]nope[\\/]brand\.json is missing/,
  );
  assert.throws(() => pickBrand(BRANDS, "../x"), /must name a folder/);
  assert.throws(() => pickBrand(BRANDS, undefined), /must name a folder/);
});

for (const id of PACKS) {
  const pack = pickBrand(BRANDS, id);
  const css = fs.readFileSync(path.join(pack.dir, "theme.css"), "utf8");

  test(`${id}: a name, a description and the icons the manifest names`, () => {
    assert.ok(pack.brand.name && pack.brand.description);
    assert.match(pack.brand.themeColor.dark, /^#[0-9a-f]{6}$/);
    assert.match(pack.brand.themeColor.light, /^#[0-9a-f]{6}$/);
    for (const f of ["icon.png", "apple-touch-icon.png"])
      assert.ok(fs.existsSync(path.join(pack.dir, "public", f)), f);
  });

  test(`${id}: the token contract, in both themes`, () => {
    for (const sel of [":root", ".dark"] as const) {
      const t = tokens(css, sel);
      for (const c of COLOURS)
        assert.match(t.get(`--${c}`) ?? "", /^#[0-9a-f]{6}$/, `${sel} --${c}`);
    }
    for (const s of SHAPE)
      assert.ok(css.includes(`${s}:`), `the theme sets ${s}`);
  });

  for (const sel of [":root", ".dark"] as const) {
    test(`${id} ${sel}: text reads at 4.5:1 on the surfaces it sits on`, () => {
      const t = tokens(css, sel);
      const get = (n: string) => t.get(`--${n}`) as string;
      const low: string[] = [];
      for (const fg of TEXT)
        for (const bg of SURFACES)
          if (contrast(get(fg), get(bg)) < 4.5)
            low.push(
              `${fg} on ${bg}: ${contrast(get(fg), get(bg)).toFixed(2)}`,
            );
      for (const [fg, bg] of PAIRS as [string, string][])
        if (contrast(get(fg), get(bg)) < 4.5)
          low.push(`${fg} on ${bg}: ${contrast(get(fg), get(bg)).toFixed(2)}`);
      assert.deepEqual(low, exceptions(pack.dir)[sel] ?? []);
    });
  }
}
