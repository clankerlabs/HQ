// apps/client/e2e/page.e2e.ts -- a page an agent made, handed over with its answer and opened in the app, against a real
// gateway, a real runner with the fake coding agent, and the real worker's own headers for the page: it runs, it shows on a
// phone and on a computer, and it reaches neither the app nor another site.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { PHONE, WIDE, id, openAs } from "./steps.ts";

const ANSWER =
  "Most of the build is the tests: 6 of 9 minutes. Press a step in the page to see what it runs.";
let h: Harness;
let agent: AgentHandle;
let browser: Browser;
/** Another site, and what reached it. */
let elsewhere: http.Server;
const reached: string[] = [];

const pageAt = (site: string) => `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Build time</title>
<style>
  body { margin: 0; padding: 24px; font: 16px/1.5 system-ui, sans-serif; color: #1d2433; max-width: 720px }
  h1 { font-size: 24px; margin: 0 0 4px } p { margin: 0 0 20px; color: #5b6475 }
  button { display: block; width: 100%; text-align: left; border: 0; background: none; font: inherit; padding: 10px 0; cursor: pointer }
  .bar { display: block; height: 14px; border-radius: 7px; background: #2f6fed; margin-top: 6px }
  #what { margin-top: 20px; padding: 14px; border-radius: 10px; background: #eef3ff; color: #1d2433 }
</style>
<h1>Where the build spends its time</h1><p>Last 20 builds, in minutes</p>
<div id="steps"></div><div id="what">Press a step.</div>
<script>
  const steps = [["Tests", 6, "Every test of the three apps, one after the other."], ["Build", 2, "The web app, then the server."], ["Setup", 1, "Packages, from the cache."]];
  for (const [name, minutes, what] of steps) {
    const row = document.createElement("button");
    row.textContent = name + ", " + minutes + " min";
    const bar = document.createElement("span");
    bar.className = "bar"; bar.style.width = (minutes / 6) * 100 + "%";
    row.append(bar);
    row.onclick = () => { document.getElementById("what").textContent = what };
    document.getElementById("steps").append(row);
  }
  const tried = [];
  const attempt = (name, run) => { try { run(); tried.push(name) } catch {} };
  attempt("cookie", () => document.cookie);
  attempt("storage", () => localStorage.length);
  attempt("parent", () => parent.document.title);
  document.body.dataset.tried = tried.join();
  fetch("${site}/fetch").catch(() => {});
  new Image().src = "${site}/image";
  window.open("${site}/popup");
  if (location.search.includes("view")) setTimeout(() => { document.body.dataset.left = "tried"; location.href = "${site}/left" }, LEAVES);
</script></html>`;

before(async () => {
  elsewhere = http.createServer((req, res) => {
    reached.push(req.url ?? "");
    res.end("elsewhere");
  });
  await new Promise<void>((done) =>
    elsewhere.listen(0, "127.0.0.1", () => done()),
  );
  process.env.FAKE_ACP_SAY = `${ANSWER}\n\n\`\`\`files\n.chat-files/build-time.html\n.chat-files/leaves.html\n/etc/hosts\n\`\`\``;
  process.env.FAKE_ACP_SAY_BY = "4";
  h = await startHarness();
  agent = await h.startAgent("ada.pod", { mode: "say" });
  const site = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}`;
  const folder = path.join(agent.dir, ".chat-files");
  mkdirSync(folder, { recursive: true });
  const page = pageAt(site);
  writeFileSync(
    path.join(folder, "build-time.html"),
    page.replace("LEAVES", "2 ** 30"),
  );
  writeFileSync(path.join(folder, "leaves.html"), page.replace("LEAVES", "0"));
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  elsewhere?.close();
  delete process.env.FAKE_ACP_SAY;
  delete process.env.FAKE_ACP_SAY_BY;
});

const shot = async (page: Page, name: string) => {
  const dir = process.env.SHOT_DIR;
  if (dir) await page.screenshot({ path: path.join(dir, `${name}.png`) });
};
const openPage = async (page: Page, name: string) => {
  await page.locator(id(`file-${name}`)).click();
  await page.locator(id("page-view")).waitFor();
  return page.frameLocator(id("page-frame"));
};

test("an agent's page comes with its answer and opens in the app, where it reaches nothing", async () => {
  const [{ page: phone }, { page: wide }] = await Promise.all([
    openAs(browser, h, "ada", {
      viewport: PHONE,
      deviceScaleFactor: 2,
      hasTouch: true,
      isMobile: true,
    }),
    openAs(browser, h, "ada", { viewport: WIDE, deviceScaleFactor: 2 }),
  ]);
  await phone.goto(`${h.appUrl}/boards/e2e/c/agents/ada/pod`);
  await phone
    .locator(id("composer"))
    .fill("Where does our build spend its time?");
  await phone.locator(id("composer-send")).tap();
  await phone.locator(id("file-build-time.html")).waitFor({ timeout: 20000 });
  assert.ok(
    agent.prompts().at(-1)?.text.includes("```files"),
    "the agent was told how to hand a file over",
  );
  assert.equal(await phone.getByText("```").count(), 0, "no raw block");
  await phone.getByText("Could not attach hosts").waitFor();
  assert.equal(
    await phone.locator(id("run-cut")).count(),
    0,
    "all of it is here",
  );
  await shotOnPhone(phone, "page-1-answer");

  const onPhone = await openPage(phone, "build-time.html");
  await onPhone.getByText("Tests, 6 min").click();
  await onPhone.getByText("one after the other").waitFor();
  assert.equal(
    await onPhone.locator("body").getAttribute("data-tried"),
    "",
    "no cookie, no storage, no parent",
  );
  await shotOnPhone(phone, "page-2-open");
  await phone.locator(id("page-close")).click();

  // The same conversation on a computer; then the page that leaves for another site, which stays where it is.
  await wide.goto(phone.url());
  await wide.locator(id("file-build-time.html")).waitFor();
  await shot(wide, "page-3-answer");
  const onWide = await openPage(wide, "build-time.html");
  await onWide.getByText("Build, 2 min").click();
  await shot(wide, "page-4-open");
  const [file] = await Promise.all([
    wide.waitForEvent("download"),
    wide.locator(id("page-download")).click(),
  ]);
  assert.equal(file.suggestedFilename(), "build-time.html");
  await wide.locator(id("page-close")).click();
  await openPage(wide, "leaves.html");
  await wide.waitForTimeout(1500);
  assert.deepEqual(reached, [], "nothing in a page reaches another site");
});
