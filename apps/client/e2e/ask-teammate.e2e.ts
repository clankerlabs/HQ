// apps/client/e2e/ask-teammate.e2e.ts -- several agents of one person, and a teammate's conversation: the agent
// button in the message box (a draft goes with the choice), the copy of the code a conversation works in, and "Ask my
// agent" in a conversation of ada's, which bob's own agent answers and ada's never hears of; and bob tags ada, whose agent drafts
// the reply she sends. On a phone and beside a
// pointer, against a real gateway and four real runners with the fake coding agent (harness.ts).

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { id, openAs } from "./steps.ts";

import { launchBrowser, startHarness } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";

const WIDE = { viewport: { width: 1280, height: 860 } };
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
let h: Harness;
let browser: Browser;
let claude: AgentHandle;
let codex: AgentHandle;
let bobs: AgentHandle;

before(async () => {
  // What it says before the line of three dashes is not part of a reply it drafts.
  process.env.FAKE_ACP_SAY = "I read the thread.\n\n---\n\nIn src/login.ts.";
  process.env.FAKE_ACP_SAY_BY = "4";
  h = await startHarness();
  claude = await h.startAgent("ada.pod", { mode: "say", repo: "web" });
  codex = await h.startAgent("ada.pod-codex", {
    mode: "say",
    harness: "codex",
  });
  await h.startAgent("ada.pod-agy", { mode: "say", harness: "antigravity" });
  bobs = await h.startAgent("bob.pod", { mode: "say" });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
  delete process.env.FAKE_ACP_SAY_BY;
});

async function signIn(user: string, options: object): Promise<Page> {
  const { page } = await openAs(browser, h, user, options);
  await page.goto(h.appUrl);
  return page;
}

/** What the agent was asked, as it heard it. */
const heard = (a: AgentHandle): string[] => a.prompts().map((p) => p.text);

for (const [where, options, box] of [
  ["beside a pointer", WIDE, "composer"],
  ["on a phone", PHONE, "home-composer"],
] as const) {
  test(`${where}: the box says which agent it is to, changing it keeps what is written, and the last choice stays`, async () => {
    const page = await signIn("ada", options);
    const pick = page.locator(id("agent-pick"));
    await pick.waitFor();
    assert.deepEqual(await pick.locator("option").allTextContents(), [
      "Claude Code",
      "Codex",
      "Antigravity",
    ]);
    const tap = await pick.boundingBox();
    assert.ok(
      tap && (where !== "on a phone" || tap.height >= 44),
      `a phone's button is 44 px high, not ${tap?.height}`,
    );
    const said = `add a test ${where}`;
    await page.locator(id(box)).fill(said);
    await pick.selectOption({ label: "Codex" });
    assert.equal(await page.locator(id(box)).inputValue(), said);
    await page.locator(id(`${box}-send`)).click();
    await page
      .locator(id("conversation"))
      .getByText("In src/login.ts.")
      .waitFor();
    assert.ok(
      heard(codex).some((t) => t.includes(said)),
      "Codex was asked",
    );
    assert.ok(
      !heard(claude).some((t) => t.includes(said)),
      "Claude Code was not",
    );
    await page.goto(h.appUrl);
    await pick.waitFor();
    assert.equal(
      await pick.evaluate(
        (s: HTMLSelectElement) => s.selectedOptions[0]?.textContent,
      ),
      "Codex",
    );
    await pick.selectOption({ label: "Claude Code" });
    await page.context().close();
  });
}

for (const [where, options] of [
  ["beside a pointer", WIDE],
  ["on a phone", PHONE],
] as const) {
  test(`${where}: from ada's conversation bob asks his own agent, and ada's hears nothing of it`, async () => {
    const [ada, bob] = await Promise.all([
      signIn("ada", options),
      signIn("bob", options),
    ]);
    const shot = async (page: Page, name: string) =>
      void (
        process.env.SHOT_DIR &&
        (await page.screenshot({
          path: `${process.env.SHOT_DIR}/${name}-${where.replaceAll(" ", "-")}.png`,
        }))
      );
    const first = `where is the login code? (${where})`;
    const box = where === "on a phone" ? "home-composer" : "composer";
    await ada.locator(id("agent-pick")).selectOption({ label: "Claude Code" });
    await ada.locator(id(box)).fill(first);
    await ada.locator(id(`${box}-send`)).click();
    await ada
      .locator(id("conversation"))
      .getByText("In src/login.ts.")
      .waitFor();
    assert.equal(
      await ada.locator(id("ask-mine")).count(),
      0,
      "not in a conversation of my own",
    );
    const thread = new URL(ada.url()).searchParams.get("thread") ?? "";

    await bob.goto(`${h.appUrl}/team/ada`);
    assert.equal(
      await bob.locator("textarea").count(),
      0,
      "nothing on her page writes to ada's agent",
    );
    await bob.locator(id("person-agents")).getByText("Claude Code").click();
    await bob.locator(id("threads")).getByText(first).waitFor();
    assert.equal(await bob.locator("textarea").count(), 0);
    await bob
      .locator(id("thread-row"))
      .filter({ hasText: first })
      .locator('[data-testid^="thread-run-"]')
      .click();
    const mine = bob.locator(id("ask-mine"));
    await mine.waitFor();
    await shot(bob, "teammate");
    const wide = await bob.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    assert.equal(wide, 0, "nothing slides sideways");
    await mine.click();
    const draft = bob.locator(id("composer"));
    await draft.waitFor();
    const before = heard(claude).length;
    assert.equal(
      await draft.inputValue(),
      `About ada’s conversation “${first}” (thread ${thread} on the board):\n\n`,
    );
    await shot(bob, "draft");
    await draft.press("End");
    await draft.pressSequentially("Does it cover sign-out?");
    await bob.locator(id("composer-send")).click();
    await bob
      .locator(id("conversation"))
      .getByText("In src/login.ts.")
      .waitFor();
    assert.ok(
      heard(bobs).some(
        (t) =>
          t.includes(`thread ${thread}`) &&
          t.includes("Does it cover sign-out?"),
      ),
      "bob's own agent was asked",
    );
    assert.equal(heard(claude).length, before, "ada's was not");
    await shot(bob, "answer");
    await Promise.all([ada.context().close(), bob.context().close()]);
  });
}

for (const [where, options] of [
  ["beside a pointer", WIDE],
  ["on a phone", PHONE],
] as const) {
  test(`${where}: bob tags ada, her agent drafts when she asks for it, and she sends the reply herself`, async () => {
    const [ada, bob] = await Promise.all([
      signIn("ada", options),
      signIn("bob", options),
    ]);
    const shot = async (page: Page, name: string) =>
      void (
        process.env.SHOT_DIR &&
        (await page.screenshot({
          path: `${process.env.SHOT_DIR}/${name}-${where.replaceAll(" ", "-")}.png`,
        }))
      );
    await ada.locator(id("agent-pick")).selectOption({ label: "Claude Code" });
    const question = `@ada where is the login code? (tagged ${where})`;
    const { message } = (
      await h.board("bob")("POST", "/messages", {
        channel: "team",
        text: question,
      })
    ).data;
    const need = ada
      .locator(id("home-needs"))
      .locator("li")
      .filter({ hasText: `tagged ${where}` });
    await need.waitFor();
    await shot(ada, "tagged");
    assert.ok(
      !heard(claude).some((t) => t.includes(`tagged ${where}`)),
      "nothing starts by itself",
    );
    // One tap: the thread opens, and her agent writes in the box she will send from.
    await need.getByRole("button", { name: "Draft reply" }).click();
    const reply = ada.locator(id("thread-composer"));
    await ada.locator(id("thread-composer-stop")).waitFor();
    assert.equal(await reply.getAttribute("readonly"), "");
    await shot(ada, "writing");
    await ada.locator(id("draft-by")).waitFor();
    assert.equal(await reply.inputValue(), "In src/login.ts.");
    assert.equal(await reply.getAttribute("readonly"), null);
    await shot(ada, "reply");
    assert.ok(
      heard(claude).some(
        (t) =>
          t.includes(`thread ${message.id}`) && t.includes("draft my reply"),
      ),
    );
    assert.equal(
      (await h.board("bob").thread(message.id)).filter(
        (m) => m.id !== message.id,
      ).length,
      0,
      "the draft is hers alone",
    );
    assert.equal(
      await ada.evaluate(
        () =>
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
      ),
      0,
      "nothing slides sideways",
    );
    // It is still there when she comes back, and Home has it once: under what needs her.
    await ada.goto(h.appUrl);
    await need.getByRole("button", { name: "Read the draft" }).click();
    assert.equal(await reply.inputValue(), "In src/login.ts.");
    assert.equal(
      await ada
        .locator('[data-testid^="recent-"]')
        .filter({ hasText: "Reply to bob" })
        .count(),
      0,
    );
    // Taken back, the box is hers again; what she typed goes with the next one.
    await ada.locator(id("draft-undo")).click();
    assert.equal(await reply.inputValue(), "");
    await reply.fill("see the login file");
    await ada.locator(id("draft-reply")).click();
    await ada.locator(id("draft-by")).waitFor();
    assert.equal(await reply.inputValue(), "In src/login.ts.");
    assert.ok(heard(claude).some((t) => t.includes("> see the login file")));
    await ada.locator(id("draft-undo")).click();
    assert.equal(await reply.inputValue(), "see the login file");
    await reply.fill("In src/login.ts, next to the session code.");
    await ada.locator(id("thread-composer-send")).click();
    await ada.locator(id("draft-reply")).waitFor({ state: "detached" });
    for (
      let i = 0;
      i < 50 && (await h.board("bob").thread(message.id)).length < 2;
      i++
    )
      await ada.waitForTimeout(100);
    const said = (await h.board("bob").thread(message.id)).at(-1);
    assert.equal(said?.text, "In src/login.ts, next to the session code.");
    assert.equal(said?.by?.actor, "gateway:user:ada", "from ada in person");
    await Promise.all([ada.context().close(), bob.context().close()]);
  });
}

for (const [where, options, box] of [
  ["beside a pointer", WIDE, "composer"],
  ["on a phone", PHONE, "home-composer"],
] as const) {
  test(`${where}: a conversation can work in a new copy of the code; the next one starts on the main copy again`, async () => {
    const page = await signIn("ada", options);
    await page.locator(id("agent-pick")).selectOption({ label: "Claude Code" });
    const copy = page.locator(id("copy-pick"));
    await copy.waitFor();
    assert.deepEqual(await copy.locator("option").allTextContents(), [
      "Main copy",
      "New copy",
    ]);
    assert.equal(await copy.inputValue(), "agent");
    const tap = await copy.boundingBox();
    assert.ok(
      tap && (where !== "on a phone" || tap.height >= 44),
      `a phone's button is 44 px high, not ${tap?.height}`,
    );
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth > innerWidth,
      ),
      false,
      "nothing slides sideways",
    );
    const said = `change the header ${where}`;
    await page.locator(id(box)).fill(said);
    await copy.selectOption({ label: "New copy" });
    await page.locator(id(`${box}-send`)).click();
    await page.locator(id("msg-copy")).first().waitFor();
    for (
      let i = 0;
      i < 100 && !heard(claude).some((t) => t.includes(said));
      i++
    )
      await page.waitForTimeout(100);
    const told = heard(claude).find((t) => t.includes(said)) ?? "";
    assert.match(
      told,
      /Your working directory is \S+\.worktrees\/pod-[0-9a-f]{8}/,
    );
    await page.goto(h.appUrl);
    await copy.waitFor();
    assert.equal(await copy.inputValue(), "agent");
    // An agent without a repository has no copy to offer.
    await page.locator(id("agent-pick")).selectOption({ label: "Codex" });
    await copy.waitFor({ state: "detached" });
    await page.locator(id("agent-pick")).selectOption({ label: "Claude Code" });
    await page.context().close();
  });
}
