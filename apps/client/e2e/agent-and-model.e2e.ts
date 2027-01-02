// apps/client/e2e/agent-and-model.e2e.ts -- choosing who answers: any of my agents and any model it offers, in two
// or three taps, beside a pointer and on a phone. The real app, a real gateway and the scripted agents, which offer
// made-up models in the shape the real adapters do (apps/gateway/test/fake-acp.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";
import { id, openAs, until } from "./steps.ts";

let h: Harness;
let browser: Browser;
let claude: AgentHandle;
let codex: AgentHandle;

before(async () => {
  h = await startHarness();
  browser = await launchBrowser(chromium);
  process.env.FAKE_ACP_SAY = "In src/login.ts.";
  const say = { mode: "say", repo: null };
  claude = await h.startAgent("ada.pod", say);
  codex = await h.startAgent("ada.pod-codex", { ...say, harness: "codex" });
  // Somebody wrote in a channel a task can go to.
  await h.board("ada")("POST", "/messages", { channel: "team", text: "hello" });
  await h.startAgent("bob.pod", { mode: "say", repo: "web" });
  await h.startAgent("ada.pod-agy", { ...say, harness: "antigravity" });
});
after(async () => {
  await browser?.close();
  await h?.stop();
});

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
const pick = (page: Page) => page.locator(id("agent-pick"));
const model = (page: Page, name: string) =>
  page.locator(id("agent-pick-models")).getByRole("radio", { name });
const answered = async (a: AgentHandle, text: string) => {
  await until(
    async () => a.prompts().some((p) => p.text.includes(text)),
    `"${text}" to be asked`,
  );
  return a.prompts().at(-1);
};

const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
for (const [where, options, box] of [
  ["beside a pointer", { viewport: { width: 1280, height: 800 } }, "composer"],
  ["on a phone", PHONE, "home-composer"],
] as const) {
  test(`${where}: two taps change the model, three the agent and its model; what is written stays, and so does the choice`, async () => {
    const { page } = await openAs(browser, h, "ada", options);
    await page.goto(h.appUrl);
    await pick(page).getByText("Claude Code · Default").waitFor();
    await page.locator(id(box)).fill(`first ${where}`);
    // Two taps.
    await pick(page).click();
    await model(page, "Sonnet 9").click();
    await pick(page).getByText("Claude Code · Sonnet 9").waitFor();
    await page.locator(id(`${box}-send`)).click();
    assert.equal(
      (await answered(claude, `first ${where}`))?.model,
      "sonnet[1m]",
    );

    // In the conversation: its own model, and only this agent's.
    await pick(page).getByText("Sonnet 9", { exact: true }).waitFor();
    await pick(page).click();
    assert.equal(await page.locator(id("agent-pick-agents")).count(), 0);
    await model(page, "Haiku 9").click();
    await page.locator(id("thread-composer")).fill(`second ${where}`);
    await page.locator(id("thread-composer-send")).click();
    assert.equal((await answered(claude, `second ${where}`))?.model, "haiku");
    await pick(page).getByText("Haiku 9", { exact: true }).waitFor();

    // A new one is on what was chosen for new ones. Three taps to another agent and model.
    await page.goto(h.appUrl);
    await pick(page).getByText("Claude Code · Sonnet 9").waitFor();
    await page.locator(id(box)).fill(`third ${where}`);
    await pick(page).click();
    await page.locator(id("agent-pick-agents-codex")).click();
    await model(page, "9 Mini").click();
    await pick(page).getByText("Codex · 9 Mini").waitFor();
    assert.equal(
      await page.locator(id(box)).inputValue(),
      `third ${where}`,
      "what was written is still there",
    );
    await pick(page).click();
    await page.locator(id("agent-pick-effort")).selectOption("low");
    await page.keyboard.press("Escape");
    await pick(page).getByText("Codex · 9 Mini · Low").waitFor();
    await page.locator(id(`${box}-send`)).click();
    const asked = await answered(codex, `third ${where}`);
    assert.deepEqual([asked?.model, asked?.effort], ["gpt-9-mini", "low"]);

    // An agent that lists no models is chosen by closing the list on it.
    await page.goto(h.appUrl);
    await pick(page).getByText("Codex · 9 Mini · Low").waitFor();
    await pick(page).click();
    await page.locator(id("agent-pick-agents-antigravity")).click();
    await page.locator(id("agent-pick-none")).waitFor();
    await page.keyboard.press("Escape");
    await pick(page).getByText("Antigravity", { exact: true }).waitFor();

    // What the app asks an agent for me goes to the same choice, and is changed in the same way.
    await page.goto(`${h.appUrl}/boards/${h.boardName}/team`);
    await page.locator(id("task-new")).click();
    await page.locator(id("new-task-text")).fill(`a goal ${where}`);
    await pick(page).click();
    await page.locator(id("agent-pick-agents-claude")).click();
    await model(page, "Haiku 9").click();
    await pick(page).getByText("Claude Code · Haiku 9").waitFor();
    await page.locator(id("new-task-split")).click();
    assert.equal((await answered(claude, `a goal ${where}`))?.model, "haiku");

    // The same beside a check of a teammate's change.
    const made = await h.as("bob")("POST", "/reviews", {
      repo: "web",
      title: `Free shipping ${where}`,
      summary: "Orders over 50 euros ship free.",
      base: "main",
      head: "a".repeat(40),
      patch: PATCH,
      files: [{ path: "src/cart.js", status: "M", added: 1, removed: 1 }],
      reviewers: ["ada"],
    });
    assert.equal(made.status, 201, JSON.stringify(made.data));
    await page.goto(`${h.appUrl}/reviews/${made.data.id}`);
    await pick(page).getByText("Claude Code · Haiku 9").waitFor();
    await pick(page).click();
    await page.locator(id("agent-pick-agents-codex")).click();
    await model(page, "9 Mini").click();
    await pick(page).getByText("Codex · 9 Mini").waitFor();
    if (process.env.SHOT_DIR)
      await page.screenshot({
        path: `${process.env.SHOT_DIR}/review-${options.viewport.width}.png`,
      });
    await page.locator(id("agent-check")).click();
    const check = await answered(codex, `review ${made.data.id},`);
    assert.equal(check?.model, "gpt-9-mini");
    await page.locator(id("agent-check-answer")).waitFor();
    await page.context().close();
  });
}
