// apps/client/e2e/composer.e2e.ts -- the composer's states in a real browser: the
// microphone is let go when the composer leaves, dictation stays in its own channel and stops
// when the microphone is refused, what was written and attached waits per channel and across a
// reload, and a file that did not upload stops the message going without it.
//
//   pnpm run build && pnpm run test:e2e

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";
import { WIDE, id, openAs } from "./steps.ts";

import { launchBrowser, startHarness, CLIENT } from "./harness.ts";
import type { Harness } from "./harness.ts";

let h: Harness;
let browser: Browser;

before(async () => {
  assert.ok(
    existsSync(path.join(CLIENT, "dist", "index.html")),
    "build the app first: pnpm run build",
  );
  h = await startHarness();
  browser = await launchBrowser(chromium, [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
  ]);
  // Two channels to move between.
  await h.board("ada").post("alpha", "the first channel");
  await h.board("ada").post("beta", "the second channel");
});

after(async () => {
  await browser?.close();
  await h?.stop();
});

const signIn = (user: string, viewport = WIDE) =>
  openAs(browser, h, user, { viewport, acceptDownloads: true });

const at = (channel: string) => `${h.appUrl}/boards/e2e/c/${channel}`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGP4z8DAwMDAwMDAAAAfAAH/0Q3fHQAAAABJRU5ErkJggg==",
  "base64",
);

async function open(page: Page, channel: string) {
  await page.goto(at(channel));
  await page
    .locator(id("channel-title"))
    .filter({ hasText: `#${channel}` })
    .waitFor({ timeout: 15000 });
  await page.locator(id("composer")).waitFor();
}
// Another channel, by Team, without leaving the page.
async function goTo(page: Page, channel: string) {
  await page.locator(id("tab-team")).click();
  await page.locator(id(`channel-${channel}`)).click();
  await page
    .locator(id("channel-title"))
    .filter({ hasText: `#${channel}` })
    .waitFor({ timeout: 15000 });
}

// What the two fakes below leave on the page's window for the test to read.
interface FakeMic {
  asked: number;
  streams: MediaStream[];
  gates: (() => void)[];
  live(): number;
}
interface FakeRecognitionEvent {
  resultIndex: number;
  results: ({ transcript: string }[] & { isFinal: boolean })[];
}
interface FakeRecognitionInstance {
  onerror?: (event: { error: string }) => void;
  onend?: () => void;
  onresult?: (event: FakeRecognitionEvent) => void;
  say(text: string): void;
}
interface FakeRec {
  made: FakeRecognitionInstance[];
  deny: boolean;
}
declare global {
  interface Window {
    __mic: FakeMic;
    __rec: FakeRec;
  }
}

// The microphone, under the test's hand: the permission prompt is answered when the test says so.
const FAKE_MIC = () => {
  const mic: FakeMic = {
    asked: 0,
    streams: [],
    gates: [],
    live: () =>
      mic.streams
        .flatMap((s) => s.getTracks())
        .filter((t) => t.readyState === "live").length,
  };
  window.__mic = mic;
  const original = navigator.mediaDevices.getUserMedia.bind(
    navigator.mediaDevices,
  );
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    mic.asked += 1;
    await new Promise<void>((resolve) => mic.gates.push(resolve));
    const stream = await original(constraints);
    mic.streams.push(stream);
    return stream;
  };
};

// Speech recognition that listens until stopped, and can be refused.
const FAKE_RECOGNITION = () => {
  const rec: FakeRec = { made: [], deny: false };
  window.__rec = rec;
  class FakeRecognition implements FakeRecognitionInstance {
    declare onerror?: (event: { error: string }) => void;
    declare onend?: () => void;
    declare onresult?: (event: FakeRecognitionEvent) => void;
    constructor() {
      rec.made.push(this);
    }
    start() {
      if (rec.deny) {
        setTimeout(() => {
          this.onerror?.({ error: "not-allowed" });
          this.onend?.();
        }, 0);
      }
    }
    stop() {
      setTimeout(() => this.onend?.(), 0);
    }
    say(text: string) {
      this.onresult?.({
        resultIndex: 0,
        results: [Object.assign([{ transcript: text }], { isFinal: true })],
      });
    }
  }
  Object.assign(window, { SpeechRecognition: FakeRecognition });
};

test("the microphone: a second tap while the browser asks is not a second stream, and leaving the channel lets a late answer go", async () => {
  const ada = await signIn("ada");
  await ada.context.grantPermissions(["microphone"]);
  await ada.context.addInitScript(FAKE_MIC);
  await open(ada.page, "alpha");
  const voice = ada.page.locator(id("composer-voice"));
  await voice.click();
  await ada.page.waitForFunction(() => window.__mic.asked === 1);
  assert.equal(
    await voice.isDisabled(),
    true,
    "the button waits for the answer",
  );
  await voice.click({ force: true, trial: false }).catch(() => {});
  assert.equal(
    await ada.page.evaluate(() => window.__mic.asked),
    1,
    "asked once",
  );
  // The person goes to another channel with the prompt still open, then allows it.
  await goTo(ada.page, "beta");
  await ada.page.evaluate(() =>
    window.__mic.gates.forEach((release) => release()),
  );
  await ada.page.waitForFunction(() => window.__mic.streams.length === 1);
  await ada.page.waitForFunction(() => window.__mic.live() === 0, null, {
    timeout: 10000,
  });
  assert.equal(
    await ada.page.locator(id("composer-recording")).count(),
    0,
    "no recording in the channel they went to",
  );
  assert.equal(
    await ada.page.locator(id("composer-voice")).isEnabled(),
    true,
    "and the mic is ready again",
  );
  await ada.context.close();
});

test("the microphone: changing channel while recording stops the recording and lets the microphone go", async () => {
  const ada = await signIn("ada");
  await ada.context.grantPermissions(["microphone"]);
  await ada.context.addInitScript(FAKE_MIC);
  await open(ada.page, "alpha");
  await ada.page.locator(id("composer-voice")).click();
  await ada.page.evaluate(() =>
    window.__mic.gates.forEach((release) => release()),
  );
  await ada.page.locator(id("composer-recording")).waitFor({ timeout: 10000 });
  assert.equal(await ada.page.evaluate(() => window.__mic.live()), 1);
  await goTo(ada.page, "beta");
  await ada.page.waitForFunction(() => window.__mic.live() === 0, null, {
    timeout: 10000,
  });
  assert.equal(await ada.page.locator(id("composer-recording")).count(), 0);
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "",
    "nothing was added to the other channel",
  );
  await ada.context.close();
});

test("dictation: it belongs to its channel; another channel ends it and gets none of the words", async () => {
  const ada = await signIn("ada");
  await ada.context.addInitScript(FAKE_RECOGNITION);
  await open(ada.page, "alpha");
  await ada.page.locator(id("composer-dictate")).click();
  assert.equal(
    await ada.page.locator(id("composer-dictate")).getAttribute("aria-pressed"),
    "true",
  );
  await ada.page.evaluate(() => {
    const first = window.__rec.made[0];
    if (!first) throw new Error("no recognition was started");
    first.say("hello alpha");
  });
  await ada.page.waitForFunction(
    (sel) =>
      (
        document.querySelector(sel) as
          | HTMLTextAreaElement
          | HTMLInputElement
          | null
      )?.value === "hello alpha",
    id("composer"),
  );
  await goTo(ada.page, "beta");
  assert.equal(
    await ada.page.locator(id("composer-dictate")).getAttribute("aria-pressed"),
    "false",
    "dictation ended with the channel",
  );
  await ada.page.evaluate(() => {
    const first = window.__rec.made[0];
    if (!first) throw new Error("no recognition was started");
    first.say("late words");
  });
  await ada.page.waitForTimeout(300);
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "",
    "no words in the other channel",
  );
  await goTo(ada.page, "alpha");
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "hello alpha",
    "and its own draft kept what it heard",
  );
  await ada.context.close();
});

test("dictation: a refused microphone ends it, once, and it does not start over", async () => {
  const ada = await signIn("ada");
  await ada.context.addInitScript(FAKE_RECOGNITION);
  await open(ada.page, "alpha");
  await ada.page.evaluate(() => {
    window.__rec.deny = true;
  });
  await ada.page.locator(id("composer-dictate")).click();
  await ada.page
    .getByText("The microphone is not available")
    .waitFor({ timeout: 10000 });
  await ada.page.waitForTimeout(500);
  assert.equal(
    await ada.page.locator(id("composer-dictate")).getAttribute("aria-pressed"),
    "false",
  );
  assert.equal(
    await ada.page.evaluate(() => window.__rec.made.length),
    1,
    "the recognition was not started over",
  );
  await ada.context.close();
});

test("what was written and attached waits per channel and across a reload; a file that did not upload stops the message", async () => {
  const ada = await signIn("ada");
  await open(ada.page, "alpha");
  await ada.page.locator(id("composer")).fill("half a thought");
  // The upload fails: the chip stays, says so, and the message is not sent without it.
  await ada.page.route("**/b/e2e/attachments", (route) => route.abort());
  await ada.page
    .locator(id("composer-picker"))
    .setInputFiles([{ name: "shot.png", mimeType: "image/png", buffer: PNG }]);
  const chip = ada.page.locator(id("pending-shot.png"));
  await chip
    .and(ada.page.locator('[data-status="failed"]'))
    .waitFor({ timeout: 15000 });
  assert.match(await chip.innerText(), /Did not upload/);
  await ada.page.locator(id("composer-blocked")).waitFor();
  assert.equal(await ada.page.locator(id("composer-send")).isDisabled(), true);
  await ada.page.locator(id("composer")).press("Enter");
  await ada.page.waitForTimeout(500);
  assert.equal(
    await ada.page
      .locator(id("thread-row"))
      .filter({ hasText: "half a thought" })
      .count(),
    0,
    "nothing was sent",
  );
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "half a thought",
    "and nothing was lost",
  );

  // Another channel has its own box; coming back finds the text and the failed file as they were.
  await goTo(ada.page, "beta");
  assert.equal(await ada.page.locator(id("composer")).inputValue(), "");
  assert.equal(await ada.page.locator(id("pending-shot.png")).count(), 0);
  await goTo(ada.page, "alpha");
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "half a thought",
  );
  await ada.page
    .locator(`${id("pending-shot.png")}[data-status="failed"]`)
    .waitFor();

  // Try again, with the network back: it lands, and survives a reload.
  await ada.page.unroute("**/b/e2e/attachments");
  await ada.page.locator(id("pending-retry-shot.png")).click();
  await ada.page
    .locator(`${id("pending-shot.png")}[data-status="ready"]`)
    .waitFor({ timeout: 15000 });
  assert.equal(await ada.page.locator(id("composer-blocked")).count(), 0);
  await ada.page.reload();
  await ada.page.locator(id("composer")).waitFor();
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "half a thought",
    "the text survives a reload",
  );
  await ada.page
    .locator(`${id("pending-shot.png")}[data-status="ready"]`)
    .waitFor({ timeout: 15000 });

  // Sent with its file; nothing is left to come back.
  await ada.page.locator(id("composer")).press("Enter");
  const mine = ada.page
    .locator(id("thread-row"))
    .filter({ hasText: "half a thought" });
  await mine.locator(id("file-shot.png")).waitFor({ timeout: 15000 });
  assert.equal(await ada.page.locator(id("pending-shot.png")).count(), 0);
  await ada.page.reload();
  await ada.page.locator(id("composer")).waitFor();
  assert.equal(
    await ada.page.locator(id("pending-shot.png")).count(),
    0,
    "a sent file does not come back",
  );
  assert.equal(await ada.page.locator(id("composer")).inputValue(), "");

  // A file that failed can simply be removed, and then the rest goes.
  await ada.page.route("**/b/e2e/attachments", (route) => route.abort());
  await ada.page
    .locator(id("composer-picker"))
    .setInputFiles([
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("x") },
    ]);
  await ada.page
    .locator(`${id("pending-notes.txt")}[data-status="failed"]`)
    .waitFor({ timeout: 15000 });
  await ada.page.locator(id("pending-remove-notes.txt")).click();
  assert.equal(await ada.page.locator(id("composer-blocked")).count(), 0);
  await ada.page.locator(id("composer")).fill("without the file");
  await ada.page.locator(id("composer")).press("Enter");
  await ada.page
    .locator(id("thread-row"))
    .filter({ hasText: "without the file" })
    .waitFor({ timeout: 15000 });
  await ada.context.close();
});
