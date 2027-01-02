// apps/client/e2e/address.e2e.ts -- an agent needs a site its computer does not let it reach: it asks in its answer, one tap of
// its owner's allows it for an hour and the agent goes on; the owner sees it with their agent and can stop it. A real runner
// with the scripted agent, and `/addresses` answered here (a person's own sign-in only, which this gateway runs without):
// the gateway's side is apps/gateway/test/connect.test.ts, and the computer's packages/orchestrator/test/pod-connections.test.ts.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { id, message, openAs, PHONE, until } from "./steps.ts";

const HOST = "api.stripe.com";
const SAID = `The checkout takes cards now, and its own tests pass. I could not run the payment tests: they talk to Stripe, and this computer may not reach it.

\`\`\`address
{"host": "${HOST}", "why": "To run the payment tests against Stripe's test mode."}
\`\`\``;
let h: Harness;
let browser: Browser;
let agent: AgentHandle;

before(async () => {
  process.env.FAKE_ACP_SAY = SAID;
  h = await startHarness();
  agent = await h.startAgent("ada.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
});

test("an agent asks for a site, its owner allows it for an hour, and stops it again", async () => {
  const { page } = await openAs(browser, h, "ada", {
    viewport: PHONE,
    deviceScaleFactor: 2,
    hasTouch: true,
    isMobile: true,
  });
  let addresses: { host: string; until: number }[] = [];
  await page.route("**/addresses{,/*}", async (route) => {
    const method = route.request().method();
    if (method === "POST")
      addresses = [
        { ...route.request().postDataJSON(), until: Date.now() + 3600_000 },
      ];
    if (method === "DELETE") addresses = [];
    await route.fulfill({ json: { may: true, addresses } });
  });
  await page.goto(h.appUrl);
  await page
    .locator("textarea:visible")
    .fill("Let customers pay by card, and run the payment tests");
  await page.locator('[data-testid$="composer-send"]:visible').tap();
  const card = page.locator(id("address-ask")).first();
  await card.filter({ hasText: `wants to reach ${HOST}` }).waitFor({
    timeout: 20000,
  });
  assert.equal(
    await page.locator(id("run-body")).filter({ hasText: '"host"' }).count(),
    0,
  );
  await shotOnPhone(page, "address-1-ask");
  await page.locator(id("address-ask-allow")).tap();
  await message(page, `You can reach ${HOST} for an hour`).waitFor();
  await card.filter({ hasText: `${HOST} is allowed until` }).waitFor();
  await until(
    async () => agent.prompts().length > 1 || null,
    "the agent told that it may go on",
  );
  // Asked for it again while it is open, it is only told to go on.
  await page.locator(id("address-ask-go-on")).waitFor();
  await shotOnPhone(page, "address-2-allowed");

  await page.goto(`${h.appUrl}/you/agent`);
  const sites = page.locator(id("allowed-sites"));
  await sites.filter({ hasText: HOST }).waitFor({ timeout: 20000 });
  await shotOnPhone(page, "address-3-stop");
  await page.locator(id(`stop-site-${HOST}`)).tap();
  await sites.waitFor({ state: "detached" });
});
