// apps/client/e2e/mobile.e2e.ts -- the board on a phone, in a real browser
// against a real gateway: touch, 390 px wide, 2x.
//
//   - a form (New channel, New board, Run a workflow) is a full-screen page,
//     and with the keyboard up its field, its hint and its submit are all in
//     the visible part of the screen;
//   - a long press on a message opens its actions; the + in the composer opens
//     what else a message can carry; a draft survives leaving the channel;
//     the thread is its own screen, called by the message it hangs from;
//   - every main screen passes the phone audit (e2e/phone-audit.ts), on the smallest iPhone and on a usual one;
//   - an alert that arrives through the service worker is shown, and a tap on it opens its thread;
//   - Safari on an iPhone, which has no alerts in a tab, says how to get them.
//
// "Keyboard up" is made two ways, because Chromium and iOS differ:
//   resize   the window is 390x420 (what Android's browser does)
//   ios      the layout stays 844 high and only the VISUAL viewport shrinks to
//            420 (what iOS Safari does: the keyboard covers the page, the
//            layout does not move). The page asks `visualViewport`, which this
//            test stands in for with an object it moves.
//
//   pnpm run build && pnpm run test:e2e
//   E2E_SHOTS=<dir> E2E_SHOT_PREFIX=after   also writes the screens, e.g. after-new-channel-ios.png

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { sleep } from "@clankerlabs/common/testing";
import { chromium } from "playwright";
import type { Browser, BrowserContext, Locator, Page } from "playwright";
import { PHONE, id, openAs } from "./steps.ts";

import { launchBrowser, startHarness, CLIENT } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { auditPhone } from "./phone-audit.ts";
import {
  NAME,
  declared,
  pick,
  startFakeIntegration,
  started,
} from "./integration.ts";
import type { FakeIntegration } from "./integration.ts";

const KEYBOARD = 424; // 844 - 424 = 420 visible
const WAIT = 30000;
const shots = process.env.E2E_SHOTS || null;
const prefix = process.env.E2E_SHOT_PREFIX || "after";
let h: Harness;
let browser: Browser;
let svc: FakeIntegration;

before(async () => {
  assert.ok(
    existsSync(path.join(CLIENT, "dist", "index.html")),
    "build the app first: pnpm run build",
  );
  if (shots) mkdirSync(shots, { recursive: true });
  svc = await startFakeIntegration();
  h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: "ada", id: 1001 } },
      ...declared(svc),
    },
  });
  browser = await launchBrowser(
    chromium,
    ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
    { whole: true },
  );
});

after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
});

declare global {
  interface Window {
    __keyboard(px: number): void;
  }
}

// iOS's visual viewport, as an object the app reads: `__keyboard(px)` covers
// the bottom `px` of the layout viewport without resizing the layout.
const VISUAL_VIEWPORT = () => {
  const target = new EventTarget();
  let covered = 0;
  const vv = {
    get width() {
      return window.innerWidth;
    },
    get height() {
      return window.innerHeight - covered;
    },
    offsetTop: 0,
    offsetLeft: 0,
    pageTop: 0,
    pageLeft: 0,
    scale: 1,
    addEventListener: (...a: Parameters<EventTarget["addEventListener"]>) =>
      target.addEventListener(...a),
    removeEventListener: (
      ...a: Parameters<EventTarget["removeEventListener"]>
    ) => target.removeEventListener(...a),
  };
  Object.defineProperty(window, "visualViewport", {
    value: vv,
    configurable: true,
  });
  window.addEventListener("resize", () =>
    target.dispatchEvent(new Event("resize")),
  );
  window.__keyboard = (px: number) => {
    covered = px;
    target.dispatchEvent(new Event("resize"));
  };
};

async function phone() {
  const context = await browser.newContext({
    viewport: PHONE,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(VISUAL_VIEWPORT);
  await context.addCookies([{ name: "e2e_user", value: "ada", url: h.appUrl }]);
  const page = await context.newPage();
  page.on("pageerror", (e) => console.error("[ada] page error:", e.message));
  return { context, page };
}

// How the keyboard is raised: the page resized (Android), or covered without a resize (iOS).
type KeyboardMode = "resize" | "ios";
const MODES: Record<
  KeyboardMode,
  { up(page: Page): Promise<unknown>; down(page: Page): Promise<unknown> }
> = {
  resize: {
    up: (page) =>
      page.setViewportSize({
        width: PHONE.width,
        height: PHONE.height - KEYBOARD,
      }),
    down: (page) => page.setViewportSize(PHONE),
  },
  ios: {
    up: (page) => page.evaluate((px) => window.__keyboard(px), KEYBOARD),
    down: (page) => page.evaluate(() => window.__keyboard(0)),
  },
};

const visibleHeight = (page: Page): Promise<number> =>
  page.evaluate(() => {
    const vv = window.visualViewport;
    if (!vv) throw new Error("the page has no visual viewport");
    return vv.height;
  });

// A screenshot of what the person sees: in `ios` mode only the visible top of the layout.
async function shot(
  page: Page,
  name: string,
  mode: KeyboardMode | null = null,
) {
  if (!shots) return;
  await sleep(600); // sheets and pages finish sliding in
  const file = path.join(
    shots,
    `${prefix}-${name}${mode ? `-${mode}` : ""}.png`,
  );
  if (mode === "ios")
    await page.screenshot({
      path: file,
      clip: {
        x: 0,
        y: 0,
        width: PHONE.width,
        height: await visibleHeight(page),
      },
    });
  else await page.screenshot({ path: file });
}

// Is the element wholly inside the visible part of the screen?
async function inside(
  page: Page,
  locator: Locator,
  what: string,
  problems: string[],
) {
  const vh = await visibleHeight(page);
  if (!(await locator.count()) || !(await locator.first().isVisible())) {
    problems.push(`${what}: not on the screen at all`);
    return;
  }
  const b = await locator.first().boundingBox();
  if (!b) return problems.push(`${what}: no box`);
  if (
    b.y < -1 ||
    b.y + b.height > vh + 1 ||
    b.x < -1 ||
    b.x + b.width > PHONE.width + 1
  ) {
    problems.push(
      `${what}: at y ${Math.round(b.y)}..${Math.round(b.y + b.height)} of ${Math.round(vh)} visible, x ${Math.round(b.x)}..${Math.round(b.x + b.width)}`,
    );
  }
}

// One form, opened, the keyboard raised in `mode`: everything that must be seen is seen.
async function checkForm(
  page: Page,
  mode: KeyboardMode,
  {
    name,
    open,
    seen,
    close = true,
  }: {
    name: string;
    open: () => Promise<void>;
    seen: string[];
    close?: boolean;
  },
) {
  const problems: string[] = [];
  const [first] = seen;
  if (first === undefined) throw new Error(`${name}: nothing to wait for`);
  await MODES[mode].down(page);
  await open();
  await page.locator(first).waitFor({ timeout: WAIT });
  await MODES[mode].up(page);
  await sleep(300); // the page follows the visual viewport
  for (const sel of seen) await inside(page, page.locator(sel), sel, problems);
  await shot(page, name, mode);
  if (close) {
    await MODES[mode].down(page);
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => !document.querySelector('[role="dialog"]'),
      null,
      { timeout: WAIT },
    );
  }
  assert.deepEqual(problems, [], `${name} (${mode}): ${problems.join("; ")}`);
}

// A long press the way a finger does it: down, hold, up.
async function longPress(
  context: BrowserContext,
  page: Page,
  locator: Locator,
) {
  const cdp = await context.newCDPSession(page);
  const b = await locator.boundingBox();
  if (!b) throw new Error("nothing to press: the element is not on screen");
  const point = {
    x: Math.round(b.x + Math.min(b.width - 8, 150)),
    y: Math.round(b.y + b.height / 2),
  };
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [point],
  });
  await sleep(750);
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchEnd",
    touchPoints: [],
  });
  await cdp.detach();
}

async function tall(locator: Locator, what: string, min = 44) {
  const b = await locator.boundingBox();
  assert.ok(
    b && b.height >= min - 0.5 && b.width >= min - 0.5,
    `${what} is ${b && Math.round(b.width)}x${b && Math.round(b.height)}, a finger needs ${min}`,
  );
}

test("New channel is a full-screen page: the field, its hint and Create stay in sight with the keyboard up; then it makes the channel", async () => {
  const { context, page } = await phone();
  await page.goto(h.appUrl);
  await page.locator(id("sidebar")).waitFor({ timeout: WAIT });
  await page.locator(id("tab-team")).tap();
  const open = async () => {
    await page.locator(id("new-channel")).tap();
  };
  const seen = [id("new-name"), id("new-hint"), id("new-submit")];
  for (const mode of ["resize", "ios"] as const)
    await checkForm(page, mode, { name: "new-channel", open, seen });

  // For real, with the keyboard up: type, see the name it will get, tap Create in the header.
  await MODES.ios.down(page);
  await open();
  await page.locator(id("new-name")).waitFor();
  await MODES.ios.up(page);
  await page.locator(id("new-name")).fill("Runs");
  assert.equal(
    await page.locator(id("new-hint")).innerText(),
    "The name will be #runs.",
  );
  await tall(page.locator(id("new-submit")), "Create");
  await tall(page.locator(id("sheet-cancel")), "Cancel");
  await page.locator(id("new-submit")).tap();
  await page
    .locator(id("channel-title"))
    .filter({ hasText: "#runs" })
    .waitFor({ timeout: WAIT });
  await context.close();
});

test("New board is a full-screen page too, and makes the board", async () => {
  const { context, page } = await phone();
  await page.goto(h.appUrl);
  await page.locator(id("sidebar")).waitFor({ timeout: WAIT });
  // The board's name in You is the menu where a board is made.
  await page.locator(id("tab-you")).tap();
  const open = async () => {
    await page.locator(id("board-switcher")).tap();
    await page.locator(id("menu-new-board")).tap();
  };
  const seen = [id("new-name"), id("new-hint"), id("new-submit")];
  for (const mode of ["resize", "ios"] as const)
    await checkForm(page, mode, { name: "new-board", open, seen });
  await MODES.ios.down(page);
  await open();
  await MODES.ios.up(page);
  await page.locator(id("new-name")).fill("Design Lab");
  assert.equal(
    await page.locator(id("new-hint")).innerText(),
    "The name will be design-lab.",
  );
  await page.locator(id("new-submit")).tap();
  await page.waitForURL((u) => u.pathname === "/boards/design-lab/team", {
    timeout: WAIT,
  });
  await MODES.ios.down(page);
  // Home is the same in every space: the first steps are there, and Team comes back to the space.
  await page.locator(id("no-channels")).waitFor({ timeout: WAIT });
  await page.locator(id("tab-home")).tap();
  await page.locator(id("first-steps")).waitFor({ timeout: WAIT });
  await page.locator(id("tab-team")).tap();
  await page.waitForURL((u) => u.pathname === "/boards/design-lab/team", {
    timeout: WAIT,
  });
  await page.locator(id("tab-you")).tap();
  await page
    .locator(id("board-name"))
    .filter({ hasText: /design-lab/i })
    .waitFor({ timeout: WAIT });
  await context.close();
});

test("Run a workflow is a full-screen page too: its fields and Run stay in sight with the keyboard up", async () => {
  const { context, page } = await phone();
  // Connect the service once (the person's own consent), then back to the channel.
  await page.goto(`${h.appUrl}/connect/${NAME}/start`);
  await page.waitForURL((u) => u.pathname === "/you/connectors", {
    timeout: WAIT,
  });
  await page.goto(`${h.appUrl}/boards/e2e/c/runs`);
  await page
    .locator(id("channel-title"))
    .filter({ hasText: "#runs" })
    .waitFor({ timeout: WAIT });
  const open = async () => {
    await page.locator(id("composer-plus")).tap();
    await page.locator(id("composer-plus-run")).tap();
    await page
      .locator(id("run-workflow"))
      .selectOption(pick("pr-review"), { timeout: WAIT });
  };
  const seen = [
    id("run-workflow"),
    id("run-description"),
    id("run-field-url"),
    id("run-submit"),
  ];
  for (const mode of ["resize", "ios"] as const)
    await checkForm(page, mode, { name: "run-workflow", open, seen });

  // For real: the field is typed into, Run is in the header.
  await MODES.ios.down(page);
  await open();
  await page.locator(id("run-form")).waitFor({ timeout: WAIT });
  await MODES.ios.up(page);
  await page.locator(id("run-field-url")).fill("https://github.com/o/r/pull/7");
  await page.locator(id("run-submit")).tap();
  await page
    .locator(id("run-form"))
    .waitFor({ state: "detached", timeout: WAIT });
  await page
    .locator(id("msg-body"))
    .filter({ hasText: "Started pr-review on Tools" })
    .waitFor({ timeout: WAIT });
  assert.deepEqual(
    started(svc).map((c) => (c.body as { workflow: string }).workflow),
    ["pr-review"],
  );
  await context.close();
});

test("on a phone: a long press opens the message actions, the + opens what a message can carry, the thread is called by its first message, and a draft survives leaving the channel", async () => {
  const board = h.board("ada");
  const root = await board.post("runs", "a message to press");
  await board.reply(root.id, "the one reply, under it");
  const { context, page } = await phone();
  await page.goto(`${h.appUrl}/boards/e2e/c/runs`);
  const mine = page
    .locator(id("thread-row"))
    .filter({ hasText: "a message to press" })
    .locator(id("message"))
    .first();
  await mine.waitFor({ timeout: WAIT });

  // A finger has no hover: no toolbar there; the long press is the way.
  assert.equal(await page.locator(id("act-react")).count(), 0);
  await longPress(context, page, mine);
  const sheet = page.locator(id("msg-actions"));
  await sheet.waitFor({ timeout: WAIT });
  await shot(page, "actions");
  for (const a of ["thread", "copy", "edit", "delete"])
    await tall(page.locator(id(`touch-${a}`)), `the ${a} action`, 44);
  await tall(sheet.locator("button[aria-label]").first(), "a reaction", 44);
  assert.deepEqual(
    await page
      .locator('[data-testid^="touch-"]')
      .evaluateAll((els) => els.map((e) => (e.textContent || "").trim())),
    ["Reply in thread", "Copy text", "Edit", "Edit and resend", "Delete"],
  );
  // React from the sheet: the message carries it.
  await sheet.locator("button[aria-label]").first().tap();
  await page
    .locator('[data-testid^="reaction-"]')
    .first()
    .waitFor({ timeout: WAIT });
  await tall(
    page.locator('[data-testid^="reaction-"]').first(),
    "a reaction chip",
    44,
  );
  await tall(
    page.locator('[data-testid^="replies-"]').first(),
    "the replies link",
    44,
  );
  await sheet.waitFor({ state: "detached", timeout: WAIT });

  // The composer: the + and the send, nothing else.
  assert.equal(await page.locator(id("composer-plus")).count(), 1);
  for (const gone of [
    "composer-attach",
    "composer-voice",
    "composer-run-workflow",
    "composer-dictate",
  ])
    assert.equal(
      await page.locator(id(gone)).count(),
      0,
      `${gone} is in the + sheet on a phone`,
    );
  await tall(page.locator(id("composer-plus")), "the + button");
  await tall(page.locator(id("composer-send")), "the send button");
  await page.locator(id("composer-plus")).tap();
  await page.locator(id("composer-plus-sheet")).waitFor({ timeout: WAIT });
  await shot(page, "plus-sheet");
  assert.deepEqual(
    await page
      .locator('[data-testid^="composer-plus-"]:not([data-testid$="-sheet"])')
      .evaluateAll((els) => els.map((e) => (e.textContent || "").trim())),
    ["Photo or file", "Voice note", "Start an automation"],
  );
  const chooser = page.waitForEvent("filechooser");
  await page.locator(id("composer-plus-file")).tap();
  await (
    await chooser
  ).setFiles([
    {
      name: "plan.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("the plan"),
    },
  ]);
  await page.locator(id("pending-plan.txt")).waitFor({ timeout: WAIT });
  await page
    .locator(id("composer-plus-sheet"))
    .waitFor({ state: "detached", timeout: WAIT });
  await page.locator('[data-testid="pending-plan.txt"] button').tap();

  // The composer stays on the visible bottom with the keyboard up.
  const types = async (text: string) => {
    await page.locator(id("composer")).tap();
    await page.locator(id("composer")).fill(text);
  };
  await MODES.ios.up(page);
  await types("half a thought, not sent");
  await sleep(300);
  const problems: string[] = [];
  await inside(page, page.locator(id("composer")), "the composer", problems);
  await inside(
    page,
    page.locator(id("composer-send")),
    "the send button",
    problems,
  );
  await shot(page, "channel-typing", "ios");
  assert.deepEqual(problems, []);
  await MODES.ios.down(page);

  // Leave the channel and come back: it is still there; and after a reload.
  await page.locator(id("channel-back")).tap();
  await page.locator(id("channel-runs")).tap();
  await page
    .locator(id("channel-title"))
    .filter({ hasText: "#runs" })
    .waitFor({ timeout: WAIT });
  assert.equal(
    await page.locator(id("composer")).inputValue(),
    "half a thought, not sent",
  );
  await page.reload();
  await page.locator(id("composer")).waitFor({ timeout: WAIT });
  assert.equal(
    await page.locator(id("composer")).inputValue(),
    "half a thought, not sent",
  );

  // The thread is its own screen, called by the message it hangs from.
  await page.locator('[data-testid^="replies-"]').first().tap();
  const pane = page.locator(id("conversation"));
  await pane
    .locator(id("conversation-title"))
    .filter({ hasText: "a message to press" })
    .waitFor({ timeout: WAIT });
  assert.equal(await page.locator(id("channel-title")).count(), 0);
  await pane
    .locator(id("msg-body"))
    .filter({ hasText: "the one reply, under it" })
    .waitFor({ timeout: WAIT });
  await shot(page, "thread");
  // A reply drafted there is its own draft, kept apart from the channel's.
  await page.locator(id("thread-composer")).tap();
  await page.locator(id("thread-composer")).fill("replying later");
  await MODES.ios.up(page);
  await sleep(300);
  const threadProblems: string[] = [];
  await inside(
    page,
    page.locator(id("thread-composer")),
    "the thread composer",
    threadProblems,
  );
  await inside(
    page,
    pane.locator(id("conversation-title")),
    "what it is called",
    threadProblems,
  );
  await shot(page, "thread-typing", "ios");
  assert.deepEqual(threadProblems, []);
  await MODES.ios.down(page);
  await page.locator(id("pane-back")).tap();
  await page
    .locator(id("channel-title"))
    .filter({ hasText: "#runs" })
    .waitFor({ timeout: WAIT });
  assert.equal(
    await page.locator(id("composer")).inputValue(),
    "half a thought, not sent",
  );
  await page.locator('[data-testid^="replies-"]').first().tap();
  assert.equal(
    await page.locator(id("thread-composer")).inputValue(),
    "replying later",
  );

  // Send clears the draft.
  await page.locator(id("pane-back")).tap();
  await page.locator(id("composer")).tap();
  await page.locator(id("composer")).fill("now sent");
  await page.locator(id("composer-send")).tap();
  await page
    .locator(id("msg-body"))
    .filter({ hasText: "now sent" })
    .waitFor({ timeout: WAIT });
  assert.equal(await page.locator(id("composer")).inputValue(), "");
  await context.close();
});

test("every main screen fits a phone: nothing slides sideways, is too small to tap or makes iOS zoom in", async () => {
  const board = h.board("ada");
  const root = await board.post(
    "runs",
    "a thread with [a link](https://example.test) and `code`",
  );
  await board.reply(root.id, "a reply");
  const { context, page } = await phone();
  const wrong: string[] = [];
  const screens: [string, string][] = [
    ["/boards/e2e", "sidebar"],
    ["/boards/e2e/c/runs", "thread-row"],
    [`/boards/e2e/c/runs?thread=${root.id}`, "thread-composer"],
    ["/boards/e2e/team", "team"],
    ["/team/ada", "person"],
    ["/you", "you"],
    ["/you/connectors", "connectors-page"],
    ["/you/automations", "automations"],
    ["/you/agent", "my-agent"],
  ];
  for (const size of [{ width: 375, height: 667 }, PHONE]) {
    await page.setViewportSize(size);
    for (const [to, seen] of screens) {
      await page.goto(`${h.appUrl}${to}`);
      await page.locator(id(seen)).first().waitFor({ timeout: WAIT });
      for (const line of await auditPhone(page))
        wrong.push(`${to} at ${size.width}: ${line}`);
    }
  }
  assert.deepEqual(wrong, []);
  await context.close();
});

test("an alert is shown with the app in the background, and a tap on it opens its thread", async () => {
  const root = await h
    .board("ada")
    .post("runs", "the thread an alert is about");
  const { context, page } = await phone();
  await context.grantPermissions(["notifications"], { origin: h.appUrl });
  await page.goto(`${h.appUrl}/you`);
  await page.locator(id("you")).waitFor({ timeout: WAIT });
  await page.evaluate(() =>
    navigator.serviceWorker
      .register("/sw.js")
      .then(() => navigator.serviceWorker.ready),
  );
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: WAIT }));
  const path = `/boards/e2e/c/runs?thread=${root.id}`;
  const said = await worker.evaluate(
    async (note) => {
      // The worker's own globals: this file is typed for a page.
      const sw = globalThis as unknown as {
        registration: ServiceWorkerRegistration;
        clients: { matchAll: unknown };
        dispatchEvent(e: Event): boolean;
      };
      const make = (name: string, init: object) =>
        new (
          globalThis as unknown as Record<
            string,
            new (type: string, init: object) => Event
          >
        )[name === "push" ? "PushEvent" : "NotificationEvent"]!(name, init);
      // As in the background: no window of the app has the focus.
      sw.clients.matchAll = (
        (all: (o: object) => Promise<object[]>) => async (o: object) =>
          (await all(o)).map(
            (w) =>
              new Proxy(w, {
                get: (t, k) =>
                  k === "focused"
                    ? false
                    : typeof Reflect.get(t, k, t) === "function"
                      ? Reflect.get(t, k, t).bind(t)
                      : Reflect.get(t, k, t),
              }),
          )
      )(
        (sw.clients.matchAll as (o: object) => Promise<object[]>).bind(
          sw.clients,
        ),
      );
      sw.dispatchEvent(
        make("push", {
          data: JSON.stringify({ web_push: 8030, notification: note }),
        }),
      );
      let shown: Notification[] = [];
      for (let i = 0; i < 100 && !shown.length; i += 1) {
        await new Promise((r) => setTimeout(r, 50));
        shown = await sw.registration.getNotifications();
      }
      const [notification] = shown;
      if (!notification) return null;
      const { title, body } = notification;
      sw.dispatchEvent(make("notificationclick", { notification }));
      return { title, body };
    },
    {
      title: "Claude Code wants your OK",
      body: "Open to answer",
      tag: "x",
      navigate: `${h.appUrl}${path}`,
    },
  );
  assert.deepEqual(said, {
    title: "Claude Code wants your OK",
    body: "Open to answer",
  });
  await page.waitForURL((u) => `${u.pathname}${u.search}` === path, {
    timeout: WAIT,
  });
  await page.locator(id("thread-composer")).waitFor({ timeout: WAIT });
  await context.close();
});

test("Safari on an iPhone says how to get alerts: from the Home Screen", async () => {
  const userAgent =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
  const { context, page } = await openAs(browser, h, "ada", {
    viewport: PHONE,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent,
  });
  await page.goto(`${h.appUrl}/you`);
  await page
    .locator(id("you"))
    .filter({ hasText: /Add to Home Screen/ })
    .waitFor({ timeout: WAIT });
  await shot(page, "iphone-alerts");
  await context.close();
});
