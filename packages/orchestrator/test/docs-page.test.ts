import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { docsPage } from "../src/replica/replica.ts";
import { REPO_ROOT } from "./helpers/specs.ts";

/** The files `hq init` and `hq setup` write name a docs page each: the address has to be one the page is at. */
describe("the address of a docs page", () => {
  const github = "https://github.com/acme/hq/blob/main/docs/";

  it("is a folder on a docs site, and the file itself where the docs are read on GitHub", () => {
    assert.equal(
      docsPage("fleet", "https://example.com/docs/"),
      "https://example.com/docs/fleet/",
    );
    assert.equal(docsPage("fleet", github), `${github}fleet.md`);
  });

  it("is made by docsPage in every file the engine writes, for a page that exists", () => {
    const dir = path.join(REPO_ROOT, "packages/orchestrator");
    const pages: string[] = [];
    for (const f of fs.readdirSync(path.join(dir, "src"), {
      recursive: true,
      encoding: "utf8",
    }))
      if (f.endsWith(".ts"))
        for (const m of fs
          .readFileSync(path.join(dir, "src", f), "utf8")
          .matchAll(/docsPage\("([\w-]+)"\)/g))
          pages.push(m[1]!);
    assert.deepEqual(pages.sort(), [
      "devcontainer",
      "devcontainer",
      "fleet",
      "quickstart",
    ]);
    for (const p of pages)
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, "docs", `${p}.md`)),
        true,
      );
    const templates = path.join(dir, "templates/init");
    for (const f of fs.readdirSync(templates))
      if (f.endsWith(".tpl"))
        assert.ok(
          !fs
            .readFileSync(path.join(templates, f), "utf8")
            .includes("%%docsUrl%%"),
        );
  });
});
