// apps/client/e2e/team-spaces.e2e.ts -- a space for one GitHub team, against a real gateway and a stand-in GitHub: ada makes
// it for her team, bob of the team sees it with its people, eve never does, and ada opens it to everyone.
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

const PHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
};
let h: Harness;
let browser: Browser;

before(async () => {
  h = await startHarness({
    gateway: {
      users: {
        "gho-ada": { login: "ada", id: 1 },
        "gho-bob": { login: "bob", id: 2 },
        "gho-eve": { login: "eve", id: 3 },
      },
      repos: ["acme/app"],
      teams: { platform: ["ada", "bob"], design: ["eve"] },
    },
  });
  process.env.FAKE_ACP_SAY = "The build is green.";
  await h.startAgent("ada.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
});

test("a space for my team: picked when it is made, only its people are in it, and its maker changes that", async () => {
  const [{ page: ada }, { page: bob }, { page: eve }] = await Promise.all([
    openAs(browser, h, "ada", PHONE),
    openAs(browser, h, "bob", PHONE),
    openAs(browser, h, "eve", PHONE),
  ]);
  await ada.goto(h.appUrl);
  await ada.locator(id("tab-you")).tap();
  await ada.locator(id("board-switcher")).tap();
  await ada.locator(id("menu-new-board")).tap();
  await ada.locator(id("new-name")).fill("platform");
  const who = ada.locator(id("who-is-in"));
  await who.waitFor();
  assert.deepEqual(
    await who.locator("option").allInnerTexts(),
    ["Everyone here", "platform"],
    "my own teams, and nobody else's",
  );
  await who.selectOption("acme/platform");
  await shotOnPhone(ada, "team-space-1-new");
  await ada.locator(id("new-submit")).tap();

  // Bob never wrote anything: GitHub says he is in the team.
  await ada.locator(id("person-bob")).waitFor({ timeout: 15000 });
  assert.equal(await ada.locator(id("person-eve")).count(), 0);
  assert.equal(
    await ada.locator(id("who-line")).locator("span").innerText(),
    "Only the GitHub team platform is in this space.",
  );
  await shotOnPhone(ada, "team-space-2-team");

  const open = (page: typeof ada) =>
    page.goto(`${h.appUrl}/boards/platform/team`);
  await open(bob);
  await bob.locator(id("person-ada")).waitFor({ timeout: 15000 });
  assert.equal(
    await bob.locator(id("change-who")).count(),
    0,
    "its maker's only",
  );
  await open(eve);
  await eve
    .getByText("We can’t find a space named platform")
    .first()
    .waitFor({ timeout: 15000 });

  await ada.locator(id("change-who")).tap();
  await who.selectOption("");
  await shotOnPhone(ada, "team-space-3-change");
  await ada.locator(id("change-who-save")).tap();
  await ada
    .locator(id("who-line"))
    .filter({ hasText: "Everyone here is in this space." })
    .waitFor({ timeout: 15000 });
  await open(eve);
  await eve.locator(id("team")).waitFor({ timeout: 15000 });
});

test("my agent answers in another space: tagged in its channel, and in a conversation that stays there", async () => {
  const { page: ada } = await openAs(browser, h, "ada", PHONE);
  const post = async (to: string, data: object) =>
    assert.equal(
      (await ada.request.post(`${h.appUrl}${to}`, { data })).status(),
      201,
    );
  await post("/b", { name: "ops" });
  await post("/b/ops/messages", {
    channel: "deploys",
    text: "@ada/pod is the build green?",
  });
  await ada.goto(`${h.appUrl}/boards/ops/c/deploys`);
  await ada
    .locator(id("msg-body"))
    .filter({ hasText: "is the build green?" })
    .first()
    .tap();
  await ada
    .getByText("The build is green.")
    .first()
    .waitFor({ timeout: 30000 });
  await shotOnPhone(ada, "agent-in-space-1-thread");

  await ada.goto(`${h.appUrl}/boards/ops/team`);
  await ada.locator(id("new-conversation-here")).tap();
  await ada.locator(id("composer")).fill("And the tests?");
  await ada.locator(id("composer-send")).tap();
  await ada.waitForURL((u) => u.searchParams.has("thread"));
  assert.match(new URL(ada.url()).pathname, /^\/boards\/ops\/c\/agents/);
  await ada
    .getByText("The build is green.")
    .first()
    .waitFor({ timeout: 30000 });
  await ada.goto(`${h.appUrl}/boards/ops/team`);
  await ada
    .locator(id("my-conversations"))
    .getByText("And the tests?")
    .waitFor({ timeout: 15000 });
  await shotOnPhone(ada, "agent-in-space-2-team");
});
