import { readFile } from "node:fs/promises";

export const read = (file: string) =>
  readFile(new URL(`../${file}`, import.meta.url), "utf8");

/** The words a visitor reads: string literals, JSX text and the HTML head, with code and class names dropped. */
export async function visibleCopy() {
  const page = await read("src/page/hq-repo.tsx");
  const map = await read("src/page/repo-map.tsx");
  const html = await read("index.html");
  const strings = [...`${page}\n${map}`.matchAll(/"([^"\n]{12,})"/g)]
    .map((m) => m[1])
    .filter(
      (s) =>
        !/^[a-z-]+(?: [a-z-]+)*$/.test(s!) &&
        !/^(?:http|hq [a-z]|pnpm |\.\/|\.\.\/)/.test(s!),
    );
  const jsx = [...page.matchAll(/>([^<>{}\n]*[A-Za-z][^<>{}\n]*)</g)].map(
    (m) => m[1],
  );
  const meta = [
    ...html.matchAll(/content="([^"]+)"/g),
    ...html.matchAll(/<title>([^<]+)<\/title>/g),
  ].map((m) => m[1]);
  return [...strings, ...jsx, ...meta].join("\n");
}
