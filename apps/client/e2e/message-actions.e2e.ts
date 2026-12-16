// apps/client/e2e/message-actions.e2e.ts -- acting on a message of mine, in a real browser:
// a save that fails keeps the editor open with the text and says so, "Edit and resend" removes the
// message FIRST and only then puts its text back (a delete that fails leaves both alone), and
// Delete asks once and is busy while it goes.
//
//   pnpm run build && pnpm run test:e2e

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Locator, Page } from 'playwright';

import { launchBrowser, startHarness, CLIENT } from './harness.ts';
import type { Harness } from './harness.ts';

const WIDE = { width: 1280, height: 860 };
let h: Harness;
let browser: Browser;

before(async () => {
  assert.ok(existsSync(path.join(CLIENT, 'dist', 'index.html')), 'build the app first: pnpm run build');
  h = await startHarness();
  browser = await launchBrowser(chromium);
});

after(async () => {
  await browser?.close();
  await h?.stop();
});

const id = (t: string) => `[data-testid="${t}"]`;
const message = (scope: Page | Locator, text: string | RegExp) => scope.locator(id('message')).filter({ hasText: text });

async function open(channel: string, first: string) {
  await h.board('ada').post(channel, first);
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('[ada] page error:', e.message));
  await page.goto(`${h.appUrl}/boards/e2e/c/${channel}`);
  await page.locator(id('channel-title')).filter({ hasText: `#${channel}` }).waitFor({ timeout: 15000 });
  return { context, page };
}

test('a save that fails keeps the editor open, with the text, and says so; saving again goes through', async () => {
  const { context, page } = await open('edits', 'original words');
  await page.route('**/b/e2e/messages/*/edit', (route) => route.abort('connectionreset'));
  const mine = message(page, 'original words');
  await mine.hover();
  await mine.locator(id('act-edit')).click();
  await page.locator(id('edit-input')).fill('better words');
  await page.locator(id('edit-input')).press('Enter');
  await page.locator(id('edit-failed')).waitFor({ timeout: 15000 });
  assert.equal(await page.locator(id('edit-input')).inputValue(), 'better words', 'the text is still there');
  await page.unroute('**/b/e2e/messages/*/edit');
  await page.locator(id('edit-save')).click();
  await page.locator(id('edit-input')).waitFor({ state: 'detached', timeout: 15000 });
  await message(page, 'better words').waitFor();
  await context.close();
});

test('Delete asks once and is busy while it goes: one request, however many taps', async () => {
  const { context, page } = await open('deletes', 'to be removed');
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const calls: string[] = [];
  await page.route('**/b/e2e/messages/*/delete', async (route) => {
    calls.push(route.request().url());
    await gate;
    return route.continue();
  });
  const mine = message(page, 'to be removed');
  await mine.hover();
  await mine.locator(id('act-delete')).click();
  await page.locator(id('delete-dialog')).waitFor();
  assert.equal(await page.locator(id('delete-dialog')).count(), 1, 'asked once');
  await page.locator(id('delete-confirm')).click();
  await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLButtonElement | null)?.disabled === true, id('delete-confirm'));
  assert.match(await page.locator(id('delete-confirm')).innerText(), /Deleting/i);
  await page.locator(id('delete-confirm')).click({ force: true }).catch(() => {});
  assert.equal(calls.length, 1);
  release();
  await page.locator(id('delete-dialog')).waitFor({ state: 'detached', timeout: 15000 });
  await mine.waitFor({ state: 'detached', timeout: 15000 }).catch(() => {});
  assert.equal(await message(page, 'to be removed').locator(id('msg-body')).count(), 0, 'the message is gone');
  assert.equal(calls.length, 1);
  await context.close();
});

test('Edit and resend removes the message first: a delete that fails leaves the message and the composer alone', async () => {
  const { context, page } = await open('resends', 'say it again');
  await page.route('**/b/e2e/messages/*/delete', (route) => route.abort('connectionreset'));
  const mine = message(page, 'say it again');
  await mine.hover();
  await mine.locator(id('act-resend')).click();
  await page.waitForTimeout(800);
  assert.equal(await message(page, 'say it again').count() > 0, true, 'the message is still there');
  assert.equal(await page.locator(id('composer')).inputValue(), '', 'and its text was not copied beside it');
  await page.unroute('**/b/e2e/messages/*/delete');
  await page.mouse.move(5, 5); // off the message, so the pointer enters it again
  await mine.hover();
  await mine.locator(id('act-resend')).click();
  await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLTextAreaElement | HTMLInputElement | null)?.value === 'say it again', id('composer'), { timeout: 15000 });
  await message(page, 'say it again').waitFor({ state: 'detached', timeout: 15000 });
  await context.close();
});
