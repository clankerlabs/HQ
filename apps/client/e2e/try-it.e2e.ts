// apps/client/e2e/try-it.e2e.ts -- a person runs a change before they approve it, against a real gateway and a real runner: one tap
// starts it, they open it, a teammate finds the address on the same review, and a tap stops it. The container's side
// (images/bin/factory-try, tested on its own in packages/orchestrator/test/try-change.test.ts) is played here.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "@clankerlabs/common/testing";
import { chromium } from "playwright";
import type { Browser } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { id, openAs, until } from "./steps.ts";

const PHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
};
const HEAD = "a".repeat(40);
const dir = tempDir("e2e-try-");
const file = (name: string) => path.join(dir, name);
let h: Harness;
let browser: Browser;

before(async () => {
  writeFileSync(file("web.ready"), "");
  h = await startHarness();
  await h.startAgent("ada.pod", {
    repo: "web",
    tryDir: dir,
    hostname: "dev-ada.example.test",
  });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
});

async function taken(action: string): Promise<void> {
  await until(
    async () => existsSync(file("web.request")),
    `a request to ${action}`,
  );
  assert.equal(
    JSON.parse(readFileSync(file("web.request"), "utf8")).action,
    action,
  );
  rmSync(file("web.request"));
}

test("one tap runs a change, its address is on the review for the team too, and one tap puts everything back", async () => {
  const made = await h.as("ada")("POST", "/reviews", {
    repo: "web",
    title: "Free shipping on big orders",
    summary: "Customers who spend more than 50 euros pay no shipping.",
    base: "main",
    head: HEAD,
    patch: "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-1\n+2\n",
    files: [{ path: "a", status: "M", added: 1, removed: 1 }],
    reviewers: ["ada"],
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const review: string = made.data.id;
  const stands = (state: string, about: object = {}) => {
    writeFileSync(
      file("now.json"),
      JSON.stringify({ review, repo: "web", head: HEAD, ...about }),
    );
    writeFileSync(file("state"), `${state}\n`);
  };
  const { page } = await openAs(browser, h, "ada", PHONE);
  const trial = (at: string) =>
    page.locator(`${id("trial")}[data-state="${at}"]`);

  await page.goto(`${h.appUrl}/reviews/${review}`);
  await page.locator(id("try")).waitFor({ timeout: 20000 });
  await shotOnPhone(page, "try-1-offered");
  await page.locator(id("try")).tap();
  await trial("going").waitFor();
  await taken("start");
  stands("STARTING", { step: "data" });
  await trial("going").filter({ hasText: "Copying the data" }).waitFor();
  await shotOnPhone(page, "try-2-copying");

  stands("RUNNING", { step: "app" });
  await trial("runs").waitFor({ timeout: 15000 });
  assert.equal(
    await page.locator(id("try-open")).getAttribute("href"),
    "https://dev-ada.example.test",
  );
  await shotOnPhone(page, "try-3-runs");

  // A teammate who opens the same review can look at it, and has nothing to stop.
  const bob = await openAs(browser, h, "bob", PHONE);
  await bob.page.goto(`${h.appUrl}/reviews/${review}`);
  await bob.page.locator(id("try-open")).waitFor({ timeout: 20000 });
  assert.equal(await bob.page.locator(id("try-stop")).count(), 0);
  await shotOnPhone(bob.page, "try-4-teammate");

  await page.locator(id("try-stop")).tap();
  await trial("stopping").waitFor();
  await taken("stop");
  rmSync(file("state"));
  await page.locator(id("try")).waitFor({ timeout: 15000 });

  // One that does not start says so, and why is a tap away.
  await page.locator(id("try")).tap();
  await taken("start");
  stands("FAILED", {
    text: "Error: no such shop\nthe app stopped as soon as it started",
  });
  await trial("failed").waitFor({ timeout: 15000 });
  await shotOnPhone(page, "try-5-failed");
  await page.locator(id("try-why")).tap();
  await page
    .locator(id("run-body"))
    .filter({ hasText: "no such shop" })
    .waitFor();
  await shotOnPhone(page, "try-6-why");

  await page.goto(h.appUrl);
  await page.locator(id("home")).waitFor();
  assert.equal(await page.getByText("/try").count(), 0, "Home lists none");
});
