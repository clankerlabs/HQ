// apps/client/e2e/chat.e2e.ts -- the board in a real browser, against a real
// gateway (its boards included) and a pod agent (harness.ts).  Two
// people, ada and bob, each in their own browser context; ada's agent
// `ada.pod` runs the fake ACP agent and answers on the workspace's board.
//
//   pnpm run build && pnpm run test:e2e
//
// Chromium is Playwright's own for its version (`pnpm exec playwright install
// chromium`); PW_CHROMIUM names another binary (harness.ts `launchBrowser`).

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { sleep } from "@clankerlabs/common/testing";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { WIDE, id, message, openAs, send, until } from "./steps.ts";

import { launchBrowser, startHarness, CLIENT } from "./harness.ts";
import type { AgentHandle, Harness } from "./harness.ts";

const HOME = "agents/ada/pod"; // the own channel of ada's agent `pod`
let h: Harness;
let browser: Browser;
const shots = process.env.E2E_SHOTS || null;

before(async () => {
  assert.ok(
    existsSync(path.join(CLIENT, "dist", "index.html")),
    "build the app first: pnpm run build",
  );
  h = await startHarness();
  // A fake microphone (a tone) for the voice tests; harmless for the rest.
  browser = await launchBrowser(chromium, [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
  ]);
});

after(async () => {
  await browser?.close();
  await h?.stop();
});

const signIn = (user: string, viewport = WIDE) =>
  openAs(browser, h, user, { viewport, acceptDownloads: true });

const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
};
const at = (board: string, channel: string, thread?: string) =>
  `${h.appUrl}/boards/${board}/c/${channel}${thread ? `?thread=${thread}` : ""}`;
// A thread's row in a channel, by what its first message says.
const row = (page: Page, text: string) =>
  page.locator(id("thread-row")).filter({ hasText: text });
// A message (in a channel or in the thread pane), by what it says.
// My conversation with my agent, open in the wide part, by something it says.
const talk = (page: Page, text: string) =>
  page.locator(id("conversation")).filter({ hasText: text });
test("two people in a channel: make it, post, see it live, react, edit, reply in a thread, delete; what arrives elsewhere is marked until read", async () => {
  const ada = await signIn("ada");
  await ada.page.goto(h.appUrl);
  // `/` is the team's own board; its name in You is always a menu, even with one board.
  await ada.page.locator(id("board-empty")).waitFor();
  assert.equal(new URL(ada.page.url()).pathname, "/boards/e2e");
  await ada.page.locator(id("tab-you")).click();
  assert.match(await ada.page.locator(id("board-name")).innerText(), /^e2e$/i);
  await ada.page.locator(id("board-switcher")).click();
  await ada.page.locator(id("board-e2e")).waitFor();
  await ada.page.locator(id("menu-new-board")).waitFor();
  assert.equal(
    await ada.page.locator(id("board-note")).innerText(),
    "A space is a separate set of channels and tasks. Home is the same in every space.",
  );
  await ada.page.keyboard.press("Escape");
  await ada.page.locator(id("board-e2e")).waitFor({ state: "detached" });
  await ada.page.locator(id("tab-home")).click();
  // The empty board says what to do: create a channel (no agent online: one sentence, and where to learn how).
  assert.equal(
    (await ada.page.locator(id("empty-new-channel")).textContent())?.trim(),
    "Create a channel",
  );
  assert.equal(await ada.page.locator(id("empty-message-agent")).count(), 0);
  assert.match(
    await ada.page.locator(id("empty-no-agent")).innerText(),
    /^Your agent is offline\. It answers when its computer is back on\.\s+How to set up your cloud computer$/,
  );
  await shot(ada.page, "01-empty");

  // A new channel from Team; a message there starts a thread.
  await ada.page.locator(id("tab-team")).click();
  await ada.page.locator(id("new-channel")).click();
  await ada.page.locator(id("new-name")).fill("Team");
  assert.equal(
    await ada.page.locator(id("new-hint")).innerText(),
    "The name will be #team.",
  );
  await ada.page.locator(id("new-submit")).click();
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#team" })
    .waitFor();
  assert.equal(new URL(ada.page.url()).pathname, "/boards/e2e/c/team");
  await send(ada.page, "hello **team**, see https://example.com");
  const first = ada.page
    .locator(id("msg-body"))
    .filter({ hasText: "hello team" });
  await first.waitFor();
  assert.equal(
    await first.locator("a").getAttribute("href"),
    "https://example.com",
  );

  // bob opens the board: the channel is there, and what he posts ada sees live.
  const bob = await signIn("bob");
  await bob.page.goto(h.appUrl);
  await bob.page.locator(id("channel-team")).click();
  await bob.page
    .locator(id("channel-title"))
    .filter({ hasText: "#team" })
    .waitFor();
  await bob.page
    .locator(id("msg-body"))
    .filter({ hasText: "hello team" })
    .waitFor();
  await send(bob.page, "hi ada");
  await ada.page
    .locator(id("msg-body"))
    .filter({ hasText: "hi ada" })
    .waitFor({ timeout: 10000 });

  // ada reacts to bob's message; bob sees the count.
  const bobsMsg = message(ada.page, "hi ada");
  await bobsMsg.hover();
  await bobsMsg.locator(id("act-react")).click();
  await bobsMsg.locator(id("react-party")).click();
  await bob.page
    .locator(id("reaction-party"))
    .filter({ hasText: "🎉 1" })
    .waitFor({ timeout: 10000 });
  // It is hers to edit and delete, not his: the actions on someone else's message say so.
  assert.equal(await bobsMsg.locator(id("act-edit")).count(), 0);

  // bob edits his message; ada sees the edit.
  const mine = message(bob.page, "hi ada");
  await mine.hover();
  await mine.locator(id("act-edit")).click();
  await bob.page.locator(id("edit-input")).fill("hi ada, edited");
  await bob.page.locator(id("edit-input")).press("Enter");
  await ada.page
    .locator(id("msg-body"))
    .filter({ hasText: "hi ada, edited" })
    .waitFor({ timeout: 10000 });
  await message(ada.page, "hi ada, edited").locator(id("msg-edited")).waitFor();

  // a thread: ada replies to her first message in the pane.
  const root = message(ada.page, "hello team");
  await root.hover();
  await root.locator(id("act-thread")).click();
  const pane = ada.page.locator(id("conversation"));
  await pane.waitFor();
  assert.match(ada.page.url(), /\/boards\/e2e\/c\/team\?thread=\d+$/);
  await send(ada.page, "a reply in the thread", "thread-composer");
  await pane
    .locator(id("msg-body"))
    .filter({ hasText: "a reply in the thread" })
    .waitFor();
  await bob.page
    .locator('[data-testid^="replies-"]')
    .filter({ hasText: "1 reply" })
    .waitFor({ timeout: 10000 });
  // the thread written in last is at the bottom, for both
  assert.match(
    await bob.page.locator(id("thread-row")).last().innerText(),
    /hello team/,
  );
  await shot(ada.page, "02-channel");

  // bob deletes his message: a thread with nothing under it is gone, for both.
  await message(bob.page, "hi ada, edited").hover();
  await message(bob.page, "hi ada, edited").locator(id("act-delete")).click();
  await bob.page.locator(id("delete-confirm")).click();
  await row(ada.page, "hi ada, edited").waitFor({
    state: "detached",
    timeout: 10000,
  });
  await row(bob.page, "hi ada, edited").waitFor({
    state: "detached",
    timeout: 10000,
  });

  // Something arrives in a channel bob is not looking at: marked on Team, until he looks.
  await h.board("cy").post("ops", "the deploy is out");
  await h.board("cy").post("ops", "and verified");
  await bob.page.locator(id("tab-team")).click();
  const unread = bob.page.locator(id("channel-ops-unread"));
  await unread.filter({ hasText: /^2$/ }).waitFor({ timeout: 10000 });
  await bob.page.locator(id("channel-ops")).click();
  await bob.page
    .locator(id("msg-body"))
    .filter({ hasText: "the deploy is out" })
    .waitFor();
  await bob.page.locator(id("channel-back")).click();
  await unread.waitFor({ state: "detached", timeout: 10000 });
  // What he has seen is this browser's: a reload does not bring the marker back.
  await bob.page.reload();
  await bob.page.locator(id("channel-ops")).waitFor();
  assert.equal(await bob.page.locator(id("channel-ops-unread")).count(), 0);
  assert.equal(await bob.page.locator(id("channel-team-unread")).count(), 0);
  await ada.context.close();
  await bob.context.close();
});

test("my agent, from Home: the answer grows, it asks me, I allow, it finishes; a reply in the thread keeps the session, and a deny is a deny", async () => {
  const agent = await h.startAgent("ada.pod");
  try {
    const ada = await signIn("ada");
    await ada.page.goto(h.appUrl);
    await ada.page.locator(id("ask-new")).click({ timeout: 15000 });
    await ada.page.locator(id("new-conversation")).waitFor();
    assert.equal(new URL(ada.page.url()).pathname, `/boards/e2e/c/${HOME}`);
    await send(ada.page, "please run the tests");
    // What is sent opens as its conversation, with what the run says so far, and its question.
    const ask = ada.page.locator('[data-testid^="ask-"][data-state="pending"]');
    await ask.waitFor({ timeout: 15000 });
    await ada.page
      .locator(id("run-body"))
      .filter({ hasText: "I read: please run the tests." })
      .waitFor();
    assert.match(
      await ask.innerText(),
      /Wants to run a command:[\s\S]*npm test/,
    );
    assert.doesNotMatch(
      await ask.innerText(),
      /Reply to this message/,
      "the buttons are the way to answer here",
    );
    await ada.page
      .locator(id("home-needs"))
      .locator("li")
      .filter({ hasText: "please run the tests" })
      .waitFor({ timeout: 10000 });
    assert.equal(
      await ada.page.locator(id("run-state")).count(),
      0,
      "its state is said once it is over",
    );
    await shot(ada.page, "03-ask");
    await ada.page.locator(id("ask-allow")).click();
    // Finished: said under the answer, and on Home it is Done.
    const pane = ada.page.locator(id("conversation"));
    await pane
      .locator(`${id("run-state")}[data-state="done"]`)
      .waitFor({ timeout: 15000 });
    await ada.page
      .locator(id("home-done"))
      .locator("li")
      .filter({ hasText: "please run the tests" })
      .waitFor({ timeout: 10000 });
    await pane
      .locator(id("run-body"))
      .filter({ hasText: "I read: please run the tests. Ran it." })
      .waitFor();
    // The question stays in the run's card, answered; the reply that answered it is not a row of its own.
    await pane.locator('[data-testid^="ask-"][data-state="allow"]').waitFor();
    assert.equal(
      await pane.locator(id("message")).count(),
      2,
      "my message and the run",
    );
    await shot(ada.page, "04-done");

    // A reply in the thread goes on in the same session; this time I say no.
    await send(ada.page, "and lint", "thread-composer");
    await pane.locator(id("ask-deny")).click({ timeout: 15000 });
    await pane
      .locator(id("run-body"))
      .filter({ hasText: "I read: and lint. Not allowed." })
      .waitFor({ timeout: 15000 });
    await pane.locator('[data-testid^="ask-"][data-state="deny"]').waitFor();
    const prompts = agent.prompts();
    assert.equal(prompts.length, 2);
    assert.equal(
      prompts[1]?.sessionId,
      prompts[0]?.sessionId,
      "a thread keeps one session",
    );
    assert.match(
      prompts[0]?.text ?? "",
      /\[board\] ada wrote to you in your own channel on the board:/,
    );
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

test("someone else's agent: bob is not offered it and starts nothing on it unless it listens to everyone; he never gets the buttons, and only ada's answer counts", async () => {
  let agent = await h.startAgent("ada.pod");
  try {
    const ada = await signIn("ada");
    const bob = await signIn("bob");
    await ada.page.goto(at("e2e", "ops"));
    await bob.page.goto(at("e2e", "ops"));
    await bob.page
      .locator(id("channel-title"))
      .filter({ hasText: "#ops" })
      .waitFor();

    // It is not offered to him, and its name typed out starts nothing.
    await bob.page.locator(id("composer")).pressSequentially("@ada");
    await bob.page.locator(id("mention-ada")).waitFor();
    assert.equal(await bob.page.locator(id("mention-ada/pod")).count(), 0);
    await send(bob.page, "@ada/pod do it for me");
    await row(ada.page, "do it for me").waitFor({ timeout: 10000 });
    // ada's own mention does: the run shows under her message, for both.
    await send(ada.page, "@ada/pod deploy it");
    // In the channel it is one line; its thread has the question.
    await row(ada.page, "deploy it")
      .locator('[data-testid^="thread-run-"]')
      .click({ timeout: 15000 });
    await ada.page
      .locator(id("conversation"))
      .locator(id("ask-allow"))
      .waitFor({ timeout: 15000 });
    assert.equal(agent.prompts().length, 1, "nothing ran for bob");
    // The mention reads as a mention, whether the board rewrote it or not.
    assert.equal(
      await row(bob.page, "deploy it").locator(id("mention")).innerText(),
      "@ada/pod",
    );
    assert.equal(
      await row(bob.page, "do it for me")
        .locator('[data-testid^="thread-run-"]')
        .count(),
      0,
    );
    // Under hers he is told who decides: no buttons, no Stop.
    await row(bob.page, "deploy it")
      .locator('[data-testid^="thread-run-"]')
      .click();
    await bob.page
      .locator(id("ask-waiting"))
      .filter({ hasText: "Waiting for ada to answer." })
      .waitFor({ timeout: 10000 });
    assert.equal(await bob.page.locator(id("ask-allow")).count(), 0);
    assert.equal(await bob.page.locator(id("ask-deny")).count(), 0);
    assert.equal(await bob.page.locator(id("run-stop")).count(), 0);
    assert.equal(await ada.page.locator(id("run-stop")).count(), 1);
    // And saying so past the app changes nothing: the agent takes its owner's answer alone.
    const root = (
      await h.board("ada")("GET", "/threads?channel=ops")
    ).data.threads.find((t) => /deploy it/.test(t.message.text))?.message.id;
    assert.ok(root, "the thread is on the board");
    const asked = (await h.board("bob").thread(root)).find(
      (m) => m.labels.ask === "permission",
    );
    assert.ok(asked, "the agent asked");
    await h.board("bob").reply(asked.id, "allow", { answer: "allow" });
    await h.board("bob").reply(asked.id, "allow");
    await sleep(1200);
    assert.equal(
      (await h.board("bob").thread(root)).find((m) => m.labels.run)?.labels.run,
      "running",
    );
    await bob.page.locator(id("ask-waiting")).waitFor();
    await shot(bob.page, "05-not-mine");
    await ada.page.locator(id("ask-deny")).click();
    await bob.page
      .locator(id("conversation"))
      .locator(`${id("run-state")}[data-state="done"]`)
      .waitFor();

    // A runner that listens to the whole board answers bob too -- and still asks ada.
    await agent.stop();
    agent = await h.startAgent("ada.pod", { listen: "workspace" });
    await bob.page.goto(at("e2e", "ops"));
    const box = bob.page.locator(id("composer"));
    await box.click();
    await box.pressSequentially("@ada/pod ship it");
    assert.equal(await box.inputValue(), "@ada/pod ship it");
    await box.press("Enter");
    await row(bob.page, "ship it")
      .locator('[data-testid^="thread-run-"]')
      .click({ timeout: 15000 });
    await bob.page.locator(id("ask-waiting")).waitFor({ timeout: 15000 });
    assert.equal(await bob.page.locator(id("ask-allow")).count(), 0);
    assert.match(
      agent.prompts().at(-1)?.text ?? "",
      /bob wrote to you in #ops on the board/,
    );
    // ada answers it on Home, without going there.
    await ada.page
      .locator(id("home-needs"))
      .locator("li")
      .filter({ hasText: "ship it" })
      .locator('[data-testid$="-allow"]')
      .click({ timeout: 15000 });
    await bob.page.locator(id("pane-back")).click();
    await row(bob.page, "ship it")
      .locator('[data-testid^="thread-run-"]')
      .filter({ hasText: "Ran it." })
      .waitFor({ timeout: 15000 });
    await ada.context.close();
    await bob.context.close();
  } finally {
    await agent.stop();
  }
});

test("stop: my agent's run is mine to stop, by its button or /stop; nobody else is offered it", async () => {
  const agent = await h.startAgent("ada.pod", { mode: "hang" });
  try {
    const ada = await signIn("ada");
    const bob = await signIn("bob");
    await ada.page.goto(at("e2e", HOME));
    await bob.page.goto(at("e2e", HOME));
    await ada.page.locator(id("new-conversation")).waitFor({ timeout: 15000 });
    await bob.page
      .locator(id("channel-title"))
      .filter({ hasText: "Claude Code · ada's computer" })
      .waitFor({ timeout: 15000 });
    await send(ada.page, "a long job");
    const mine = talk(ada.page, "a long job");
    await mine
      .locator(id("run-body"))
      .filter({ hasText: "working" })
      .waitFor({ timeout: 15000 });
    // bob reads that it runs and has no Stop; his word past the app stops nothing.
    await row(bob.page, "a long job")
      .locator('[data-testid^="thread-run-"][data-state="running"]')
      .waitFor({ timeout: 10000 });
    assert.equal(await bob.page.locator(id("run-stop")).count(), 0);
    await mine.locator(id("run-stop")).click();
    await mine
      .locator(`${id("run-state")}[data-state="canceled"]`)
      .waitFor({ timeout: 15000 });
    await row(bob.page, "a long job")
      .locator('[data-testid^="thread-run-"][data-state="canceled"]')
      .waitFor({ timeout: 10000 });
    // /stop does the same from the composer.
    await ada.page.goto(at("e2e", HOME));
    await send(ada.page, "another long job");
    const second = talk(ada.page, "another long job");
    await second
      .locator(id("run-body"))
      .filter({ hasText: "working" })
      .waitFor({ timeout: 15000 });
    const box = ada.page.locator(id("thread-composer"));
    await box.click();
    await box.pressSequentially("/st");
    await ada.page.locator(id("slash-stop")).click();
    await second
      .locator(id("run-state"))
      .filter({ hasText: /stopped/i })
      .waitFor({ timeout: 15000 });
    await ada.context.close();
    await bob.context.close();
  } finally {
    await agent.stop();
  }
});

test("a key in what my agent says reads as redacted, in place, for everyone; what I wrote stays as I wrote it", async () => {
  const agent = await h.startAgent("ada.pod");
  try {
    // Made here, never written out: a key of the real shape in a file is what the credential scan refuses.
    const key = `ghp_${"aB3dE5gH7j".repeat(3)}Kq9ZtR`;
    const ada = await signIn("ada");
    const bob = await signIn("bob");
    await ada.page.goto(at("e2e", HOME));
    await bob.page.goto(at("e2e", HOME));
    await ada.page.locator(id("new-conversation")).waitFor({ timeout: 15000 });
    await send(ada.page, `push with ${key} please`);
    // The agent repeats what it read (test/fake-acp.ts).
    await row(bob.page, "push with")
      .locator('[data-testid^="thread-run-"]')
      .click({ timeout: 15000 });
    for (const body of [ada, bob].map(({ page }) =>
      talk(page, "push with").locator(id("run-body")),
    )) {
      await body
        .filter({ hasText: "I read: push with ghp_[redacted] please." })
        .waitFor({ timeout: 15000 });
      assert.ok(!(await body.innerText()).includes(key));
    }
    await message(ada.page, `push with ${key} please`).first().waitFor();
    await shot(ada.page, "06-redacted");
    await ada.page.locator(id("ask-deny")).click();
    await talk(ada.page, "push with")
      .locator(`${id("run-state")}[data-state="done"]`)
      .waitFor({ timeout: 15000 });
    await ada.context.close();
    await bob.context.close();
  } finally {
    await agent.stop();
  }
});

test("agents that kept each other going: my agent asks me whether to go on, with buttons only I have; no ends it with the reason, yes lets it work", async () => {
  const agent = await h.startAgent("ada.pod");
  try {
    const ada = await signIn("ada");
    const bob = await signIn("bob");
    // Another agent of ada's, ten turns into a chain, hands over (what its own runner writes).
    const other = h.board("ada.other");
    const started = await other("POST", "/messages", {
      channel: "agents/ada/other",
      text: "a chain",
    });
    const from = started.data.message.id;
    await other("POST", "/messages", {
      re: from,
      text: "on it",
      labels: { run: "running", "run.of": from, "run.hops": "10" },
    });
    await ada.page.goto(at("e2e", "relay"));
    await bob.page.goto(at("e2e", "relay"));
    for (const [text, button, state, says] of [
      [
        "take this over",
        "ask-deny",
        "canceled",
        /10 turns in a row between agents: write to me to go on/,
      ],
      ["and this too", "ask-allow", "running", /I read: and this too/],
    ] as const) {
      await other("POST", "/messages", {
        channel: "relay",
        text: `@ada/pod ${text}`,
      });
      for (const { page } of [ada, bob])
        await row(page, text)
          .locator('[data-testid^="thread-run-"]')
          .click({ timeout: 15000 });
      const mine = talk(ada.page, text);
      await mine.locator(id(button)).waitFor({ timeout: 15000 });
      assert.match(
        await mine
          .locator('[data-testid^="ask-"][data-state="pending"]')
          .innerText(),
        /Keep going\?/,
      );
      await talk(bob.page, text)
        .locator(id("ask-waiting"))
        .filter({ hasText: "Waiting for ada to answer." })
        .waitFor({ timeout: 10000 });
      assert.equal(await bob.page.locator(id("ask-allow")).count(), 0);
      const before = agent.prompts().length;
      await shot(ada.page, `07-keep-going-${state}`);
      await mine.locator(id(button)).click();
      if (state === "canceled") {
        await mine
          .locator(`${id("run-state")}[data-state="canceled"]`)
          .waitFor({ timeout: 15000 });
        await mine.locator(id("run-body")).filter({ hasText: says }).waitFor();
        assert.equal(agent.prompts().length, before, "the agent was not asked");
      } else {
        await mine
          .locator(id("run-body"))
          .filter({ hasText: says })
          .waitFor({ timeout: 15000 });
        assert.equal(agent.prompts().length, before + 1);
        // It works as ever from here: its next question is about the tool.
        await mine
          .locator('[data-testid^="ask-"][data-state="pending"]')
          .filter({ hasText: /Wants to run a command:[\s\S]*npm test/ })
          .waitFor({ timeout: 15000 });
        await mine.locator(id("ask-allow")).last().click();
        await mine
          .locator(`${id("run-state")}[data-state="done"]`)
          .waitFor({ timeout: 15000 });
      }
      for (const { page } of [ada, bob])
        await page.locator(id("pane-back")).click();
    }
    await ada.context.close();
    await bob.context.close();
  } finally {
    await agent.stop();
  }
});

test("a message posted while its channel is opening is there when it opens", async () => {
  const ada = await signIn("ada");
  // The board has answered the channel's list, and the answer is still on its way when cy posts.
  let posted: Promise<unknown> | null = null;
  await ada.page.route(
    (url) =>
      url.pathname.endsWith("/threads") &&
      url.searchParams.get("channel") === "opening",
    async (route) => {
      const answer = await route.fetch();
      posted ??= h.board("cy").post("opening", "just now");
      await posted;
      await sleep(500);
      await route.fulfill({ response: answer });
    },
  );
  await ada.page.goto(at("e2e", "opening"));
  await ada.page
    .locator(id("msg-body"))
    .filter({ hasText: /^just now$/ })
    .waitFor({ timeout: 10000 });
  await ada.context.close();
});

test("a channel's threads page in as you go back", async () => {
  // cy writes them: 55 threads, one page (50) and some.
  const say = h.board("cy");
  for (let i = 1; i <= 55; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await say.post("long", `line ${i}`);
  }
  const ada = await signIn("ada");
  await ada.page.goto(at("e2e", "long"));
  await ada.page
    .locator(id("msg-body"))
    .filter({ hasText: /^line 55$/ })
    .waitFor();
  assert.equal(
    await ada.page
      .locator(id("msg-body"))
      .filter({ hasText: /^line 1$/ })
      .count(),
    0,
  );
  await ada.page.locator(id("load-earlier")).click();
  await ada.page
    .locator(id("msg-body"))
    .filter({ hasText: /^line 1$/ })
    .waitFor({ timeout: 10000 });
  await ada.page.locator(id("channel-start")).waitFor();
  assert.equal(await ada.page.locator(id("thread-row")).count(), 55);
  await ada.context.close();
});

test("on a phone: the list is home, a channel is full screen with a way back, and so is a thread; the bar of three places is for their fronts only; every earlier address lands", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.page.goto(h.appUrl);
  await ada.page.locator(id("sidebar")).waitFor();
  // Home: the bar with Home, Team, You (Home lit).
  const bar = ada.page.locator(id("tabbar"));
  await bar.waitFor();
  assert.deepEqual(
    (await bar.locator("button").allTextContents()).map((t) => t.trim()),
    ["Home", "Team", "You"],
  );
  assert.equal(
    await ada.page.locator(id("tab-home")).getAttribute("aria-current"),
    "page",
  );
  const box = await bar.boundingBox();
  assert.ok(box, "the bar is on screen");
  assert.ok(
    box.height >= 56 && box.y + box.height <= 800 + 0.5,
    "a bar at the foot of the screen, 56 px or more",
  );
  // Each tab is one tap from any tab, and the bar stays.
  for (const [tab, path] of [
    ["team", "/boards/e2e/team"],
    ["you", "/you"],
    ["team", "/boards/e2e/team"],
    ["home", "/boards/e2e"],
  ] as const) {
    await ada.page.locator(id(`tab-${tab}`)).click();
    await ada.page.waitForFunction((p) => location.pathname === p, path, {
      timeout: 10000,
    });
    await bar.waitFor();
    assert.equal(
      await ada.page.locator(id(`tab-${tab}`)).getAttribute("aria-current"),
      "page",
      tab,
    );
  }
  // The front of a place has nothing behind it: no back arrow; what is behind a line of You has one, and no bar.
  for (const tab of ["team", "you"]) {
    await ada.page.locator(id(`tab-${tab}`)).click();
    await ada.page.locator(id("screen-back")).waitFor({ state: "detached" });
  }
  await ada.page.goto(`${h.appUrl}/you/automations`);
  await ada.page.locator(id("screen-back")).waitFor();
  assert.equal(await bar.count(), 0, "no bar behind the front of You");
  await ada.page.locator(id("screen-back")).click();
  await ada.page.locator(id("you")).waitFor();
  await ada.page.locator(id("tab-team")).click();
  // A channel is full screen and the bar is gone; so is a thread.
  await ada.page.locator(id("channel-team")).click();
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#team" })
    .waitFor();
  assert.equal(await ada.page.locator(id("sidebar")).count(), 0);
  assert.equal(await bar.count(), 0, "no bar in a channel");
  await shot(ada.page, "06-phone");
  // a thread takes the whole screen; back is the channel, back again Team
  await ada.page.locator('[data-testid^="replies-"]').first().click();
  await ada.page
    .locator(id("conversation"))
    .locator(id("msg-body"))
    .filter({ hasText: "a reply in the thread" })
    .waitFor();
  assert.equal(await ada.page.locator(id("channel-title")).count(), 0);
  assert.equal(await bar.count(), 0, "no bar in a thread");
  await ada.page.locator(id("thread-composer")).waitFor();
  await ada.page.locator(id("pane-back")).click();
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#team" })
    .waitFor();
  await ada.page.locator(id("channel-back")).click();
  await ada.page.locator(id("team")).waitFor();
  assert.equal(new URL(ada.page.url()).pathname, "/boards/e2e/team");
  await bar.waitFor();
  await ada.context.close();
});

test("on a phone the bar steps aside for the keyboard: it is gone while the visible height is short, and back with it", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.page.goto(`${h.appUrl}/you`);
  await ada.page.locator(id("tabbar")).waitFor();
  await ada.page.setViewportSize({ width: 390, height: 420 }); // what the keys leave
  await ada.page
    .locator(id("tabbar"))
    .waitFor({ state: "detached", timeout: 5000 });
  await ada.page.setViewportSize({ width: 390, height: 800 });
  await ada.page.locator(id("tabbar")).waitFor({ timeout: 5000 });
  await ada.context.close();
});

test("the space in You is a menu even with one board: on a phone a sheet that says what a board is, lists it and offers a new one; You has no board wording", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.page.goto(`${h.appUrl}/you`);
  await ada.page.locator(id("board-switcher")).click();
  const sheet = ada.page.locator(id("board-sheet"));
  await sheet.waitFor();
  assert.equal(
    await ada.page.locator(id("board-note")).innerText(),
    "A space is a separate set of channels and tasks. Home is the same in every space.",
  );
  assert.match(await sheet.locator(id("board-e2e")).innerText(), /e2e/);
  assert.equal(
    await sheet.locator("button").count(),
    3,
    "the one board, New board, and a channel by link",
  );
  // New board opens the form (the form itself is create.tsx's); closed again without making one.
  await sheet.locator(id("menu-new-board")).click();
  await ada.page.locator(id("new-name")).waitFor({ timeout: 5000 });
  await ada.page.keyboard.press("Escape");
  await ada.page.locator(id("new-name")).waitFor({ state: "detached" });
  // The account, notifications, appearance; no server words.
  const text = await ada.page.locator(id("you")).innerText();
  assert.doesNotMatch(
    text,
    /\bboards?\b|\bserver\b|\bworkspace\b|coordination/i,
  );
  assert.doesNotMatch(
    text,
    /\bonline\b/i,
    "nothing is said about a connection that works",
  );
  await ada.context.close();
});

test("no header title is cut off at 390 px on any screen", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  const screens: [string, string][] = [
    ["/boards/e2e/team", "team"],
    ["/team/ada", "person"],
    ["/you", "you"],
    ["/you/agent", "my-agent"],
    ["/you/connectors", "connectors-page"],
    ["/you/automations", "automations"],
    [`/boards/e2e/search?q=x`, "search"],
  ];
  for (const [path, ready] of screens) {
    await ada.page.goto(`${h.appUrl}${path}`);
    const title = ada.page.locator(`${id(ready)} h1`).first();
    await title.waitFor({ timeout: 15000 });
    const cut = await title.evaluate((el) => el.scrollWidth > el.clientWidth);
    assert.equal(
      cut,
      false,
      `${path}: "${await title.innerText()}" is cut off`,
    );
    assert.doesNotMatch(await title.innerText(), /…/);
  }
  await ada.context.close();
});

test("sign the agent in from the board: the owner pastes the code, the agent answers; nobody else can, and the code is stored nowhere", async () => {
  const CODE = "e2e-code-7f3a#state-91";
  const agent = await h.startAgent("ada.pod", { signedOut: true, code: CODE });
  try {
    const ada = await signIn("ada");
    const bob = await signIn("bob");
    // Everything ada's page sends, and everything the board or the gateway answers it.
    const sent: { url: string; body: string }[] = [];
    ada.page.on("request", (r) =>
      sent.push({ url: new URL(r.url()).pathname, body: r.postData() || "" }),
    );
    await ada.page.goto(at("e2e", "signin"));
    await bob.page.goto(at("e2e", "signin"));
    // The place a conversation starts says so before anyone writes
    await ada.page.goto(at("e2e", HOME));
    await ada.page.locator(id("channel-signin")).waitFor({ timeout: 15000 });
    await ada.page.goto(at("e2e", "signin"));
    await send(ada.page, "@ada/pod please run the tests");
    for (const { page } of [ada, bob])
      await row(page, "run the tests")
        .locator('[data-testid^="thread-run-"]')
        .click({ timeout: 15000 });
    // the card: ada gets the page and the field, bob is told who signs in
    await ada.page.locator(id("login-open")).waitFor({ timeout: 15000 });
    assert.match(
      (await ada.page.locator(id("login-open")).getAttribute("href")) ?? "",
      /^https:\/\/claude\.com\/cai\/oauth\/authorize/,
    );
    await bob.page
      .locator(id("login-waiting"))
      .filter({ hasText: "Waiting for ada to sign their agent in." })
      .waitFor({ timeout: 15000 });
    assert.equal(await bob.page.locator(id("login-code")).count(), 0);
    assert.equal(await bob.page.locator(id("login-open")).count(), 0);
    await shot(ada.page, "07-signin");
    await ada.page.locator(id("login-code")).fill(CODE);
    await ada.page.locator(id("login-submit")).click();
    // signed in, the same message runs: it asks to run the tests, ada allows, done
    await ada.page.locator(id("ask-allow")).click({ timeout: 20000 });
    for (const { page } of [ada, bob])
      await page
        .locator(id("run-body"))
        .filter({ hasText: "Ran it." })
        .waitFor({ timeout: 20000 });
    // The card stays in the thread, as what happened.
    await ada.page
      .locator(id("conversation"))
      .locator('[data-testid^="login-"][data-state="done"]')
      .filter({ hasText: "Signed in" })
      .waitFor();

    // The code went in ONE request, to the gateway's own route for it -- never to the board.
    const carried = sent.filter((r) => r.body.includes(CODE));
    // ...to the agent that asked (the server keeps it for that one agent of mine), not to my name alone.
    assert.deepEqual(
      carried.map((r) => r.url),
      ["/w/e2e/agents/ada.pod/login"],
    );
    assert.ok(carried[0], "the code was sent");
    assert.deepEqual(
      (JSON.parse(carried[0].body) as { secret: string }).secret,
      CODE,
    );
    // It is in no board message...
    const root = (await h.board("ada")("GET", "/threads?channel=signin")).data
      .threads[0]?.message.id;
    assert.ok(root, "the thread is on the board");
    const thread = await h.board("ada").thread(root);
    assert.ok(
      thread.some(
        (m) => m.labels.ask === "login" && m.labels.answer === "done",
      ),
    );
    assert.ok(
      thread.some((m) => m.labels.answer === "sent" && m.text === "sent"),
      "what was posted says only that it was handed over",
    );
    assert.equal(JSON.stringify(thread).includes(CODE), false);
    // ...nowhere in the page or what this browser keeps...
    const kept = await ada.page.evaluate(() =>
      JSON.stringify([
        Object.entries(localStorage),
        Object.entries(sessionStorage),
        document.documentElement.outerHTML,
        [
          ...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
            "input,textarea",
          ),
        ].map((e) => e.value),
      ]),
    );
    assert.equal(kept.includes(CODE), false);
    // ...and never reached the gateway's storage.
    // (A socket there holds nothing: it cannot be read as a file.)
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) =>
        statSync(path.join(dir, f)).isDirectory()
          ? files(path.join(dir, f))
          : statSync(path.join(dir, f)).isSocket()
            ? []
            : [path.join(dir, f)],
      );
    for (const f of files(h.dataDir))
      assert.equal(readFileSync(f).includes(CODE), false, f);
    await ada.context.close();
    await bob.context.close();
  } finally {
    await agent.stop();
  }
});

test("my agent and Home: its repository, its log (mine alone); a question answered from Home; /new; edit and resend; search; a mention, read once", async () => {
  const agent = await h.startAgent("ada.pod", { repo: "app" });
  try {
    const ada = await signIn("ada");
    await ada.page.goto(`${h.appUrl}/you/agent`);
    await ada.page.locator(id("my-agent-ada.pod")).waitFor({ timeout: 15000 });
    // The repositories and the log are technical detail: closed until asked for.
    assert.equal(await ada.page.locator(id("pod-repo-app")).count(), 0);
    assert.equal(
      await ada.page.locator(id("pod-log-ada.pod")).isVisible(),
      false,
    );
    await ada.page.locator(`${id("repos-details")} > summary`).click();
    await ada.page.locator(`${id("agent-details-ada.pod")} > summary`).click();
    await ada.page
      .locator(id("pod-repo-app-status"))
      .waitFor({ timeout: 15000 });
    assert.match(
      await ada.page.locator(id("pod-repo-app")).innerText(),
      /changed/i,
    );
    await ada.page
      .locator(id("pod-log-ada.pod"))
      .filter({ hasText: "answering as ada.pod" })
      .waitFor({ timeout: 15000 });
    await shot(ada.page, "08-pod");
    // bob sees the repository, never ada's agent's log
    const bob = await signIn("bob");
    await bob.page.goto(`${h.appUrl}/you/agent`);
    await bob.page.locator(`${id("repos-details")} > summary`).click();
    assert.equal(
      await bob.page.locator('[data-testid^="agent-details-"]').count(),
      0,
      "nor her dev URL",
    );
    await bob.page.locator(id("pod-repo-app")).waitFor({ timeout: 15000 });
    assert.equal(
      await bob.page.locator('[data-testid^="pod-log-"]').count(),
      0,
    );
    // a repository nobody works in any more comes off the list, asked once; one an agent has offers no Remove
    assert.equal(await bob.page.locator(id("repo-remove-app")).count(), 0);
    await h.as("ada")("PUT", "/repos/retired", {
      url: "https://example.invalid/retired.git",
      branch: "main",
    });
    await bob.page.locator(id("repo-remove-retired")).click({ timeout: 15000 });
    await bob.page.locator(id("repo-remove-retired-yes")).click();
    await bob.page
      .locator(id("pod-repo-retired"))
      .waitFor({ state: "detached", timeout: 15000 });
    await bob.page.locator(id("pod-repo-app")).waitFor();
    await bob.context.close();

    // the agent asks; the question is on Home, counted, and answered right there
    await ada.page.goto(at("e2e", HOME));
    await send(ada.page, "please run the tests again");
    await talk(ada.page, "please run the tests again")
      .locator(id("ask-allow"))
      .waitFor({ timeout: 15000 });
    await ada.page
      .locator(id("tab-home-count"))
      .filter({ hasText: /^1$/ })
      .waitFor({ timeout: 10000 });
    await ada.page.waitForFunction(() => /^\(1\) /.test(document.title), null, {
      timeout: 10000,
    });
    const item = ada.page
      .locator(id("home-needs"))
      .locator('li[data-kind="ask"]');
    await item.waitFor({ timeout: 10000 });
    assert.match(await item.innerText(), /please run the tests again/);
    assert.match(await item.innerText(), /wants your OK/i);
    assert.equal(
      await item.locator(id("need-wants")).innerText(),
      "npm test",
      "what is allowed is read before Allow is tapped",
    );
    assert.equal(
      await ada.page
        .locator(id("home"))
        .locator("li")
        .filter({ hasText: "please run the tests again" })
        .count(),
      1,
      "listed once",
    );
    await shot(ada.page, "09-home");
    await item.locator('[data-testid$="-allow"]').click();
    await ada.page
      .locator(id("home-needs"))
      .waitFor({ state: "detached", timeout: 15000 });
    await ada.page
      .locator(id("tab-home-count"))
      .waitFor({ state: "detached", timeout: 10000 });
    await ada.page.waitForFunction(
      () => !/^\(\d+\) /.test(document.title),
      null,
      { timeout: 10000 },
    );
    const pane = ada.page.locator(id("conversation"));
    await pane
      .locator(id("run-body"))
      .filter({ hasText: "Ran it." })
      .waitFor({ timeout: 15000 });

    // /new in the conversation: a fresh session, answered by the runner
    await send(ada.page, "/new", "thread-composer");
    await pane
      .locator(id("run-body"))
      .filter({ hasText: "Started a fresh session" })
      .waitFor({ timeout: 15000 });
    assert.equal(agent.prompts().length, 1, "the model was not asked");

    // edit and resend (in a channel no agent answers in): my message back in the
    // composer it came from, the message gone
    await ada.page.goto(at("e2e", "drafts"));
    await ada.page.locator(id("channel-empty")).waitFor();
    await send(ada.page, "a typo in thsi one");
    const typo = message(ada.page, "a typo in thsi one");
    await typo.locator(id("msg-body")).waitFor();
    await typo.hover();
    await typo.locator(id("act-resend")).click();
    await ada.page.waitForFunction(
      (sel) =>
        (
          document.querySelector(sel) as
            | HTMLTextAreaElement
            | HTMLInputElement
            | null
        )?.value === "a typo in thsi one",
      id("composer"),
      { timeout: 5000 },
    );
    await row(ada.page, "a typo in thsi one").waitFor({
      state: "detached",
      timeout: 10000,
    });

    // search finds the thread, by its first message or by a reply, and opens it
    await ada.page.goto(
      `${h.appUrl}/boards/e2e/search?q=${encodeURIComponent("run the tests again")}`,
    );
    const result = ada.page.locator('[data-testid^="result-"]').first();
    await result.waitFor({ timeout: 10000 });
    assert.equal(
      await result.locator("mark").first().innerText(),
      "run the tests again",
    );
    await shot(ada.page, "10-search");
    await result.click();
    await ada.page
      .locator(id("conversation"))
      .locator(id("msg-body"))
      .filter({ hasText: "please run the tests again" })
      .waitFor();
    // Home's button opens it; the address without a board lands on the board's
    await ada.page.locator(id("open-search")).click();
    await ada.page.waitForURL((u) => u.pathname === "/boards/e2e/search");
    await ada.page.goto(`${h.appUrl}/search?q=nothing-like-this`);
    await ada.page.locator(id("search-none")).waitFor({ timeout: 10000 });
    assert.equal(new URL(ada.page.url()).pathname, "/boards/e2e/search");

    // a mention: on Home and in the tab's title until its thread is read -- and read stays read
    const called = await h
      .board("bob")
      .post("reviews", "hey @ada can you look at this?");
    await ada.page
      .locator(id("tab-home-count"))
      .filter({ hasText: /^1$/ })
      .waitFor({ timeout: 10000 });
    await ada.page.waitForFunction(() => /^\(1\) /.test(document.title), null, {
      timeout: 10000,
    });
    await ada.page.locator(id("tab-home")).click();
    const mention = ada.page.locator(id(`need-mention:${called.id}`));
    await mention.waitFor({ timeout: 10000 });
    assert.match(
      await mention.innerText(),
      /hey @ada can you look at this\?\s+bob mentioned you · #reviews/i,
    );
    await mention.click();
    await ada.page
      .locator(id("conversation"))
      .locator(id("mention"))
      .filter({ hasText: "@ada" })
      .waitFor();
    await mention.waitFor({ state: "detached", timeout: 10000 });
    await ada.page.goto(h.appUrl);
    await ada.page.locator(id("home-done")).waitFor({ timeout: 10000 });
    assert.equal(
      await mention.count(),
      0,
      "the read position is kept in this browser",
    );
    assert.equal(await ada.page.locator(id("tab-home-count")).count(), 0);
    // a reply there is news again, for that thread
    await h.board("bob").reply(called.id, "still waiting");
    await mention.waitFor({ timeout: 10000 });
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

test("the dev URL: my agent’s page shows which dev container it serves, one tap switches it, and /select in my agent's channel says the same", async () => {
  const agent = await h.startAgent("ada.pod", { pod: true });
  try {
    const ada = await signIn("ada");
    await ada.page.goto(`${h.appUrl}/you/agent`);
    const section = ada.page.locator(id("pod-devurl-ada.pod"));
    await section.waitFor({ timeout: 15000 });
    assert.equal(
      await ada.page.locator(id("pod-devurl-link")).getAttribute("href"),
      "https://dev-ada.example.test",
    );
    assert.equal(
      await ada.page.locator(id("pod-select-web")).getAttribute("aria-checked"),
      "true",
    );
    // a workspace clone is not a dev container: no button for it
    assert.equal(await ada.page.locator(id("pod-select-notes")).count(), 0);
    assert.equal(
      await ada.page.locator(id("pod-select-web")).getAttribute("aria-checked"),
      "true",
    );
    await ada.page.locator(id("pod-select-api")).click();
    await ada.page
      .locator(`${id("pod-select-api")}[aria-checked="true"]`)
      .waitFor({ timeout: 20000 });
    assert.equal(
      await ada.page.locator(id("pod-select-api")).getAttribute("aria-checked"),
      "true",
    );
    await shot(ada.page, "11-devurl");
    // the switch went through my agent's own channel, which answered it
    await ada.page.goto(at("e2e", HOME));
    await until(
      async () =>
        /now shows/.test(
          JSON.stringify(
            (await h.board("ada")("GET", `/messages?channel=${HOME}&limit=50`))
              .data.messages,
          ),
        ),
      "the agent to say so",
    );
    // /select from the menu starts the line; a name switches back
    const box = ada.page.locator(id("composer"));
    await box.click();
    await box.pressSequentially("/sel");
    await ada.page.locator(id("slash-select")).click();
    assert.equal(await box.inputValue(), "/select ");
    await box.pressSequentially("web");
    await box.press("Enter");
    await ada.page
      .locator(id("conversation"))
      .locator(id("run-body"))
      .filter({ hasText: "now shows web" })
      .waitFor({ timeout: 15000 });
    // bob sees nothing of ada's pod switch
    const bob = await signIn("bob");
    await bob.page.goto(`${h.appUrl}/you/agent`);
    await bob.page.locator(`${id("repos-details")} > summary`).click();
    await bob.page.locator(id("pod-repos")).waitFor({ timeout: 15000 });
    assert.equal(
      await bob.page.locator('[data-testid^="pod-devurl-"]').count(),
      0,
    );
    await bob.context.close();
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

test("what my agent is doing is the team's: bob sees its live step and the feed -- never what I wrote, never its edits mid-way", async () => {
  const agent = await h.startAgent("ada.pod", {
    repo: "web",
    write: { file: "README.md", text: "hello, rewritten by the agent\n" },
  });
  try {
    const ada = await signIn("ada");
    const bob = await signIn("bob");
    // bob opens the team: ada is there.
    await bob.page.goto(`${h.appUrl}/boards/e2e/team`);
    const she = bob.page.locator(id("person-ada"));
    await she.waitFor({ timeout: 15000 });
    // ada asks her agent in its own channel; it stops on its step for her approval.
    await ada.page.goto(at("e2e", HOME));
    await send(ada.page, "a private plan for the readme");
    const mine = talk(ada.page, "a private plan for the readme");
    await mine.locator(id("ask-allow")).waitFor({ timeout: 15000 });
    // bob sees what it is doing right now, on her line -- never what she wrote.
    await she.filter({ hasText: "npm test" }).waitFor({ timeout: 15000 });
    assert.doesNotMatch(
      await bob.page.locator(id("team")).innerText(),
      /private plan/,
    );
    await shot(bob.page, "12-team");
    await mine.locator(id("ask-allow")).click();
    await mine
      .locator(`${id("run-state")}[data-state="done"]`)
      .waitFor({ timeout: 15000 });
    // Her page says what happened, in words, never ada's own.
    await she.click();
    await bob.page.waitForURL((u) => u.pathname === "/team/ada");
    await bob.page
      .locator(id("person-agents"))
      .locator(id("agent-ada.pod"))
      .waitFor();
    const done = bob.page
      .locator(id("activity-done"))
      .filter({ hasText: "finished in a direct message" })
      .first();
    await done.waitFor({ timeout: 15000 });
    assert.match(await done.innerText(), /npm test/);
    // The agent rewrote README.md and did not commit it: the feed lists no file for the run.
    assert.equal(await done.locator(id("activity-file")).count(), 0);
    assert.doesNotMatch(
      await bob.page.locator(id("person")).innerText(),
      /README\.md|private plan/,
    );
    // The system events (joins, status) are not in the way.
    assert.equal(await bob.page.locator(id("activity-agent")).count(), 0);
    await shot(bob.page, "15-activity");
    // Nothing is left of ada's first steps, on a server with no connectors: a phone's Home suggests what to ask.
    await ada.page.setViewportSize({ width: 390, height: 844 });
    await ada.page.goto(h.appUrl);
    await ada.page.locator(id("suggestion-0")).waitFor({ timeout: 15000 });
    assert.equal(await ada.page.locator(id("first-steps")).count(), 0);
    await ada.context.close();
    await bob.context.close();
  } finally {
    await agent.stop();
  }
});

// A 2x2 red PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwMDAwMDAAAAfAAH/0Q3fHQAAAABJRU5ErkJggg==",
  "base64",
);

const lastPrompt = (agent: AgentHandle, n = 1) =>
  until(async () => {
    const ps = agent.prompts();
    return ps.length >= n ? ps.at(-1) : null;
  }, "the agent to be prompted");

test("files: attach an image and a log, send them to my agent; it gets the image as an image and the log as a file; shown in place, downloaded as they are", async () => {
  const agent = await h.startAgent("ada.pod", { mode: "ask" });
  try {
    const ada = await signIn("ada");
    await ada.page.goto(at("e2e", HOME));
    await ada.page.locator(id("new-conversation")).waitFor({ timeout: 15000 });
    await ada.page.locator(id("composer-picker")).setInputFiles([
      { name: "shot.png", mimeType: "image/png", buffer: PNG },
      {
        name: "server.log",
        mimeType: "text/plain",
        buffer: Buffer.from("boom at line 3\n"),
      },
    ]);
    await ada.page
      .locator(`${id("pending-shot.png")}[data-status="ready"]`)
      .waitFor({ timeout: 15000 });
    await ada.page
      .locator(`${id("pending-server.log")}[data-status="ready"]`)
      .waitFor({ timeout: 15000 });
    await send(ada.page, "what broke here?");
    const mine = talk(ada.page, "what broke here?");
    // In the thread's first message: the image in place (it loads), the log as a download.
    await mine
      .locator(`${id("file-shot.png")} img`)
      .waitFor({ timeout: 15000 });
    await ada.page.waitForFunction(
      (sel) =>
        (document.querySelector(sel) as HTMLImageElement | null)
          ?.naturalWidth === 2,
      `[data-testid="file-shot.png"] img`,
      { timeout: 10000 },
    );
    const log = mine.locator(id("file-server.log"));
    assert.match(
      (await log.getAttribute("href")) ?? "",
      /^\/b\/e2e\/attachments\/[A-Za-z0-9_-]+$/,
    );
    const [download] = await Promise.all([
      ada.page.waitForEvent("download"),
      log.click(),
    ]);
    assert.equal(download.suggestedFilename(), "server.log");
    assert.equal(
      readFileSync(await download.path(), "utf8"),
      "boom at line 3\n",
    );
    await shot(ada.page, "17-files");
    // The agent got both.
    const p = await lastPrompt(agent);
    assert.match(p.text, /what broke here\?/);
    assert.match(p.text, /ada attached 2 files:/);
    assert.match(p.text, /server\.log \(text\/plain, 1 KB\) saved at /);
    assert.deepEqual(p.images, [{ mimeType: "image/png", bytes: PNG.length }]);
    // A message can be its file alone; a file over what the board takes is refused before it is sent.
    await ada.page
      .locator(id("thread-composer-picker"))
      .setInputFiles([
        { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") },
      ]);
    await ada.page
      .locator(`${id("pending-notes.txt")}[data-status="ready"]`)
      .waitFor({ timeout: 15000 });
    await ada.page.locator(id("thread-composer-send")).click();
    await ada.page.locator(id("file-notes.txt")).waitFor({ timeout: 15000 });
    await ada.page.locator(id("thread-composer-picker")).setInputFiles([
      {
        name: "huge.bin",
        mimeType: "application/octet-stream",
        buffer: Buffer.alloc(4 * 1024 * 1024 + 1),
      },
    ]);
    const refused = ada.page.locator(
      `${id("pending-huge.bin")}[data-status="failed"]`,
    );
    await refused.waitFor({ timeout: 15000 });
    assert.match(await refused.innerText(), /at most 4\.0 MB/);
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

test("voice: record a voice note, what was said goes in the message, my agent reads it; dictation types what I say", async () => {
  const agent = await h.startAgent("ada.pod", { mode: "ask" });
  try {
    const ada = await signIn("ada");
    await ada.context.grantPermissions(["microphone"]);
    // Headless Chromium has no speech service: a recognizer that hears one phrase.
    await ada.context.addInitScript(() => {
      class FakeRecognition {
        declare onresult?: (event: {
          resultIndex: number;
          results: unknown[];
        }) => void;
        declare onend?: () => void;
        start() {
          setTimeout(() => {
            const result = Object.assign(
              [{ transcript: "please check the build" }],
              { isFinal: true },
            );
            this.onresult?.({ resultIndex: 0, results: [result] });
          }, 200);
        }
        stop() {
          setTimeout(() => this.onend && this.onend(), 0);
        }
      }
      Object.assign(window, { SpeechRecognition: FakeRecognition });
    });
    await ada.page.goto(at("e2e", HOME));
    await ada.page.locator(id("new-conversation")).waitFor({ timeout: 15000 });
    await ada.page.locator(id("composer-voice")).click();
    await ada.page
      .locator(id("composer-recording"))
      .waitFor({ timeout: 10000 });
    await ada.page
      .locator(id("composer-voice-words"))
      .filter({ hasText: "please check the build" })
      .waitFor({ timeout: 10000 });
    await ada.page.waitForTimeout(1200);
    await shot(ada.page, "18-recording");
    await ada.page.locator(id("composer-voice-done")).click();
    const chip = ada.page.locator('[data-testid^="pending-voice-note-"]');
    await chip
      .and(ada.page.locator('[data-status="ready"]'))
      .waitFor({ timeout: 15000 });
    assert.match(await chip.innerText(), /Voice note 0:0[1-9]/);
    // What was said is the message's text, still mine to correct before it goes.
    assert.equal(
      await ada.page.locator(id("composer")).inputValue(),
      "please check the build",
    );
    await ada.page.locator(id("composer-send")).click();
    // In the thread's first message: a player, and the words.
    const mine = talk(ada.page, "please check the build");
    const note = mine.locator('[data-testid^="file-voice-note-"]');
    await note.waitFor({ timeout: 15000 });
    assert.equal(await note.locator("audio").count(), 1);
    await shot(ada.page, "19-voice");
    // The agent reads what was said, and has the recording as a file.
    const p = await lastPrompt(agent);
    assert.match(p.text, /\nplease check the build\n/);
    assert.match(
      p.text,
      /ada attached 1 file:\n- voice-note-\d+\.\w+ \(audio\//,
    );
    // Dictation: what I say becomes the message's text.
    await ada.page.locator(id("thread-composer-dictate")).click();
    await ada.page.waitForFunction(
      (sel) =>
        (
          document.querySelector(sel) as
            | HTMLTextAreaElement
            | HTMLInputElement
            | null
        )?.value === "please check the build",
      id("thread-composer"),
      { timeout: 10000 },
    );
    await ada.page.locator(id("thread-composer-dictate")).click();
    assert.equal(
      await ada.page
        .locator(id("thread-composer-dictate"))
        .getAttribute("aria-pressed"),
      "false",
    );
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

test("sign in and out: with no session the app lands on the sign-in screen (a sentence and the button); signing out in You comes back to it", async () => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 800 },
  });
  const page = await context.newPage();
  await page.goto(`${h.appUrl}/boards/e2e/c/team`);
  await page.waitForURL((u) => u.pathname === "/login", { timeout: 15000 });
  assert.match(
    new URL(page.url()).search,
    /next=/,
    "the deep link is kept for after sign-in",
  );
  assert.equal(await page.locator(id("login-github")).isVisible(), true);
  assert.match(
    await page.locator(id("login")).innerText(),
    /Sign in with GitHub to reach your team\./,
  );
  assert.equal(
    await page.locator(id("login")).locator("h2").count(),
    0,
    "one sentence and the button, no second heading",
  );
  await context.close();
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.page.goto(`${h.appUrl}/you`);
  await ada.page.locator(id("sign-out")).click();
  await ada.page.waitForURL((u) => u.pathname === "/login", { timeout: 15000 });
  await ada.page.locator(id("login-github")).waitFor();
  assert.equal(
    await ada.page.locator(id("login-signed-in")).count(),
    0,
    "signed out for good: the cookie is gone",
  );
  await ada.context.close();
});

test("the connection drops and comes back: a banner says so in words, a send says what to do, and what was missed arrives", async () => {
  const ada = await signIn("ada");
  await ada.page.goto(at("e2e", "team"));
  await message(ada.page, "hello team")
    .locator(id("msg-body"))
    .waitFor({ timeout: 15000 });
  await ada.context.setOffline(true);
  h.dropConnections();
  await ada.page.locator(id("offline")).waitFor({ timeout: 30000 });
  assert.equal(
    (await ada.page.locator(id("offline")).textContent())?.trim(),
    "Reconnecting. New messages appear when you are back online.",
  );
  // A send while offline is not lost, and what to do is a sentence, never a code: nothing came back, so it
  // is not known whether it went (it did not), and Retry is safe because the post keeps its one key.
  await send(ada.page, "sent while offline");
  const unsure = ada.page.locator(id("send-unknown"));
  await unsure.waitFor({ timeout: 30000 });
  assert.equal(
    await unsure.locator("span").first().innerText(),
    "We could not tell if this was sent. Try again: it will not post twice.",
  );
  await h.board("cy").post("team", "posted while ada was away");
  await ada.context.setOffline(false);
  await ada.page
    .locator(id("offline"))
    .waitFor({ state: "detached", timeout: 60000 });
  await message(ada.page, "posted while ada was away")
    .locator(id("msg-body"))
    .waitFor({ timeout: 30000 });
  await ada.page.locator(id("send-retry")).click();
  await message(ada.page, "sent while offline")
    .locator(id("msg-body"))
    .waitFor({ timeout: 15000 });
  await ada.page.locator(id("msg-pending")).waitFor({ state: "detached" });
  assert.equal(
    await message(ada.page, "sent while offline").count(),
    1,
    "one message, however many tries",
  );
  await ada.context.close();
});

test("a channel or a thread that is not there says so in words, with a way out; a board that is not there too", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.page.goto(`${h.appUrl}/boards/e2e/c/nowhere/at/all?thread=999999`);
  const text = await ada.page.locator("main").innerText({ timeout: 15000 });
  assert.doesNotMatch(text, /HTTP|\b404\b|not_found|undefined/);
  await ada.page.goto(`${h.appUrl}/boards/e2e/c/team?thread=999999`);
  await ada.page.locator(id("thread-missing")).waitFor({ timeout: 15000 });
  assert.doesNotMatch(
    await ada.page.locator("main").innerText(),
    /HTTP|\b404\b|not_found|undefined/,
  );
  await ada.page.locator(id("thread-missing")).getByRole("button").click();
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#team" })
    .waitFor({ timeout: 15000 });
  await ada.page.goto(`${h.appUrl}/nothing/here`);
  await ada.page.locator(id("not-found")).waitFor({ timeout: 10000 });
  await ada.page.locator(id("not-found")).getByRole("button").click();
  await ada.page.locator(id("sidebar")).waitFor({ timeout: 15000 });
  await ada.context.close();
});

test("notifications: You says what is true, and turns them on; for a person who never answered it says not on", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.context.grantPermissions(["notifications"]);
  await ada.page.addInitScript(() => {
    // headless Chromium keeps the permission 'default' until asked: ask answers granted
    const asked = () => (
      localStorage.setItem("e2e.granted", "1"),
      Promise.resolve("granted")
    );
    Object.defineProperty(Notification, "requestPermission", { value: asked });
    Object.defineProperty(Notification, "permission", {
      get: () => (localStorage.getItem("e2e.granted") ? "granted" : "default"),
    });
  });
  await ada.page.goto(`${h.appUrl}/you`);
  await ada.page
    .locator(`${id("notifications")}[data-notify="ask"][aria-checked="false"]`)
    .click({ timeout: 15000 });
  await ada.page
    .locator(`${id("notifications")}[data-notify="on"][aria-checked="true"]`)
    .waitFor({ timeout: 15000 });
  await ada.page.reload();
  await ada.page
    .locator(`${id("notifications")}[data-notify="on"][aria-checked="true"]`)
    .waitFor({ timeout: 15000 });
  // Quiet: one tap, kept by the gateway (so it is there on the next device too), and ended by one.
  await ada.page.locator(id("quiet-tomorrow")).click();
  await ada.page
    .locator(id("quiet-until"))
    .filter({ hasText: /^Quiet until \w+day/ })
    .waitFor({ timeout: 15000 });
  await ada.page.reload();
  await ada.page.locator(id("quiet-until")).waitFor({ timeout: 15000 });
  await ada.page.locator(id("quiet-end")).click();
  await ada.page.locator(id("quiet-tomorrow")).waitFor({ timeout: 15000 });
  await ada.context.close();
});

test("what a person reads is at least 16px on a phone, and every control is a finger wide (44px), with a word beside any icon", async () => {
  const ada = await signIn("ada", { width: 390, height: 800 });
  await ada.page.goto(at("e2e", "team"));
  await ada.page.locator(id("msg-body")).first().waitFor({ timeout: 15000 });
  const sizes = await ada.page
    .locator(id("msg-body"))
    .evaluateAll((els) =>
      els.map((e) => parseFloat(getComputedStyle(e).fontSize)),
    );
  assert.ok(
    sizes.length && sizes.every((n) => n >= 16),
    `message text is ${sizes} px`,
  );
  const small = async (sel: string) =>
    ada.page
      .locator(sel)
      .evaluateAll((els) =>
        els
          .filter((e) => e.getBoundingClientRect().height < 43.5)
          .map(
            (e) =>
              e.getAttribute("data-testid") ||
              (e.textContent || "").trim().slice(0, 20),
          ),
      );
  await ada.page.goto(h.appUrl);
  await ada.page.locator(id("sidebar")).waitFor();
  assert.deepEqual(
    await small(
      '[data-testid="sidebar"] button, [data-testid="tabbar"] button',
    ),
    [],
    "buttons under 44px on Home",
  );
  assert.deepEqual(
    await ada.page.locator(`${id("tabbar")} button`).allInnerTexts(),
    ["Home", "Team", "You"],
    "three places, a word each",
  );
  await ada.page.locator(id("tab-team")).click();
  assert.equal(
    (await ada.page.locator(id("new-channel")).innerText())
      .trim()
      .toLowerCase(),
    "new",
    "the + has its word",
  );
  const rows = await ada.page
    .locator('[data-testid^="channel-"] >> nth=0')
    .evaluate((el) =>
      parseFloat(
        getComputedStyle(el.querySelector("span span") || el).fontSize,
      ),
    );
  assert.ok(rows >= 16, `a channel row's name is ${rows}px`);
  // Every icon-only button has a name for a screen reader.
  await ada.page.goto(at("e2e", "team"));
  const unnamed = await ada.page
    .locator("button")
    .evaluateAll((els) =>
      els
        .filter(
          (e) =>
            !(e.textContent || "").trim() &&
            !e.getAttribute("aria-label") &&
            !e.getAttribute("title"),
        )
        .map((e) => e.getAttribute("data-testid") || e.outerHTML.slice(0, 60)),
    );
  assert.deepEqual(unnamed, [], "icon-only buttons without a name");
  await ada.context.close();
});

// LAST: it makes a second board, and the tests above run with one.
test("another board: made from the board menu with one board, it has its own channels; the menu then lists both", async () => {
  const ada = await signIn("ada");
  await ada.page.goto(h.appUrl);
  await ada.page.locator(id("tab-you")).click();
  await ada.page.locator(id("board-switcher")).click();
  assert.equal(
    await ada.page.locator('[data-testid^="board-"][role="menuitem"]').count(),
    1,
    "the one board is listed",
  );
  await ada.page.locator(id("menu-new-board")).click();
  await ada.page.locator(id("new-name")).fill("Design Lab");
  assert.equal(
    await ada.page.locator(id("new-hint")).innerText(),
    "The name will be design-lab.",
  );
  await ada.page.locator(id("new-submit")).click();
  // A new space opens on its Team; Home stays the one with my agent, whichever space is chosen.
  await ada.page.locator(id("no-channels")).waitFor({ timeout: 10000 });
  // (the sheet fades out; the next one is opened once it is gone)
  await ada.page.locator('[role="dialog"]').waitFor({ state: "detached" });
  assert.equal(new URL(ada.page.url()).pathname, "/boards/design-lab/team");
  assert.equal(await ada.page.locator(id("tasks")).count(), 0);
  await ada.page.locator(id("home-elsewhere-open")).click();
  await ada.page.waitForURL((u) => u.pathname === "/boards/e2e");
  await ada.page.locator(id("ask-new")).waitFor();
  assert.equal(await ada.page.locator(id("home-elsewhere")).count(), 0);
  await ada.page.locator(id("tab-team")).click();
  await ada.page.locator(id("no-channels")).waitFor();
  assert.equal(new URL(ada.page.url()).pathname, "/boards/design-lab/team");
  assert.equal(
    await ada.page.locator(id("channel-team")).count(),
    0,
    "none of the first board's channels",
  );
  // A channel and a thread of its own; the first board never hears of them.
  await ada.page.locator(id("new-channel")).click();
  await ada.page.locator(id("new-name")).fill("sketches");
  await ada.page.locator(id("new-submit")).click();
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#sketches" })
    .waitFor();
  await send(ada.page, "the first sketch");
  await message(ada.page, "the first sketch").locator(id("msg-body")).waitFor();
  assert.equal(
    (await h.board("ada")("GET", "/threads?text=sketch")).data.threads.length,
    0,
  );
  const made = (
    (await (
      await fetch(`${h.gwUrl}/b`, { headers: { authorization: "Bearer ada" } })
    ).json()) as { boards: { name: string; creator: string }[] }
  ).boards;
  assert.deepEqual(
    made.map((b) => [b.name, b.creator]),
    [
      ["design-lab", "ada"],
      ["e2e", "root"],
    ],
  );
  // Two boards: the menu lists both, a tick on this one, and takes me back.
  await ada.page.locator(id("tab-you")).click();
  assert.match(
    await ada.page.locator(id("board-name")).innerText(),
    /^design-lab$/i,
  );
  await ada.page.locator(id("board-switcher")).click();
  await ada.page.locator(id("board-design-lab")).waitFor();
  await ada.page.locator(id("board-e2e")).click();
  await ada.page.waitForURL((u) => /^\/boards\/e2e(\/|$)/.test(u.pathname), {
    timeout: 10000,
  });
  await ada.page.locator(id("tab-team")).click();
  await ada.page.locator(id("channel-team")).waitFor({ timeout: 10000 });
  // `/` is Home, on the board my agent answers on.
  await ada.page.goto(h.appUrl);
  await ada.page.waitForURL((u) => /^\/boards\/e2e(\/|$)/.test(u.pathname), {
    timeout: 10000,
  });
  // A board that is not there says so.
  await ada.page.goto(`${h.appUrl}/boards/nope`);
  await ada.page
    .locator(id("board-missing"))
    .filter({ hasText: "We can’t find a space named nope" })
    .waitFor({ timeout: 10000 });
  await ada.context.close();
});

// A review as the gateway's own test opens one (apps/gateway/test/reviews.test.ts): a removed `--- ` line
// inside a hunk, a new file, and a path that looks like a secret, listed with no lines.
const REVIEW_PATCH = [
  "diff --git a/src/a.js b/src/a.js",
  "index 1111111..2222222 100644",
  "--- a/src/a.js",
  "+++ b/src/a.js",
  "@@ -1,3 +1,4 @@",
  " one",
  "-two",
  "--- not a header",
  "+two!",
  "+three",
  "+four",
  "diff --git a/README.md b/README.md",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/README.md",
  "@@ -0,0 +1,2 @@",
  "+# hi",
  "+there",
  "",
].join("\n");
const REVIEW_FILES = [
  { path: "src/a.js", status: "M", added: 3, removed: 2 },
  { path: "README.md", status: "A", added: 2, removed: 0 },
  { path: "config/.env", status: "M", added: 1, removed: 1 },
];

test("a review: my agent opens one, it waits on me; it says in plain words what it does, its code is a tap away; my comment and my words go to my agent; bob sees it live", async () => {
  const opened = await h.as("ada.pod")("POST", "/reviews", {
    repo: "web",
    title: "Faster start",
    summary: "The first screen shows **at once**. I tried it ten times.",
    base: "main",
    head: "a".repeat(40),
    patch: REVIEW_PATCH,
    files: REVIEW_FILES,
    pr_url: "https://example.com/web/pull/7",
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const rv = opened.data;
  const ada = await signIn("ada");
  const bob = await signIn("bob");

  // It waits on ada (her agent asked, naming nobody): ONE line of her Home, counted. bob is not asked.
  await ada.page.goto(h.appUrl);
  const waits = ada.page
    .locator(id("home-needs"))
    .locator("li")
    .filter({ hasText: "Faster start" });
  await waits.waitFor({ timeout: 15000 });
  assert.equal(await waits.count(), 1);
  assert.equal(
    await ada.page.locator(id("home")).getByText("Faster start").count(),
    1,
    "the review is one line",
  );
  await ada.page.locator(id("tab-home-count")).waitFor();
  await waits.locator("button").first().click();
  // The page: its range, its link, its files; the secret-looking file is listed and withheld.
  await ada.page.waitForURL((u) => u.pathname === `/reviews/${rv.id}`);
  await ada.page.locator(id(`review-${rv.id}`)).waitFor({ timeout: 15000 });
  // What it does, in words; no line of code until she asks for it, and then it stays open.
  assert.equal(
    await ada.page.locator(id("review-summary")).innerText(),
    "The first screen shows at once. I tried it ten times.",
  );
  assert.equal(await ada.page.locator(id("review-code")).count(), 0);
  await ada.page.locator(id("review-see-code")).click();
  assert.equal(
    await ada.page.locator(id("review-range")).innerText(),
    `web main…${"a".repeat(7)}`,
  );
  assert.equal(
    await ada.page.locator(id("review-link")).getAttribute("href"),
    "https://example.com/web/pull/7",
  );
  await ada.page
    .locator(id("review-tree"))
    .locator(id("review-tree-config/.env"))
    .waitFor();
  assert.match(
    await ada.page.locator(id("review-withheld-config/.env")).innerText(),
    /Hidden, because it looks like a password or key/,
  );
  // A removed line that reads like a header is a line of the change.
  await ada.page
    .locator(id("review-diff-src/a.js"))
    .getByText("-- not a header")
    .waitFor();

  // Two columns on a wide screen.
  assert.equal(
    await ada.page
      .locator(id("review-diff-src/a.js"))
      .getAttribute("data-layout"),
    "split",
  );

  // A file marked viewed folds away, and stays marked on a reload.
  await ada.page.locator(id("review-viewed-README.md")).check();
  await ada.page
    .locator(id("review-diff-README.md"))
    .waitFor({ state: "detached" });
  assert.match(
    await ada.page.locator(id("review-viewed-count")).innerText(),
    /^1 of 3 viewed$/,
  );

  // Nothing said yet: the agent cannot be asked for changes without being told what.
  await ada.page.locator(id("review-decide-changes_requested")).click();
  assert.equal(
    await ada.page.locator(id("review-ask-send")).isDisabled(),
    true,
  );
  await ada.page.keyboard.press("Escape");
  await ada.page.locator(id("review-note")).waitFor({ state: "detached" });
  assert.equal(
    await ada.page.locator(id("review-comment-only")).count(),
    0,
    "nothing to send",
  );

  // A tap on a line's number opens a draft there; the draft stays in this browser until she sends it.
  await ada.page.locator(id("line-src/a.js-new-3")).click();
  await ada.page.locator(id("review-draft-input")).fill("why three?");
  await ada.page.locator(id("review-draft-save")).click();
  await ada.page
    .locator(id("review-draft"))
    .filter({ hasText: "why three?" })
    .waitFor();
  assert.equal(
    (await h.as("ada")("GET", `/reviews/${rv.id}`)).data.comments.length,
    0,
    "a draft is nobody's but mine",
  );
  await ada.page.reload();
  await ada.page
    .locator(id("review-draft"))
    .filter({ hasText: "why three?" })
    .waitFor({ timeout: 15000 });
  assert.equal(
    await ada.page.locator(id("review-viewed-README.md")).isChecked(),
    true,
  );
  // The messages of the agent's channel about this review:
  const aboutIt = async () =>
    (
      (
        await h.board("ada")(
          "GET",
          `/messages?channel=${encodeURIComponent(HOME)}&limit=200`,
        )
      ).data.messages || []
    ).filter((m) => m.labels && m.labels.review === rv.id);
  assert.equal((await aboutIt()).length, 0);
  // Only the comment: it stands on the line, and the agent that wrote the change is told.
  await ada.page.locator(id("review-comment-only")).click();
  const thread = ada.page
    .locator(id("review-thread"))
    .filter({ hasText: "why three?" });
  await thread.waitFor({ timeout: 15000 });
  assert.equal(await ada.page.locator(id("review-draft")).count(), 0);
  const posted = (await h.as("ada")("GET", `/reviews/${rv.id}`)).data.comments;
  assert.deepEqual(
    posted.map((c) => [c.revision, c.path, c.side, c.line, c.body, c.author]),
    [[1, "src/a.js", "new", 3, "why three?", "ada"]],
  );
  await thread.locator(id("review-comment-sent")).waitFor({ timeout: 15000 });
  const [told] = await aboutIt();
  assert.ok(told, "the agent was told");
  assert.match(told.text, /src\/a\.js:3[^]*> why three\?/);
  // bob, on the same review, sees the comment arrive.
  await bob.page.goto(`${h.appUrl}/reviews/${rv.id}`);
  await bob.page.locator(id("review-see-code")).click();
  await bob.page
    .locator(id("review-thread"))
    .filter({ hasText: "why three?" })
    .waitFor({ timeout: 15000 });

  // Changes are asked for in her own words, and what the agent was sent before is not sent again.
  await ada.page.locator(id("review-decide-changes_requested")).click();
  await ada.page.locator(id("review-note")).fill("Show a picture first.");
  await ada.page.locator(id("review-ask-send")).click();
  await ada.page
    .locator(id("review-state"))
    .and(ada.page.locator('[data-state="changes_requested"]'))
    .waitFor({ timeout: 15000 });
  await bob.page
    .locator(id("review-person-ada"))
    .filter({ hasText: "Show a picture first." })
    .waitFor({ timeout: 15000 });
  const words = (await aboutIt()).filter((m) => m.id !== told.id);
  assert.equal(words.length, 1, "one more message");
  assert.match(words[0]?.text ?? "", /> Show a picture first\./);
  assert.doesNotMatch(words[0]?.text ?? "", /why three/);

  // It waits on her agent now: gone from what needs her.
  await waits.waitFor({ state: "detached", timeout: 15000 });

  // Approve: one press, and the agent is told nothing more.
  await ada.page.locator(id("review-decide-approved")).click();
  await ada.page
    .locator(id("review-state"))
    .and(ada.page.locator('[data-state="approved"]'))
    .waitFor({ timeout: 15000 });
  assert.equal(
    (await h.as("ada")("GET", `/reviews/${rv.id}`)).data.state,
    "approved",
  );
  assert.equal((await aboutIt()).length, 2, "no message more");
  // Ada's page says what happened to it, and a line opens the review.
  await bob.page.goto(`${h.appUrl}/team/ada`);
  const opened_ = bob.page
    .locator(id("activity-review"))
    .filter({ hasText: "asked for a review: Faster start" });
  await opened_.waitFor({ timeout: 15000 });
  await bob.page
    .locator(id("activity-review"))
    .filter({ hasText: "approved a review" })
    .first()
    .waitFor({ timeout: 15000 });
  await opened_.locator(id("activity-link")).click();
  await bob.page.waitForURL((u) => u.pathname === `/reviews/${rv.id}`);

  // On a phone: the words first, the code in one column with no tree beside it.
  const phone = await signIn("bob", { width: 390, height: 844 });
  await phone.page.goto(`${h.appUrl}/reviews/${rv.id}`);
  await phone.page.locator(id("review-summary")).waitFor({ timeout: 15000 });
  await phone.page.locator(id("review-see-code")).click();
  await phone.page
    .locator(id("review-diff-src/a.js"))
    .and(phone.page.locator('[data-layout="unified"]'))
    .waitFor({ timeout: 15000 });
  assert.equal(await phone.page.locator(id("review-tree")).count(), 0);
  const width = await phone.page.evaluate(
    () => document.documentElement.scrollWidth,
  );
  assert.ok(width <= 390, `the page is no wider than the phone (${width}px)`);
  await phone.context.close();
  await ada.context.close();
  await bob.context.close();
});

test("two people on one review: each sees the other here and what they viewed, and it is approved once both asked approved", async () => {
  const opened = await h.as("ada.pod")("POST", "/reviews", {
    repo: "web",
    title: "Smaller start",
    base: "main",
    head: "b".repeat(40),
    patch: REVIEW_PATCH,
    files: REVIEW_FILES,
    reviewers: ["ada", "bob"],
  });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const rv = opened.data;
  const ada = await signIn("ada");
  const bob = await signIn("bob");
  for (const { page } of [ada, bob]) {
    await page.goto(`${h.appUrl}/reviews/${rv.id}`);
    await page.locator(id("review-see-code")).click({ timeout: 15000 });
  }
  const person = (page: typeof ada.page, login: string) =>
    page.locator(id(`review-person-${login}`));
  const here = (page: typeof ada.page, login: string, is: boolean) =>
    person(page, login)
      .and(page.locator(`[data-here="${is}"]`))
      .waitFor({ timeout: 15000 });
  await here(ada.page, "bob", true);
  await here(bob.page, "ada", true);
  await ada.page
    .locator(id("review-file-people-src/a.js"))
    .filter({ hasText: "bob here now" })
    .waitFor({ timeout: 15000 });

  // bob views a file: ada reads it without a reload, and her own mark stays hers.
  await bob.page.locator(id("review-viewed-README.md")).check();
  await ada.page
    .locator(id("review-file-people-README.md"))
    .filter({ hasText: "Viewed by bob" })
    .waitFor({ timeout: 15000 });
  assert.equal(
    await ada.page.locator(id("review-viewed-README.md")).isChecked(),
    false,
  );
  assert.equal(
    await ada.page.locator(id("review-viewed-count")).innerText(),
    "0 of 3 viewed, 1 with the team",
  );

  // One of the two approves: it is still open, and says who it waits for.
  await bob.page.locator(id("review-decide-approved")).click();
  await person(ada.page, "bob")
    .and(ada.page.locator('[data-decision="approved"]'))
    .waitFor({ timeout: 15000 });
  assert.match(await person(ada.page, "ada").innerText(), /has not decided/);
  await ada.page
    .locator(id("review-state"))
    .and(ada.page.locator('[data-state="open"]'))
    .waitFor();
  await ada.page.locator(id("review-decide-approved")).click();
  await bob.page
    .locator(id("review-state"))
    .and(bob.page.locator('[data-state="approved"]'))
    .waitFor({ timeout: 15000 });

  await shot(ada.page, "review-together");
  // A page that closes is not here any more.
  await bob.context.close();
  await here(ada.page, "bob", false);
  await ada.context.close();
});
