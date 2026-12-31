import * as fs from "node:fs";
import * as path from "node:path";

/** This repository's folder. */
export const ROOT = path.resolve(import.meta.dirname, "..", "..");

/** The text of one of its files. */
export const read = (rel: string): string =>
  fs.readFileSync(path.join(ROOT, rel), "utf8");

/** The Dockerfile without its comment lines. */
export const withoutComments = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

export function actionFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...actionFiles(p));
    else if (entry.name === "action.yml" || entry.name === "action.yaml")
      out.push(p);
  }
  return out;
}
