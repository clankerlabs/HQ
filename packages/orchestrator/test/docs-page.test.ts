import * as fs from "node:fs";
import * as path from "node:path";
import { docsPage } from "../src/replica.js";
import { REPO_ROOT } from "./helpers/specs.js";

/** The files `hq init` and `hq setup` write name a docs page each: the address has to be one the page is at. */
describe("the address of a docs page", () => {
  const github = "https://github.com/acme/hq/blob/main/docs/";

  it("is a folder on a docs site, and the file itself where the docs are read on GitHub", () => {
    expect(docsPage("fleet", "https://example.com/docs/")).toBe(
      "https://example.com/docs/fleet/",
    );
    expect(docsPage("fleet", github)).toBe(`${github}fleet.md`);
  });

  it("is made by docsPage in every file the engine writes, for a page that exists", () => {
    const dir = path.join(REPO_ROOT, "packages/orchestrator");
    const pages: string[] = [];
    for (const f of fs.readdirSync(path.join(dir, "src")))
      if (f.endsWith(".ts"))
        for (const m of fs
          .readFileSync(path.join(dir, "src", f), "utf8")
          .matchAll(/docsPage\("([\w-]+)"\)/g))
          pages.push(m[1]!);
    expect(pages.sort()).toEqual([
      "devcontainer",
      "devcontainer",
      "fleet",
      "quickstart",
    ]);
    for (const p of pages)
      expect(fs.existsSync(path.join(REPO_ROOT, "docs", `${p}.md`))).toBe(true);
    const templates = path.join(dir, "templates/init");
    for (const f of fs.readdirSync(templates))
      if (f.endsWith(".tpl"))
        expect(fs.readFileSync(path.join(templates, f), "utf8")).not.toContain(
          "%%docsUrl%%",
        );
  });
});
