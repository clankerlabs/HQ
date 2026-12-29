// apps/client/e2e/release-checks.e2e.ts -- the release checks on a phone, against a real gateway and board: offered once
// GitHub is connected, turned on, GitHub signed in to, and then the tasks a check makes, handed to an agent or declined.
// The connectors are the fake of integration.ts; the check itself is the app's own code (gateway's lib/release-check),
// run here against a made-up GitHub and posting to the address the app was given.
//
//   pnpm run build && pnpm run test:e2e
//
// RELEASES_SHOTS=<folder> keeps a picture of every step.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

import { GATEWAY, launchBrowser, startHarness, type Harness } from './harness.ts';
import { NAME, declared, startFakeIntegration, type FakeIntegration } from './integration.ts';
import { auditPhone } from './phone-audit.ts';

interface Check {
  check(options: { fetch: (url: string, init?: RequestInit) => Promise<Response>; token: string; hq: string; now: number }): Promise<{ suggested: number }>;
}
const { check } = (await import(path.join(GATEWAY, 'lib', 'release-check', 'check.ts'))) as Check;
const { now, publicWorld } = (await import(path.join(GATEWAY, 'test', 'fake-releases.mjs'))) as { now: number; publicWorld: () => (url: string) => Response };

const WAIT = 8000;
const id = (t: string) => `[data-testid="${t}"]`;
let h: Harness;
let browser: Browser;
let svc: FakeIntegration;
let page: Page;

const tap = (t: string) => page.locator(id(t)).tap();
const see = (t: string, hasText?: string | RegExp) => page.locator(id(t)).filter(hasText === undefined ? {} : { hasText }).first().waitFor();
const app = () => svc.state.managed.made.at(-1)!;
let n = 0;
/** What is on the screen stands up to a phone, and is kept as a picture when asked for. */
async function look(name: string) {
  n += 1;
  if (process.env.RELEASES_SHOTS) await page.screenshot({ path: path.join(process.env.RELEASES_SHOTS, `${n}-${name}.png`) });
  assert.deepEqual(await auditPhone(page), [], name);
}
/** The app at the connectors looks once, as its timer or a press of Look now has it do. */
const lookOnce = () => {
  const world = publicWorld();
  const { address, key } = app().accounts.hq!;
  const hq = `${address}/${key}`;
  return check({ now, token: 't', hq, fetch: async (url, init) => (url === hq ? fetch(url, init) : world(url)) });
};

before(async () => {
  svc = await startFakeIntegration();
  // The team set GitHub up when it connected it, so nothing of that is asked again.
  svc.state.clients.push({ id: 'ocl_team', clientId: 'team', clientSecret: null, issuer: 'https://prv_github.example', revision: 1 });
  const tools = declared(svc, { manage: true });
  h = await startHarness({ gateway: { users: { ghp_ada: { login: 'ada', id: 1001 } }, repos: ['acme/shop', 'acme/site'], ...tools, secrets: { ...tools.secrets, GATEWAY_BROKER_SECRET: 'e'.repeat(64) } } });
  await h.startAgent('ada.pod');
  await h.board('ada')('POST', '/messages', { channel: 'general', text: 'Good morning' });
  browser = await launchBrowser(chromium);
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  page = await context.newPage();
  page.setDefaultTimeout(WAIT);
  await page.goto(`${h.appUrl}/settings`);
  await tap(`connect-${NAME}`);
  await page.locator(id(`connectors-${NAME}`)).waitFor();
});
after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
});

test('offered beside a connected GitHub, turned on with a channel of its own, and on to GitHub in one go', async () => {
  await see('releases-line', /release worth taking/);
  await page.locator(id('releases-line')).scrollIntoViewIfNeeded();
  await look('offer');
  await tap('releases-offer');
  await see('releases-off', /Once a day/);
  await look('turn-on');
  const [left] = await Promise.all([page.waitForEvent('framenavigated', (f) => f.url().includes('/finish/')), tap('releases-on')]);
  assert.match(left.url(), /\/finish\/con_app_made_1_github$/, 'no page of ours in between');
});

test('back from GitHub the first look starts by itself, and says so', async () => {
  await page.goto(`${h.appUrl}/account/${NAME}/con_app_made_1_github`);
  await page.waitForURL(/\/manage\/tools\/releases$/);
  await see('releases-said', /Looking now/);
  assert.deepEqual([app().daily, app().ran], [true, 1]);
  await look('looking');
  assert.equal((await lookOnce()).suggested, 4);
  await see('releases-said', /Last looked/);
  await see('releases-follow', /traefik/);
  await look('on');
});

test('what is looked at is a tap, and stays', async () => {
  const react = page.locator(id('releases-follow-npm:react'));
  assert.equal(await react.isChecked(), true);
  await react.tap();
  await page.waitForFunction((t) => !(document.querySelector(t) as HTMLInputElement).disabled, id('releases-follow-npm:react'));
  await page.reload();
  await see('releases-follow');
  assert.equal(await react.isChecked(), false);
});

test('the suggestions are tasks: one is declined, one is handed to my agent in its own thread', async () => {
  await page.goto(`${h.appUrl}/boards/${h.boardName}/tasks`);
  await see('task-list', /Security: upgrade traefik from 3\.3\.7 to 3\.8\.3/);
  await page.getByText('Ask my agent').first().waitFor();
  await look('tasks');
  const { tasks } = (await h.board('ada')('GET', '/tasks?channel=releases')).data as unknown as { tasks: { message: { id: string; labels: Record<string, string> } }[] };
  const of = (key: string) => tasks.find((t) => t.message.labels.release === key)!.message.id;
  await tap(`task-skip-${of('npm:react')}`);
  await page.locator(id(`task-${of('npm:react')}`)).waitFor({ state: 'detached' });
  await tap(`task-ask-${of('image:traefik')}`);
  await page.waitForURL((u) => u.search.includes('thread='));
  await page.getByText('please look at this release').first().waitFor();
  await page.getByText('Release checks', { exact: true }).first().waitFor();
  await page.getByText('@ada/pod', { exact: true }).first().waitFor();
  await look('asked');
  const thread = (await h.board('ada')('GET', `/messages/${of('image:traefik')}`)).data;
  assert.match(JSON.stringify(thread), /please look at this release/);
});

test('turned off, it is offered again', async () => {
  await page.goto(`${h.appUrl}/manage/${NAME}/releases`);
  await tap('releases-turn-off');
  await tap('releases-turn-off-yes');
  await see('releases-line', /release worth taking/);
  assert.equal(svc.state.managed.made.length, 0);
});
