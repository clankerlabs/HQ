// apps/client/e2e/shared-channel.e2e.ts -- one channel shared between two companies, each with its own gateway and app: ada of
// Acme makes the link, bea of Beta adds the channel, each sees who is outside, a ticket goes across, and Stop ends it.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { id, message, openAs } from "./steps.ts";

const PHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
};
let acme: Harness;
let beta: Harness;
let browser: Browser;

before(async () => {
  acme = await startHarness({
    workspace: "acme",
    gateway: {
      users: {
        "gho-ada": { login: "ada", id: 1 },
        "gho-bob": { login: "bob", id: 2 },
      },
      repos: ["acme/app"],
      teams: { platform: ["ada"] },
      settings: { GATEWAY_DEFAULT_MANAGERS: "ada" },
    },
  });
  beta = await startHarness({
    workspace: "beta",
    gateway: {
      users: { "gho-bea": { login: "bea", id: 3 } },
      settings: { GATEWAY_DEFAULT_MANAGERS: "bea" },
    },
  });
  process.env.FAKE_ACP_SAY = "The login works again.";
  await acme.startAgent("ada.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await Promise.all([acme?.stop(), beta?.stop()]);
  delete process.env.FAKE_ACP_SAY;
});

test("one channel for another company: a link, one yes there, both sides see who is outside, a ticket, and Stop", async () => {
  const [{ page: ada }, { page: bea }] = await Promise.all([
    openAs(browser, acme, "ada", PHONE),
    openAs(browser, beta, "bea", PHONE),
  ]);
  for (const page of [ada, bea]) page.setDefaultTimeout(15000);
  const posted = await ada.request.post(`${acme.appUrl}/b/acme/messages`, {
    data: { channel: "beta-support", text: "Welcome, ask us anything here." },
  });
  assert.equal(posted.status(), 201);

  // Ada makes the link in the channel's settings.
  await ada.goto(`${acme.appUrl}/boards/acme/c/beta-support`);
  await ada.locator(id("channel-settings")).tap();
  await ada.locator(id("share-partner")).fill("Beta");
  await shotOnPhone(ada, "shared-1-settings");
  await ada.locator(id("share-make")).tap();
  const link = await ada.locator(id("share-url")).innerText();
  assert.match(link, /\/share#hqs_/);
  await shotOnPhone(ada, "shared-2-link");

  // Bea pastes it.
  await bea.goto(beta.appUrl);
  await bea.locator(id("tab-you")).tap();
  await bea.locator(id("board-switcher")).tap();
  await bea.locator(id("menu-add-shared")).tap();
  await bea.locator(id("shared-link")).fill(link);
  await shotOnPhone(bea, "shared-3-add");
  await bea.locator(id("shared-submit")).tap();
  await bea
    .locator(id("remote-line"))
    .filter({ hasText: "A channel of acme, shared with you." })
    .waitFor({ timeout: 15000 });
  assert.equal(await bea.locator(id("new-channel")).count(), 0);
  await shotOnPhone(bea, "shared-4-their-team");
  await bea.locator(id("channel-beta-support")).tap();
  await message(bea, "Welcome, ask us anything here.").waitFor();
  assert.equal(
    await bea.locator(id("channel-outside")).innerText(),
    "From acme",
  );
  await bea.locator(id("composer")).fill("Our login is broken");
  await bea.locator(id("composer-send")).tap();
  await message(bea, "Our login is broken").waitFor();
  await shotOnPhone(bea, "shared-5-their-channel");

  // At Acme: it waits on the Home of who looks after the channel, and says whose it is.
  await ada.goto(acme.appUrl);
  await ada.locator(id("need-news:beta-support")).waitFor({ timeout: 15000 });
  await shotOnPhone(ada, "shared-6-home");
  await ada.locator(id("need-news:beta-support")).tap();
  await message(ada, "Our login is broken").waitFor();
  assert.equal(
    await ada.locator(id("channel-outside")).innerText(),
    "Shared with Beta",
  );
  await message(ada, "Our login is broken").getByText("bea · Beta").waitFor();
  await shotOnPhone(ada, "shared-7-our-channel");

  // A ticket is a task in the channel. Ada gives it to her agent, which works in its own channel, and finishes it herself.
  await bea.goto(`${beta.appUrl}/boards/acme-beta-support/team`);
  await bea.locator(id("task-new")).tap();
  await bea.locator(id("new-task-text")).fill("Fix our login");
  await bea.locator(id("new-task-submit")).tap();
  const ticket = (page: typeof ada) =>
    page.locator(id("task-list")).locator("li").filter({
      hasText: "Fix our login",
    });
  await ticket(bea).waitFor();
  await shotOnPhone(bea, "shared-8-their-ticket");
  await ada.goto(`${acme.appUrl}/boards/acme/team`);
  await ticket(ada).waitFor();
  await ticket(ada).locator('[data-testid^="task-ask-"]').tap();
  await ada
    .getByText("The login works again.")
    .first()
    .waitFor({ timeout: 30000 });
  assert.match(new URL(ada.url()).pathname, /\/c\/agents\/ada\/pod$/);
  await shotOnPhone(ada, "shared-9-my-agent");
  await ada.goto(`${acme.appUrl}/boards/acme/team`);
  await ticket(ada).locator('[data-testid^="task-take-"]').tap();
  await bea.getByText("ada (acme) is on it").waitFor();
  await ticket(ada).locator('[data-testid^="task-finish-"]').tap();
  await ada.locator(id("finish-text")).fill("The login works again.");
  await ada.locator(id("finish-submit")).tap();
  await ticket(ada).waitFor({ state: "detached" });
  await bea.locator(id("tasks-done")).tap();
  await ticket(bea).getByText("The login works again.").waitFor();
  await shotOnPhone(bea, "shared-10-done");

  // Stop: it is gone there at once.
  await ada.goto(`${acme.appUrl}/boards/acme/access?of=beta-support`);
  await ada
    .locator(id("share-state"))
    .filter({ hasText: "Shared with Beta. They read and write here." })
    .waitFor();
  await ada.locator(id("share-stop")).tap();
  await shotOnPhone(ada, "shared-11-stop");
  await ada.locator(id("share-stop-yes")).tap();
  await ada.locator(id("share-form")).waitFor({ timeout: 15000 });
  await bea
    .getByText("We can’t find a space named acme-beta-support")
    .first()
    .waitFor({ timeout: 30000 });
  await shotOnPhone(bea, "shared-12-ended");
});
