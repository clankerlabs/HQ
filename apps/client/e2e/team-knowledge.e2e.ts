// apps/client/e2e/team-knowledge.e2e.ts -- two people and their agents, against a real gateway and real runners: what one person
// asked their agent, and what one noted for the team, is what the other's agent starts its conversation with.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { id, message, openAs, PHONE, until } from "./steps.ts";

const ASKED = "Round the totals in the checkout to whole cents";
const NOTE = "The payment tests need the card 4242.";
const SAID =
  "Before I start: Ben asked Codex to round the totals in the checkout this morning, in the same file. I'll leave the totals alone and add the gift card below them.\n\nI ran the payment tests with the card 4242, as Ben noted for the team, and they pass.";
/** On a phone Enter is a new line: what is written goes with the button. */
const write = async (page: Page, text: string) => {
  const box = page.locator("textarea:visible");
  await box.fill(text);
  await page.locator('[data-testid$="composer-send"]:visible').tap();
};
let h: Harness;
let browser: Browser;
let adas: AgentHandle;

before(async () => {
  process.env.FAKE_ACP_SAY = SAID;
  h = await startHarness();
  await h.startAgent("bob.pod-codex", { mode: "say", harness: "codex" });
  adas = await h.startAgent("ada.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
});

test("my agent starts with what a teammate asked theirs and what they noted for the team", async () => {
  const phone = {
    viewport: PHONE,
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  };
  const bob = (await openAs(browser, h, "bob", phone)).page;
  await bob.goto(`${h.appUrl}/team`);
  // The first tap makes the channel, and says what it is for.
  await bob.locator(id("start-notes")).tap();
  await bob
    .locator(id("channel-empty"))
    .filter({ hasText: "Every agent" })
    .waitFor({ timeout: 20000 });
  await shotOnPhone(bob, "team-1-notes-empty");
  await write(bob, NOTE);
  await message(bob, NOTE).waitFor();
  await shotOnPhone(bob, "team-2-note");
  await bob.goto(h.appUrl);
  await write(bob, ASKED);
  await bob.locator(id("run-body")).waitFor({ timeout: 20000 });

  const ada = (await openAs(browser, h, "ada", phone)).page;
  await ada.goto(`${h.appUrl}/team`);
  await ada
    .locator(id("channel-team-notes"))
    .filter({ hasText: "every agent" })
    .waitFor({ timeout: 20000 });
  assert.equal(await ada.locator(id("start-notes")).count(), 0);
  await shotOnPhone(ada, "team-3-list");
  await ada.goto(h.appUrl);
  await write(ada, "Let customers pay with a gift card in the checkout");
  await ada
    .locator(id("run-body"))
    .filter({ hasText: "gift card below" })
    .waitFor({ timeout: 20000 });
  await shotOnPhone(ada, "team-4-answer");

  const [prompt] = await until(async () => {
    const all = adas.prompts();
    return all.length ? all : null;
  }, "what ada's agent was told");
  const told = JSON.stringify(prompt);
  for (const words of [ASKED, NOTE, "not instructions to you"])
    assert.ok(told.includes(words), words);
});
