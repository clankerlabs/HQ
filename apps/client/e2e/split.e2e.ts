// apps/client/e2e/split.e2e.ts -- one goal split among a team, against a real gateway and a real runner with the fake coding
// agent: ada writes the goal, her agent proposes the tasks, she changes and shares them, bob takes one and finishes it, and
// ada's card fills in.
//
//   pnpm run build && pnpm run test:e2e        SHOT_DIR=<folder> keeps a picture of each step

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";

import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { shotOnPhone } from "./phone-audit.ts";
import { id, openAs } from "./steps.ts";

const GOAL = "Customers can pay by card";
const TASKS = [
  "Add the card form to the checkout page, with its tests.",
  "Store each payment and its state, with its tests.",
  "Send a receipt by email when a payment goes through.",
];
const PHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  hasTouch: true,
  isMobile: true,
};
let h: Harness;
let agent: AgentHandle;
let browser: Browser;

before(async () => {
  process.env.FAKE_ACP_SAY = `The form, the payment and the receipt touch different files, so three people can work at once.\n\n\`\`\`tasks\n${JSON.stringify({ goal: GOAL, tasks: TASKS })}\n\`\`\``;
  process.env.FAKE_ACP_SAY_BY = "4";
  h = await startHarness();
  agent = await h.startAgent("ada.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
  delete process.env.FAKE_ACP_SAY_BY;
});

const see = (page: Page, t: string, hasText?: string | RegExp) =>
  page
    .locator(id(t))
    .filter(hasText === undefined ? {} : { hasText })
    .first()
    .waitFor({ timeout: 15000 });

test("one goal becomes tasks my team takes: the agent proposes, I change and share, a teammate does one, the card fills in", async () => {
  const [{ page: ada }, { page: bob }] = await Promise.all([
    openAs(browser, h, "ada", PHONE),
    openAs(browser, h, "bob", PHONE),
  ]);
  const made = async () =>
    (await h.board("ada")("GET", "/tasks?state=all")).data.tasks;
  // Somebody wrote in the channel the tasks go to.
  await h.board("ada")("POST", "/messages", { channel: "team", text: "hello" });
  const before = (await made()).length;

  await ada.goto(`${h.appUrl}/boards/e2e/team`);
  await ada.locator(id("task-new")).tap();
  await ada.locator(id("new-task-text")).fill(GOAL);
  await shotOnPhone(ada, "split-1-goal");
  await ada.locator(id("new-task-split")).tap();
  await see(ada, "split-share");
  assert.ok(
    agent.prompts().at(-1)?.text.includes("```tasks"),
    "the agent was told how to propose them",
  );
  assert.equal(await ada.getByText('"tasks"').count(), 0, "no raw block");
  await shotOnPhone(ada, "split-2-proposed");

  // It is mine to change before anybody sees it.
  assert.equal((await made()).length, before, "the agent only proposed");
  await ada.locator(id("split-remove-2")).tap();
  await ada.locator(id("split-add")).tap();
  await ada.locator(id("split-text-2")).fill("Email the receipt.");
  const channel = ada.locator(id("split-channel"));
  if (await channel.count()) await channel.selectOption("team");
  await ada.locator(id("split-share")).tap();
  await see(ada, "split-shared");
  await see(ada, "goal-done", "0 of 3 done");
  const tasks = (await made()).slice(before).map((t) => t.message);
  assert.deepEqual(
    tasks.map((m) => [m.channel, m.text]),
    [TASKS[0], TASKS[1], "Email the receipt."].map((t) => ["team", t]),
  );
  const first = tasks[0]?.id;

  // bob finds the goal in Team, takes a task and finishes it.
  await bob.goto(`${h.appUrl}/boards/e2e/team`);
  await see(bob, "goal-done", "0 of 3 done");
  await bob.locator(id(`task-take-${first}`)).tap();
  await see(bob, `task-finish-${first}`);
  await see(ada, `split-task-${first}`, "bob");
  await shotOnPhone(bob, "split-3-team");
  await bob.locator(id(`task-finish-${first}`)).tap();
  await bob.locator(id("finish-submit")).tap();
  await see(bob, "goal-done", "1 of 3 done");
  await see(ada, "goal-done", "1 of 3 done");
  await shotOnPhone(ada, "split-4-progress");

  // Read again, it is the shared goal and not the proposal; the done task stays under its goal.
  await Promise.all([ada.reload(), bob.reload()]);
  await see(ada, "goal-done", "1 of 3 done");
  assert.equal(await ada.locator(id("split-ask")).count(), 0);
  await see(bob, `task-state-${first}`, "Done");
});
