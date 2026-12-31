import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// The page carries one style, the theme contract's bootstrap (a classic script that only reads the
// theme key) and the module script that seals.
export const inlineOf = (
  html: string,
  tag: "script" | "style" | "bootstrap",
): string => {
  const wanted = tag === "bootstrap" ? "script" : tag;
  const found = [
    ...html.matchAll(
      new RegExp(`<${wanted}\\b([^>]*)>([\\s\\S]*?)</${wanted}>`, "g"),
    ),
  ].filter(
    (m) =>
      wanted !== "script" || /type="module"/.test(m[1]!) === (tag === "script"),
  );
  assert.equal(found.length, 1);
  return found[0]![2]!;
};

export const hashOf = (text: string) =>
  `sha256-${createHash("sha256").update(text).digest("base64")}`;
