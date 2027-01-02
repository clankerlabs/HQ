// apps/client/e2e/agent-check.e2e.ts -- a person who reads no code decides on a teammate's change, against a real gateway and a real
// runner with the fake coding agent: bob's agent checks the change for him and says what it would do, and only his press does it.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { id, openAs } from "./steps.ts";

const SAID =
  "Orders over 50 euros now ship free, and the cart says so. I ran the shop's checks and they pass. An order of exactly 50 euros still pays for shipping.";
const WORDS = "Ship an order of exactly 50 euros free too.";
const PATCH = [
  "diff --git a/src/cart.js b/src/cart.js",
  "--- a/src/cart.js",
  "+++ b/src/cart.js",
  "@@ -1,2 +1,2 @@",
  " export const shipping = (total) =>",
  "-  5;",
  "+  total > 50 ? 0 : 5;",
  "",
].join("\n");
let h: Harness;
let browser: Browser;

before(async () => {
  process.env.FAKE_ACP_SAY = `${SAID}\n\n\`\`\`verdict\n${JSON.stringify({ decision: "changes_requested", words: WORDS })}\n\`\`\``;
  process.env.FAKE_ACP_SAY_BY = "4";
  h = await startHarness();
  await h.startAgent("bob.pod", { mode: "say", repo: "web" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
  delete process.env.FAKE_ACP_SAY_BY;
});

test("my agent checks a teammate's change: it says what it would do in place, its words are mine to change, and only my press decides", async () => {
  const made = await h.as("ada")("POST", "/reviews", {
    repo: "web",
    title: "Free shipping on big orders",
    summary:
      "Customers who spend more than 50 euros pay no shipping. The cart says so before they pay.",
    base: "main",
    head: "a".repeat(40),
    patch: PATCH,
    files: [{ path: "src/cart.js", status: "M", added: 1, removed: 1 }],
    reviewers: ["bob"],
  });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const { page } = await openAs(browser, h, "bob", {
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  });
  const decisions = async () =>
    (await h.as("bob")("GET", `/reviews/${made.data.id}`)).data.decisions;

  await page.goto(`${h.appUrl}/reviews/${made.data.id}`);
  await page.locator(id("agent-check")).waitFor({ timeout: 20000 });
  await shotOnPhone(page, "review-words");
  await page.locator(id("agent-check")).tap();
  const answer = page.locator(id("agent-check-answer"));
  await answer
    .and(page.locator('[data-state="ready"]'))
    .waitFor({ timeout: 30000 });
  assert.equal(await page.locator(id("agent-check-text")).innerText(), SAID);
  assert.match(
    await page.locator(id("agent-check-suggests")).innerText(),
    /would ask for changes/,
  );
  assert.deepEqual(await decisions(), [], "the agent decided nothing");
  await shotOnPhone(page, "review-agent-checked");

  // Its conversation is a tap away to ask more, with no block in it, and leads back; Home does not list it.
  await page.locator(id("agent-check-more")).tap();
  await page.locator(id("run-body")).filter({ hasText: SAID }).waitFor();
  assert.equal(await page.getByText("verdict", { exact: true }).count(), 0);
  await page.locator(id("to-review")).tap();
  await answer.waitFor();

  await page.locator(id("review-decide-changes_requested")).tap();
  const note = page.locator(id("review-note"));
  assert.equal(await note.inputValue(), WORDS);
  await shotOnPhone(page, "review-ask");
  await note.fill(`${WORDS} Thanks!`);
  await page.locator(id("review-ask-send")).tap();
  await page
    .locator(id("review-person-bob"))
    .filter({ hasText: "Thanks!" })
    .waitFor({ timeout: 15000 });
  assert.deepEqual(await decisions(), [
    { login: "bob", decision: "changes_requested", note: `${WORDS} Thanks!` },
  ]);
  await shotOnPhone(page, "review-asked");

  await page.goto(h.appUrl);
  await page.locator(id("home")).waitFor();
  assert.equal(await page.getByText("Check a change for me").count(), 0);
});
