// What every browser test does: opens the app as somebody, finds a part of the page, writes a message, waits.
import type { Browser, BrowserContextOptions, Locator, Page } from "playwright";
import { waitFor } from "@clankerlabs/common/testing";
import type { Harness } from "./harness.ts";

export const WIDE = { width: 1280, height: 860 };
export const PHONE = { width: 390, height: 844 };

/** The part of the page a test names. */
export const id = (t: string) => `[data-testid="${t}"]`;

/** A browser of their own for `user`, signed in, with one page that is still empty. */
export async function openAs(
  browser: Browser,
  h: Harness,
  user: string,
  options: BrowserContextOptions = { viewport: WIDE },
) {
  const context = await browser.newContext(options);
  await context.addCookies([{ name: "e2e_user", value: user, url: h.appUrl }]);
  const page = await context.newPage();
  page.on("pageerror", (e) =>
    console.error(`[${user}] page error:`, e.message),
  );
  return { context, page };
}

export const message = (scope: Page | Locator, text: string | RegExp) =>
  scope.locator(id("message")).filter({ hasText: text });

export async function send(page: Page, text: string, composer = "composer") {
  const box = page.locator(id(composer));
  await box.click();
  await box.fill(text);
  await box.press("Enter");
}

export const until = <T>(
  ask: () => Promise<T>,
  what: string,
  timeoutMs = 15000,
) => waitFor(ask, { what, timeoutMs, every: 100 });

/** Picks one of my agents in the message box, on the model it was last on. */
export async function pickAgent(
  page: Page,
  harness: "claude" | "codex" | "antigravity",
): Promise<void> {
  await page.locator(id("agent-pick")).click();
  await page.locator(id(`agent-pick-agents-${harness}`)).click();
  await page.keyboard.press("Escape");
  await page.locator(id("agent-pick-list")).waitFor({ state: "detached" });
}
