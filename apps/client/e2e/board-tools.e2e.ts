// apps/client/e2e/board-tools.e2e.ts -- what a board has beyond its messages, in a
// real browser against a real gateway: tasks (add, take, finish, seen live by a
// second person), who can read a channel (make private, add, remove, open again),
// the apps that post into a channel through a secret address, and a thread longer
// than one read. ada made the workspace's board, so she manages it; bob is an
// ordinary member.
//
//   pnpm run build && pnpm run test:e2e

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { id, openAs, until } from "./steps.ts";

import { launchBrowser, startHarness, CLIENT } from "./harness.ts";
import type { Harness } from "./harness.ts";

let h: Harness;
let browser: Browser;

before(async () => {
  assert.ok(
    existsSync(path.join(CLIENT, "dist", "index.html")),
    "build the app first: pnpm run build",
  );
  h = await startHarness({
    owner: "ada",
    gateway: {
      secrets: {
        GATEWAY_BROKER_SECRET: "a-broker-secret-of-at-least-32-characters!",
      },
    },
  });
  browser = await launchBrowser(chromium);
});

after(async () => {
  await browser?.close();
  await h?.stop();
});

const signIn = (user: string) => openAs(browser, h, user);

const ada = () => h.board("ada");
const bob = () => h.board("bob");
// A task's row, by what it says (a row is the one `li` whose test id is `task-<id>`).
const taskRow = (page: Page, text: string) =>
  page.locator('li[data-testid^="task-"]').filter({ hasText: text });

test("tasks: ada adds one, bob sees it at once and takes it, ada sees who has it, bob finishes it with a note", async () => {
  await ada().post("work", "a channel for the work");
  const a = await signIn("ada");
  const b = await signIn("bob");
  await a.page.goto(`${h.appUrl}/boards/e2e/team`);
  await b.page.goto(`${h.appUrl}/boards/e2e/team`);
  await a.page.locator(id("task-new")).waitFor();
  await b.page.locator(id("task-new")).waitFor();

  // ada adds a task in #work.
  await a.page.locator(id("task-new")).click();
  await a.page.locator(id("new-task-text")).fill("Write the release notes");
  await a.page.locator(id("new-task-submit")).click();
  await taskRow(a.page, "Write the release notes").waitFor();
  assert.equal(
    await taskRow(a.page, "Write the release notes")
      .locator('[data-testid^="task-state-"]')
      .innerText(),
    "Not started",
  );

  // bob did nothing and has it: the board's feed brought it.
  const brow = taskRow(b.page, "Write the release notes");
  await brow.waitFor();
  assert.equal(await brow.locator('[data-testid^="task-take-"]').count(), 1);

  // bob takes it; ada sees "Taken by bob" without touching anything, and no Take button.
  await brow.locator('[data-testid^="task-take-"]').click();
  await until(
    async () =>
      /bob is on it/.test(
        await taskRow(a.page, "Write the release notes").innerText(),
      ),
    "ada to see the task taken",
  );
  assert.equal(
    await taskRow(a.page, "Write the release notes")
      .locator('[data-testid^="task-take-"]')
      .count(),
    0,
  );
  assert.match(await brow.innerText(), /You are on it/);

  // bob finishes it with a note: it leaves the list, and is there with the note once what is done is asked for.
  await taskRow(b.page, "Write the release notes")
    .locator('[data-testid^="task-finish-"]')
    .click();
  await b.page.locator(id("finish-text")).fill("Sent to the channel");
  await b.page.locator(id("finish-submit")).click();
  await taskRow(b.page, "Write the release notes").waitFor({
    state: "detached",
  });
  await taskRow(a.page, "Write the release notes").waitFor({
    state: "detached",
  });
  await a.page.locator(id("tasks-done")).click();
  const done = taskRow(a.page, "Write the release notes");
  await done.waitFor();
  await until(
    async () => /Result: Sent to the channel/.test(await done.innerText()),
    "the note to arrive",
  );
  assert.equal(
    await done.locator('[data-testid^="task-state-"]').innerText(),
    "Done",
  );

  // A tap on the words opens the thread in its channel.
  await done.locator('[data-testid^="task-open-"]').click();
  await a.page.waitForURL(/\/boards\/e2e\/c\/work\?thread=/);
  await a.context.close();
  await b.context.close();
});

test("tasks: one that someone else took first says so, and offers nothing", async () => {
  const made = await ada()("POST", "/tasks", {
    channel: "work",
    text: "Fix the flaky test",
  });
  assert.equal(made.status, 201);
  const b = await signIn("bob");
  await b.page.goto(`${h.appUrl}/boards/e2e/team`);
  const row = taskRow(b.page, "Fix the flaky test");
  await row.waitFor();
  // ada takes it from the API while bob's page still offers Take.
  assert.equal(
    (await ada()("POST", `/tasks/${made.data.task.id}/claim`, { lease: 600 }))
      .status,
    200,
  );
  await until(
    async () => /ada is on it/.test(await row.innerText()),
    "bob to see ada has it",
  );
  assert.equal(await row.locator('[data-testid^="task-take-"]').count(), 0);
  await b.context.close();
});

test("a read-only channel: others read, react and hear of it on Home, and only the people added write", async () => {
  await ada().post("announcements", "Office closed on Monday");
  const a = await signIn("ada");
  await a.page.goto(`${h.appUrl}/boards/e2e/access?of=announcements`);
  await a.page.locator(id("access-read-only")).click();
  await a.page.locator(id("access-read-only-yes")).click();
  await a.page
    .locator(id("access-state"), { hasText: /^Read only\./ })
    .waitFor();

  const b = await signIn("bob");
  await b.page.goto(`${h.appUrl}/boards/e2e/c/announcements`);
  await b.page.getByText("Office closed on Monday").waitFor();
  await b.page.locator(id("only-some")).waitFor();
  assert.equal(await b.page.locator(id("composer")).count(), 0);

  // the next post waits on bob's Home until he opens the channel
  await b.page.goto(h.appUrl);
  await ada().post("announcements", "Open again on Tuesday");
  const news = b.page.locator(id("need-news:announcements"));
  await news.waitFor();
  assert.match(await news.innerText(), /1 new post/);
  await news.click();
  await b.page.getByText("Open again on Tuesday").waitFor();
  await b.page.goto(h.appUrl);
  await b.page.locator(id("home")).waitFor();
  await until(async () => (await news.count()) === 0, "the line to leave Home");

  // added, he writes there
  await a.page.locator(id("access-login")).fill("bob");
  await a.page.locator(id("access-add-submit")).click();
  await a.page.locator(id("reader-bob")).waitFor();
  await b.page.goto(`${h.appUrl}/boards/e2e/c/announcements`);
  await b.page.locator(id("composer")).waitFor();
  await a.context.close();
  await b.context.close();
});

test("a channel can be made private, a person added and taken away, and it can be opened again", async () => {
  await ada().post("secret", "the plan");
  const a = await signIn("ada");
  await a.page.goto(`${h.appUrl}/boards/e2e/c/secret`);
  // the way in is the settings button in the channel's header
  await a.page.locator(id("channel-settings")).click();
  await a.page.waitForURL(/\/boards\/e2e\/access\?of=secret/);
  await a.page.locator(id("access-state")).waitFor();
  assert.match(await a.page.locator(id("access-state")).innerText(), /^Open\./);
  assert.ok(
    (await bob()("GET", "/channels")).data.channels.some(
      (c) => c.path === "secret",
    ),
    "bob sees it while it is open",
  );

  // make private: asks first, then it is done
  await a.page.locator(id("access-close")).click();
  await a.page.locator(id("access-close-yes")).click();
  await until(
    async () =>
      /^Private\./.test(
        await a.page
          .locator(id("access-state"))
          .innerText()
          .catch(() => ""),
      ),
    "it to be private",
  );
  assert.equal(await a.page.locator(id("reader-ada")).count(), 1);
  assert.equal(
    await a.page.locator(id("reader-remove-ada")).count(),
    0,
    "nobody removes themselves",
  );
  assert.equal(
    (await bob()("GET", "/channels")).data.channels.some(
      (c) => c.path === "secret",
    ),
    false,
    "bob no longer sees it",
  );

  // add bob: he sees it and its words
  await a.page.locator(id("access-login")).fill("@Bob");
  await a.page.locator(id("access-add-submit")).click();
  await a.page.locator(id("reader-bob")).waitFor();
  assert.ok(
    (await bob()("GET", "/channels")).data.channels.some(
      (c) => c.path === "secret",
    ),
  );
  assert.ok(
    (await bob()("GET", "/messages?channel=secret")).data.messages.some(
      (m) => m.text === "the plan",
    ),
  );

  // a name that is not one is refused before anything is sent
  await a.page.locator(id("access-login")).fill("not a name");
  await a.page.locator(id("access-add-submit")).click();
  await a.page.locator(id("access-problem")).waitFor();
  await a.page.locator(id("access-login")).fill("");

  // take bob away: he is out again
  await a.page.locator(id("reader-remove-bob")).click();
  await a.page.locator(id("reader-bob")).waitFor({ state: "detached" });
  assert.equal(
    (await bob()("GET", "/channels")).data.channels.some(
      (c) => c.path === "secret",
    ),
    false,
  );

  // open it again: it is open, bob sees it
  await a.page.locator(id("access-open")).click();
  await a.page.locator(id("access-open-yes")).click();
  await until(
    async () =>
      /^Open\./.test(
        await a.page
          .locator(id("access-state"))
          .innerText()
          .catch(() => ""),
      ),
    "it to be open",
  );
  assert.ok(
    (await bob()("GET", "/channels")).data.channels.some(
      (c) => c.path === "secret",
    ),
  );
  await a.context.close();
});

test("someone who does not manage the channel is told so and offered nothing", async () => {
  const b = await signIn("bob");
  await b.page.goto(`${h.appUrl}/boards/e2e/access?of=work`);
  await b.page.locator(id("access-not-yours")).waitFor();
  assert.equal(await b.page.locator(id("access-close")).count(), 0);
  await b.context.close();
});

test("an app that posts into a channel: made, its address shown once, used, taken away", async () => {
  await ada().post("alerts", "alerts start here");
  const a = await signIn("ada");
  await a.page.goto(`${h.appUrl}/boards/e2e/access?of=alerts`);
  await a.page.locator(id("hook-none")).waitFor();
  await a.page.locator(id("hook-name")).fill("Build bot");
  await a.page.locator(id("hook-add-submit")).click();
  const url = (await a.page.locator(id("hook-url")).innerText()).trim();
  assert.match(url, /\/hooks\/[^/]+\/[^/]+$/);
  await a.page.locator('[data-testid^="hook-remove-"]').waitFor();
  assert.match(await a.page.locator(id("hook-list")).innerText(), /Build bot/);
  assert.match(
    await a.page.locator(id("hook-list")).innerText(),
    /Not used yet/,
  );

  // the address works: what is sent to it is a message in the channel
  const sent = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "build 41 passed" }),
  });
  assert.ok(sent.ok, `the address answered ${sent.status}`);
  assert.ok(
    (await ada()("GET", "/messages?channel=alerts")).data.messages.some((m) =>
      /build 41 passed/.test(m.text),
    ),
  );

  // after a reload the hook is listed and its address is not shown again
  await a.page.reload();
  await a.page.locator('[data-testid^="hook-remove-"]').waitFor();
  assert.equal(await a.page.locator(id("hook-url")).count(), 0);
  await until(
    async () =>
      /Last used/.test(await a.page.locator(id("hook-list")).innerText()),
    "the use to show",
  );

  // taking it away asks twice, then the address stops working
  await a.page.locator('[data-testid^="hook-remove-"]').click();
  await a.page.getByText("Tap again to remove").waitFor();
  await a.page.locator('[data-testid^="hook-remove-"]').click();
  await a.page.locator(id("hook-none")).waitFor();
  const again = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "late" }),
  });
  assert.ok(again.status >= 400, `the address is dead (${again.status})`);
  await a.context.close();
});

test("a thread of more than 500 replies opens at its newest, and its earlier replies load on demand", async () => {
  const root = await ada().post("long", "a very long thread");
  for (let i = 0; i < 520; i += 1) await ada().reply(root.id, `r${i}`);
  const a = await signIn("ada");
  await a.page.goto(`${h.appUrl}/boards/e2e/c/long?thread=${root.id}`);
  const thread = a.page.locator(id(`thread-${root.id}`));
  // (the channel's own page brings the newest few first; the thread's read brings the 500)
  await thread.getByText("r20", { exact: true }).waitFor();
  assert.equal(
    await thread.getByText("r519", { exact: true }).count(),
    1,
    "the newest 500 are here",
  );
  assert.equal(
    await thread.getByText("r19", { exact: true }).count(),
    0,
    "the twenty before them are not",
  );
  assert.equal(await thread.getByText("r0", { exact: true }).count(), 0);

  await a.page.locator(id("load-earlier")).click();
  await thread.getByText("r0", { exact: true }).waitFor();
  assert.equal(await thread.getByText("r19", { exact: true }).count(), 1);
  assert.equal(
    await thread.getByText("r519", { exact: true }).count(),
    1,
    "the newest are still there, once",
  );
  assert.equal(
    await a.page.locator(id("load-earlier")).count(),
    0,
    "nothing older is left",
  );
  await a.context.close();
});
