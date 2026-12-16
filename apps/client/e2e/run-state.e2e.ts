// apps/client/e2e/run-state.e2e.ts -- connections and "Run on <service>…" as machines, in a real
// browser, against a real gateway and the fake service of fake-service.ts: a Connect link
// pressed is spent until the page is shown again, the return notice says "connected" only when the
// connections then read agree, a disconnect is busy until a read confirms it, a run in flight
// survives closing the sheet and crossing the breakpoint, a double tap is one request, a retry after
// an answer that never came carries the SAME Idempotency-Key, and the offer of the action comes
// back after a failed read.
//
//   pnpm run build && pnpm run test:e2e

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

import { launchBrowser, startHarness, CLIENT } from './harness.ts';
import type { Harness } from './harness.ts';
import { SERVICE, startService } from './fake-service.ts';
import type { FakeService } from './fake-service.ts';

const WIDE = { width: 1280, height: 860 };
const PHONE = { width: 390, height: 844 };
const WAIT = 30000;
const NAME = SERVICE.name;
let h: Harness;
let browser: Browser;
let svc: FakeService;

before(async () => {
  assert.ok(existsSync(path.join(CLIENT, 'dist', 'index.html')), 'build the app first: pnpm run build');
  svc = await startService();
  const servers = [{ name: NAME, label: SERVICE.label, url: `${svc.url}/mcp/`, scopes: SERVICE.scopes, appOnly: true, appUrl: `${svc.url}/` }];
  h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: 'ada', id: 1001 } },
      settings: { GATEWAY_CONNECT_SERVERS: JSON.stringify(servers) },
      secrets: { GATEWAY_CONNECT_KEY: '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff' },
    },
  });
  browser = await launchBrowser(chromium);
  await h.board('ada').post('runs', 'a channel to run things in');
});

after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
});

const id = (t: string) => `[data-testid="${t}"]`;
const RUN_PATH = `**/w/*/connect/${NAME}/workflows/*/run`;

async function open(viewport = WIDE) {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('[ada] page error:', e.message));
  return { context, page };
}
// The sheet's form; when it does not come, what the sheet says instead.
async function form(page: Page) {
  try {
    await page.locator(id('run-form')).waitFor({ timeout: WAIT });
  } catch (e) {
    const said = await page.locator('[role="dialog"]').allInnerTexts().catch(() => []);
    const body = await page.locator('body').innerText().catch(() => '');
    const button = await page.locator(id('composer-run-workflow')).count();
    throw new Error(`no run form; the sheet says: ${JSON.stringify(said)}; the run button is ${button ? 'there' : 'gone'}; the page: ${body.slice(0, 400).replace(/\n+/g, ' | ')}`, { cause: e });
  }
}
// The dialog is gone for good (its exit animation done), as it is for a person who looks before tapping again.
const gone = (page: Page) => page.locator('[role="dialog"]').waitFor({ state: 'detached', timeout: WAIT });
const agents = (page: Page) => page.goto(`${h.appUrl}/settings`).then(() => page.locator(id('connected-services')).waitFor({ timeout: WAIT }));
const channel = async (page: Page, viewport?: { width: number; height: number }) => {
  await page.goto(`${h.appUrl}/boards/e2e/c/runs`);
  await page.locator(id('channel-title')).filter({ hasText: '#runs' }).waitFor({ timeout: WAIT });
  return viewport;
};

test('a Connect link pressed is spent: one flow, not two, until the page is shown again', async () => {
  const { context, page } = await open();
  await agents(page);
  const requests = [];
  await page.route(`**/connect/${NAME}/start`, (route) => {
    requests.push(route.request().url());
    return route.fulfill({ status: 204 }); // the browser stays where it is, as when the back button restores a page
  });
  const link = page.locator(id(`connect-${NAME}`));
  assert.match(await link.innerText(), /Connect/i);
  await link.click({ noWaitAfter: true });
  await page.waitForFunction((sel) => /Opening/i.test(document.querySelector(sel)?.textContent || ''), id(`connect-${NAME}`));
  assert.equal(await link.getAttribute('aria-disabled'), 'true');
  await link.click({ noWaitAfter: true, force: true });
  await page.waitForTimeout(300);
  assert.equal(requests.length, 1, 'the second press started nothing');
  // The page is shown again as it was (the back button): the card is ready again.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await page.waitForFunction((sel) => /^Connect$/i.test(document.querySelector(sel)?.textContent?.trim() || ''), id(`connect-${NAME}`));
  assert.equal(await link.getAttribute('aria-disabled'), null);
  await context.close();
});

test('the return from the consent page says "connected" only when the connections then read agree', async () => {
  const { context, page } = await open();
  // Not connected, and a URL that claims it (a stale link): no success is said, and the card says it is not.
  await page.goto(`${h.appUrl}/settings?connected=${NAME}`);
  await page.waitForURL((u) => u.pathname === '/settings' && u.search === '', { timeout: WAIT });
  await page.locator(id('connect-error')).waitFor({ timeout: WAIT });
  assert.match(await page.locator(id('connect-error')).innerText(), /did not complete/i);
  assert.equal(await page.locator(id('connect-hint')).count(), 0);
  assert.match(await page.locator(id(`connect-status-${NAME}`)).innerText(), /Not connected/i);
  // Really connecting: the same URL, and now it is true.
  await page.goto(`${h.appUrl}/connect/${NAME}/start`);
  await page.waitForURL((u) => u.pathname === '/settings' && u.search === '', { timeout: WAIT });
  await page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  assert.equal(await page.locator(id('connect-error')).count(), 0);
  assert.match(await page.locator(id(`connect-status-${NAME}`)).innerText(), /Connected/i);
  await context.close();
});

test('a disconnect is busy until a read confirms it, and is said then', async () => {
  const { context, page } = await open();
  await agents(page);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const deletes = [];
  await page.route(`**/connect/${NAME}`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deletes.push(route.request().url());
    await gate;
    return route.continue();
  });
  await page.locator(id(`connect-manage-toggle-${NAME}`)).click();
  await page.locator(id(`disconnect-${NAME}`)).click();
  await page.locator(id('disconnect-confirm')).click();
  await page.waitForFunction((sel) => (document.querySelector(sel) as HTMLButtonElement | null)?.disabled === true, id(`disconnect-${NAME}`));
  assert.match(await page.locator(id(`disconnect-${NAME}`)).innerText(), /Disconnecting/i);
  assert.equal(deletes.length, 1);
  release();
  await page.locator(id('connect-hint')).filter({ hasText: /disconnected/i }).waitFor({ timeout: WAIT });
  assert.match(await page.locator(id(`connect-status-${NAME}`)).innerText(), /Not connected/i);
  assert.equal(deletes.length, 1, 'one request');
  // Connected again for the runs below.
  await page.goto(`${h.appUrl}/connect/${NAME}/start`);
  await page.waitForURL((u) => u.pathname === '/settings' && u.search === '', { timeout: WAIT });
  await page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  await context.close();
});

test('a double tap on Run is one request, and a retry after an answer that never came carries the same Idempotency-Key', async () => {
  const { context, page } = await open();
  await channel(page);
  const seen: (string | null)[] = [];
  await page.route(RUN_PATH, async (route) => {
    seen.push(route.request().headers()['idempotency-key'] || null);
    if (seen.length === 1) {
      // The service starts it; the answer is lost on the way back.
      await route.fetch();
      return route.abort('connectionreset');
    }
    return route.continue();
  });
  const before = svc.launches.length;
  await page.locator(id('composer-run-workflow')).click();
  await form(page);
  await page.locator(id('run-workflow')).selectOption('pr-review');
  await page.locator(id('run-field-url')).fill('https://github.com/o/r/pull/9');
  await page.locator(id('run-submit')).dblclick();
  await page.locator(id('run-error')).waitFor({ timeout: WAIT });
  assert.equal(seen.length, 1, 'the second tap of the double tap was not a request');
  assert.match(seen[0] ?? '', /^run-[a-z0-9]{8,}$/);
  assert.match(await page.locator(id('run-error')).innerText(), /reach your board|Try again/i);
  assert.equal(await page.locator(id('run-field-url')).inputValue(), 'https://github.com/o/r/pull/9', 'the form is as it was');
  // Run again: the same run, so the same key.
  await page.locator(id('run-submit')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });
  await gone(page);
  assert.equal(seen.length, 2);
  assert.equal(seen[1], seen[0], 'the retry is the same request');
  // The service has the key's repeat to answer with the first run (gateway's own half is a follow-up);
  // this fake service does not, so it started twice: what is asserted is what the app sends.
  assert.equal(svc.launches.length - before, 2);
  await page.locator('[data-sonner-toast]').filter({ hasText: 'Started PR review' }).first().waitFor({ timeout: WAIT });
  // The next run is another run: another key.
  await page.unroute(RUN_PATH);
  const keys: (string | null)[] = [];
  await page.route(RUN_PATH, (route) => {
    keys.push(route.request().headers()['idempotency-key'] || null);
    return route.continue();
  });
  await page.locator(id('composer-run-workflow')).click();
  await form(page);
  await page.locator(id('run-workflow')).selectOption('nightly');
  await page.locator(id('run-submit')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });
  assert.equal(keys.length, 1);
  assert.notEqual(keys[0], seen[0]);
  await context.close();
});

test('a run on its way survives closing the sheet and crossing to a phone: reopened it is still going, and it is said once', async () => {
  const { context, page } = await open();
  await channel(page);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  await page.route(RUN_PATH, async (route) => {
    calls += 1;
    await gate;
    return route.continue();
  });
  const before = svc.launches.length;
  await page.locator(id('composer-run-workflow')).click();
  await form(page);
  await page.locator(id('run-workflow')).selectOption('pr-review');
  await page.locator(id('run-field-url')).fill('https://github.com/o/r/pull/10');
  await page.locator(id('run-submit')).click();
  await page.waitForFunction(() => /Starting/i.test(document.querySelector('[data-testid="run-submit"]')?.textContent || ''));
  // The sheet is closed...
  await page.locator(id('run-cancel')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached' });
  await gone(page);
  // ...and opened again: the same run, still going, the form as it was, Run not pressable twice.
  await page.locator(id('composer-run-workflow')).click();
  await form(page);
  assert.match(await page.locator(id('run-submit')).innerText(), /Starting/i);
  assert.equal(await page.locator(id('run-submit')).isDisabled(), true);
  assert.equal(await page.locator(id('run-field-url')).inputValue(), 'https://github.com/o/r/pull/10');
  // Crossing to a phone swaps the dialog for a page: the same run again.
  await page.locator(id('run-cancel')).click();
  await gone(page);
  await page.setViewportSize(PHONE);
  await page.locator(id('composer-plus')).click();
  await page.locator(id('composer-plus-run')).click();
  await form(page);
  assert.equal(await page.locator(id('run-field-url')).inputValue(), 'https://github.com/o/r/pull/10');
  assert.equal(calls, 1, 'one request all along');
  release();
  await page.locator('[data-sonner-toast]').filter({ hasText: 'Started PR review' }).first().waitFor({ timeout: WAIT });
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });
  assert.equal(svc.launches.length - before, 1, 'one run');
  assert.equal(await page.locator('[data-sonner-toast]').filter({ hasText: 'Started PR review' }).count(), 1, 'said once');
  await context.close();
});

test('the offer of the action comes back after a failed read, without a reload', async () => {
  const { context, page } = await open();
  await page.route('**/connect', (route) => route.abort('connectionreset'));
  await channel(page);
  await page.locator(id('composer')).waitFor();
  assert.equal(await page.locator(id('composer-run-workflow')).count(), 0, 'not offered while it cannot be read');
  await page.unroute('**/connect');
  await page.locator(id('composer-run-workflow')).waitFor({ timeout: 20000 });
  await context.close();
});
