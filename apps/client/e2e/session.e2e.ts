// apps/client/e2e/session.e2e.ts -- the session in a real browser: an ended sign-in is
// learned when the person comes back to the tab and leaves what they wrote on screen; signing
// out says so when it could not clear the cookie; what the browser remembers is per person; the
// sign-in button is ready again when the page is shown again.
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
  browser = await launchBrowser(chromium);
  await h.board("ada").post("alpha", "the first channel");
});

after(async () => {
  await browser?.close();
  await h?.stop();
});

const signIn = (user: string, viewport = WIDE) =>
  openAs(browser, h, user, { viewport });

const at = (channel: string) => `${h.appUrl}/boards/e2e/c/${channel}`;
const focusTab = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new Event("focus")));

test("a sign-in that ends while the tab is away is learned on coming back, and what was written stays", async () => {
  const ada = await signIn("ada");
  await ada.page.goto(at("alpha"));
  await ada.page.locator(id("composer")).fill("still writing this");
  // The session ends elsewhere (the cookie goes); the person comes back to the tab later.
  await ada.context.clearCookies();
  await ada.page.waitForTimeout(10_500); // past the interval a re-check is held back for
  await focusTab(ada.page);
  await ada.page.locator(id("session-expired")).waitFor({ timeout: 10000 });
  assert.match(
    await ada.page.locator(id("session-expired")).innerText(),
    /You were signed out\. What you wrote is still here\./,
  );
  assert.equal(
    new URL(ada.page.url()).pathname,
    "/boards/e2e/c/alpha",
    "not thrown to the sign-in screen",
  );
  assert.equal(
    await ada.page.locator(id("composer")).inputValue(),
    "still writing this",
    "the text is where it was",
  );
  // "Sign in again" starts the sign-in, coming back to this very place.
  const started = ada.page.waitForRequest(
    (r) => new URL(r.url()).pathname === "/auth/github/start",
  );
  await ada.page.locator(id("session-sign-in-again")).click();
  const req = await started;
  assert.equal(
    new URL(req.url()).searchParams.get("next"),
    "/boards/e2e/c/alpha",
  );
  await ada.context.close();
});

test("the pack's logo stands before the name on the sign-in screen and in the top bar", async () => {
  const seen = async (page: Page) => {
    const logo = page.locator(id("logo"));
    await logo.waitFor();
    assert.equal(await logo.getAttribute("src"), "/icon.png");
    assert.ok(
      await logo.evaluate((img: HTMLImageElement) =>
        img.decode().then(() => img.naturalWidth > 0),
      ),
      "the picture loads",
    );
    const [mark, name] = await Promise.all([
      logo.boundingBox(),
      page.locator(id("wordmark")).boundingBox(),
    ]);
    assert.ok(mark && name);
    return { mark, name };
  };
  const guest = await browser.newContext({ viewport: WIDE });
  const login = await guest.newPage();
  await login.goto(`${h.appUrl}/login`);
  const first = await seen(login);
  assert.ok(first.mark.y + first.mark.height <= first.name.y, "above the name");
  await guest.close();
  const ada = await signIn("ada");
  await ada.page.goto(at("alpha"));
  const bar = await seen(ada.page);
  assert.ok(bar.mark.x + bar.mark.width <= bar.name.x, "before the name");
  await ada.context.close();
});

test("signing out with no network says so and stays; with it, the sign-in screen", async () => {
  const ada = await signIn("ada");
  await ada.page.goto(`${h.appUrl}/you`);
  await ada.page.locator(id("sign-out")).waitFor();
  await ada.context.setOffline(true);
  await ada.page.locator(id("sign-out")).click();
  await ada.page.getByText("Could not sign out").waitFor({ timeout: 15000 });
  assert.equal(
    new URL(ada.page.url()).pathname,
    "/you",
    "not sent to the sign-in screen by an error nobody saw",
  );
  await ada.context.setOffline(false);
  await ada.page.locator(id("sign-out")).click();
  await ada.page.waitForURL((u) => u.pathname === "/login", { timeout: 15000 });
  assert.equal(
    await ada.page.locator(id("login-signed-in")).count(),
    0,
    "signed out for good",
  );
  await ada.context.close();
});

test("on a shared browser the next person inherits nothing: what is remembered carries the person", async () => {
  const ada = await signIn("ada");
  await ada.page.goto(at("alpha"));
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#alpha" })
    .waitFor({ timeout: 15000 });
  // Her marks are written once she has looked at the board.
  await ada.page.waitForFunction(
    () => Object.keys(localStorage).some((k) => k.startsWith("clanker.u.ada.")),
    null,
    { timeout: 15000 },
  );
  const mine = await ada.page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("clanker.")),
  );
  assert.ok(mine.length > 0);
  for (const k of mine)
    assert.match(k, /^clanker\.u\.ada\./, `${k} names the person`);
  // Bob uses the same browser (same storage): ada's are not his.
  await ada.page.goto(`${h.appUrl}/you`);
  await ada.page.locator(id("sign-out")).click();
  await ada.page.waitForURL((u) => u.pathname === "/login", { timeout: 15000 });
  await ada.context.addCookies([
    { name: "e2e_user", value: "bob", url: h.appUrl },
  ]);
  await ada.page.goto(at("alpha"));
  await ada.page
    .locator(id("channel-title"))
    .filter({ hasText: "#alpha" })
    .waitFor({ timeout: 15000 });
  await ada.page.waitForFunction(
    () => Object.keys(localStorage).some((k) => k.startsWith("clanker.u.bob.")),
    null,
    { timeout: 15000 },
  );
  const keys = await ada.page.evaluate(() =>
    Object.keys(localStorage).filter((k) => k.startsWith("clanker.")),
  );
  assert.ok(keys.some((k) => k.startsWith("clanker.u.bob.")));
  assert.ok(
    keys.some((k) => k.startsWith("clanker.u.ada.")),
    "ada's are still hers",
  );
  assert.deepEqual(
    keys.filter((k) => !/^clanker\.u\.(ada|bob)\./.test(k)),
    [],
    "nothing is kept under nobody's name",
  );
  await ada.context.close();
});

test("the sign-in button is ready again when the page is shown again after leaving for GitHub", async () => {
  const context = await browser.newContext({ viewport: WIDE });
  const page = await context.newPage();
  // The browser leaves for GitHub and the page is kept as it was (the back button restores it):
  // here the address answers "no content", so the page stays, in the very state a restored one is in.
  await page.route("**/auth/github/start**", (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.goto(`${h.appUrl}/login`);
  const button = page.locator(id("login-github"));
  await page.waitForFunction(
    (sel) =>
      !(document.querySelector(sel) as HTMLButtonElement | null)?.disabled,
    id("login-github"),
  );
  await button.click({ noWaitAfter: true });
  await page.waitForFunction(
    (sel) =>
      (document.querySelector(sel) as HTMLButtonElement | null)?.disabled ===
      true,
    id("login-github"),
  );
  assert.match(await button.innerText(), /Taking you to GitHub/i);
  await page.evaluate(() =>
    window.dispatchEvent(
      new PageTransitionEvent("pageshow", { persisted: true }),
    ),
  );
  await page.waitForFunction(
    (sel) =>
      (document.querySelector(sel) as HTMLButtonElement | null)?.disabled ===
      false,
    id("login-github"),
  );
  assert.match(await button.innerText(), /Continue with GitHub/i);
  await context.close();
});
