// apps/client/e2e/run-workflow.e2e.ts -- a connected integration in a real browser,
// against a real gateway and the FAKE integration of gateway's own suite
// (integration.ts): the composer offers "Run on <integration>…", the sheet sends a
// person who has not connected to Settings, and once connected it lists the
// workflows, asks for the chosen one's input and runs it; gateway posts "Started …"
// on the workspace's BOARD, as the person, in the channel the sheet was opened from
// (or as a reply in the thread), with a link to Work, where the run is followed and
// stopped. Then its apps, in Settings: found in the catalog, an account connected in the app or at
// the integration's own page, and disconnected. Last, what an agent asks its person.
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
import { ASK, WAYS, LABEL, MADE, NAME, declared, pick, startFakeIntegration, started } from './integration.ts';
import type { FakeIntegration } from './integration.ts';

const WIDE = { width: 1280, height: 860 };
// A hop through gateway (a cold Auth object on first use) and the integration.
const WAIT = 30000;
let h: Harness;
let browser: Browser;
let svc: FakeIntegration;

before(async () => {
  assert.ok(existsSync(path.join(CLIENT, 'dist', 'index.html')), 'build the app first: pnpm run build');
  svc = await startFakeIntegration();
  // Signed in: a connection is a person's, and only a person's own verified
  // token runs a workflow (an agent's never acts as its owner there).
  h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: 'ada', id: 1001 } },
      ...declared(svc),
    },
  });
  browser = await launchBrowser(chromium);
});

after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
});

const id = (t: string) => `[data-testid="${t}"]`;

async function send(page: Page, text: string, composer = 'composer') {
  const box = page.locator(id(composer));
  await box.click();
  await box.fill(text);
  await box.press('Enter');
}

test('Run on the service: Connect first, then the list, the input, the run, and "Started …" with its link in the channel and in a thread', async () => {
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error('[ada] page error:', e.message));
  // Every answer the page reads from this origin, and every socket frame: the
  // token must be in none. (The board's feed is a stream that never ends, so
  // its body is not read here; what it carries is the board's own messages,
  // read below through the thread.)
  const bodies: string[] = [];
  page.on('response', (r) => {
    if (r.url().startsWith(h.appUrl) && !/\/events(\?|$)/.test(r.url())) r.text().then((t) => bodies.push(t), () => {});
  });
  page.on('websocket', (ws) => ws.on('framereceived', (f) => bodies.push(String(f.payload))));

  await page.goto(h.appUrl);
  await page.locator(id('sec-channels-add')).click();
  await page.locator(id('new-name')).fill('runs');
  await page.locator(id('new-submit')).click();
  await page.locator(id('channel-title')).filter({ hasText: '#runs' }).waitFor({ timeout: WAIT });

  // The action is there (the server offers the integration); not connected,
  // the sheet sends the person to Settings, under Apps, where the one card
  // is, and nothing has been asked of the service's API.
  const action = page.locator(id('composer-run-workflow'));
  await action.waitFor({ timeout: WAIT });
  assert.equal(await action.getAttribute('aria-label'), 'Start an automation…');
  await action.click();
  await page.locator(id('run-connect')).waitFor({ timeout: WAIT });
  const link = page.locator(id('run-connect-link'));
  assert.equal(await link.getAttribute('href'), '/settings');
  assert.match(await page.locator(id('run-connect')).innerText(), /Connect one in Settings/);
  assert.equal(svc.calls.length, 0);

  // The link opens Settings and its Apps section; Connect there goes out to the
  // consent page, back to gateway's callback, back to Settings.
  await link.click();
  await page.waitForURL((u) => u.pathname === '/settings', { timeout: WAIT });
  await page.locator(id('integrations')).waitFor({ timeout: WAIT });
  await page.locator(id(`connect-${NAME}`)).click();
  await page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  await page.locator(id(`connect-status-${NAME}`)).filter({ hasText: 'Connected' }).waitFor({ timeout: WAIT });
  assert.deepEqual(svc.exchanges.map((e) => [e.grant_type, e.client_id]), [['authorization_code', `${h.gwUrl}/connect/${NAME}/client.json`]], 'one code exchange, PKCE checked');

  // Back in the channel: the sheet lists the workflows; one takes input.
  await page.goto(`${h.appUrl}/boards/e2e/c/runs`);
  await page.locator(id('channel-title')).filter({ hasText: '#runs' }).waitFor({ timeout: WAIT });
  await page.locator(id('composer-run-workflow')).click();
  await page.locator(id('run-form')).waitFor({ timeout: WAIT });
  const options = await page.locator(`${id('run-workflow')} option`).allInnerTexts();
  assert.deepEqual(options, ['nightly', 'pr-review'], 'by name');
  await page.locator(id('run-workflow')).selectOption(pick('pr-review'));
  assert.equal(await page.locator(id('run-description')).innerText(), 'Review a pull request and post notes');
  await page.locator(id('run-field-url')).waitFor();
  await page.locator(id('run-field-deep')).waitFor();
  // A required field left empty stops the run here, before the service is asked.
  await page.locator(id('run-submit')).click();
  assert.equal(await page.locator(id('run-error')).innerText(), 'Fill in url.');
  await page.locator(id('run-field-url')).fill('https://github.com/o/r/pull/7');
  await page.locator(id('run-field-deep')).check();
  await page.locator(id('run-submit')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });

  // The run went to the integration with the person's own token, the input, and a key that names nobody.
  const [launch] = started(svc);
  assert.ok(launch);
  assert.equal(started(svc).length, 1);
  const { key, ...asked } = launch.body as { key: string; workflow: string; input: unknown };
  assert.deepEqual(asked, { workflow: 'pr-review', input: { url: 'https://github.com/o/r/pull/7', deep: true } });
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.match(launch.bearer, /^itok-/);

  // "Started …" as a new thread of the channel, from the board's feed, with a link to Work.
  const said = page.locator(id('msg-body')).filter({ hasText: 'Started pr-review on Tools' });
  await said.waitFor({ timeout: WAIT });
  assert.equal(await said.locator('a').getAttribute('href'), `${h.appUrl}/work?tab=workflows`);
  // It is ada's own post on the board, in that channel.
  const announced = (await h.board('ada')('GET', '/threads?channel=runs')).data.threads.map((t) => t.message);
  assert.deepEqual(announced.map((m) => [m.by.actor, m.channel, m.re]), [['gateway:user:ada', 'runs', null]]);

  // From a thread: the run is announced in that thread, not the channel.
  await send(page, 'nightly please');
  const root = page.locator(id('message')).filter({ hasText: 'nightly please' });
  await root.waitFor({ timeout: WAIT });
  await root.hover();
  await root.locator(id('act-thread')).click();
  const pane = page.locator(id('pane'));
  await pane.waitFor();
  await pane.locator(id('thread-composer-run-workflow')).click();
  await page.locator(id('run-form')).waitFor({ timeout: WAIT });
  await page.locator(id('run-workflow')).selectOption(pick('nightly'));
  await page.locator(id('run-submit')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });
  await pane.locator(id('msg-body')).filter({ hasText: 'Started nightly on Tools' }).waitFor({ timeout: WAIT });
  const nightly = started(svc)[1]?.body as { workflow: string; input: unknown };
  assert.deepEqual([nightly.workflow, nightly.input], ['nightly', {}], 'a workflow that takes no input is sent none');
  await page.locator('[data-testid^="replies-"]').filter({ hasText: '1 reply' }).waitFor({ timeout: WAIT });
  // Two runs announced: one as a thread of the channel, the other only as a reply in its thread.
  assert.equal(await page.locator(id('msg-body')).filter({ hasText: 'Started nightly' }).count(), 1, 'the thread run is in the pane alone');
  const nightlyRoot = await root.first().getAttribute('data-id');
  assert.ok(nightlyRoot, 'the message names its id');
  const inThread = await h.board('ada').thread(nightlyRoot);
  assert.deepEqual(inThread.map((m) => [m.re, /^Started nightly on Tools/.test(m.text)]), [[null, false], [nightlyRoot, true]]);

  // The person's token (and its refresh token) reached nothing the page read, nor gateway's log.
  await page.waitForTimeout(200);
  const all = bodies.join('\n') + (await page.content());
  assert.ok(bodies.some((t) => t.includes('"pr-review"')) && bodies.some((t) => t.includes('Started nightly')), 'the list and the run\'s answer were read');
  for (const secret of ['itok-', 'irt-']) {
    assert.ok(!all.includes(secret), 'never in a page-visible answer');
    assert.ok(!h.gatewayLog.includes(secret), "never in gateway's log");
  }
  await context.close();
});

test('Work, Workflows: the runs, newest first; one that goes is stopped from there', async () => {
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  await page.goto(`${h.appUrl}/work?tab=workflows`);
  await page.locator(id(`runs-${NAME}`)).waitFor({ timeout: WAIT });
  const [first, second] = [...svc.runs.values()];
  assert.ok(first && second, 'the two runs of the test above');
  await page.locator(id(`run-${second.id}`)).waitFor({ timeout: WAIT });
  const shown = await page.locator(`${id(`runs-${NAME}`)} li`).allInnerTexts();
  assert.match(shown[0] ?? '', /nightly[\s\S]*just now/);
  assert.match(shown[1] ?? '', /pr-review/);
  await page.locator(id(`run-stop-${second.id}`)).click();
  await page.locator(id(`run-status-${second.id}`)).filter({ hasText: /stopped/i }).waitFor({ timeout: WAIT });
  assert.equal(svc.runs.get(second.id)?.status, 'terminated');
  assert.equal(svc.runs.get(first.id)?.status, 'running', 'only that one');
  assert.equal(await page.locator(id(`run-stop-${second.id}`)).count(), 0, 'nothing left to stop');
  await context.close();
});

test('an account is connected in the app itself when the integration says how: a manager saves the team\'s OAuth app, the person signs in, or types a token in', async () => {
  svc.state.auth = { notion_db: WAYS };
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  await page.goto(`${h.appUrl}/settings`);
  const begin = async () => {
    await page.locator(id(`connectors-all-${NAME}`)).click();
    await page.locator(id('app-pick-notion_db')).click();
    await page.locator(id('account-step')).waitFor({ timeout: WAIT });
  };
  // The sign-in: set up once, then the service's own page, which this address follows to the end.
  await begin();
  await page.locator(id('signin-id')).fill('cid-1');
  await page.locator(id('signin-secret')).fill('typed');
  await page.locator(id('signin-save')).click();
  await page.locator(id('account-signin')).click();
  await page.waitForURL((u) => u.origin === svc.url, { timeout: WAIT });
  assert.deepEqual(svc.state.clients.map((c) => [c.clientId, c.clientSecret]), [['cid-1', 'typed']]);
  await page.goto(`${h.appUrl}/settings`);
  await page.locator(id('account-remove-acc_notion_db')).click();
  await page.locator(id('account-remove-acc_notion_db-yes')).click();
  await page.locator(id('account-acc_notion_db')).waitFor({ state: 'detached', timeout: WAIT });

  // The token: what is missing is said, and nothing is sent; then it is connected and the app can be removed.
  await begin();
  await page.locator(id('account-other-way')).click();
  const submits = () => svc.calls.filter((c) => c.path.endsWith('/submit')).length;
  await page.locator(id('account-save')).click();
  await page.getByText('Token is needed.').waitFor({ timeout: WAIT });
  assert.equal(submits(), 0);
  assert.equal(await page.locator(id('form-token')).getAttribute('type'), 'password');
  await page.locator(id('form-token')).fill('t-1');
  await page.locator(id('account-save')).click();
  await page.locator(id('account-connected')).waitFor({ timeout: WAIT });
  assert.equal(submits(), 1);
  await page.locator(id('account-leave')).click();
  await page.locator(id('connector-remove-app_connector.notion_db')).click();
  await page.locator(id('connector-remove-app_connector.notion_db-yes')).click();
  await page.locator(id('connector-app_connector.notion_db')).waitFor({ state: 'detached', timeout: WAIT });
  svc.state.auth = {};
  await context.close();
});

test('the team\'s app at a service is made with nothing typed in: GitHub makes it and sends the manager back, and Google\'s file is chosen', async () => {
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  const begin = async (auth: unknown) => {
    svc.state.auth = { notion_db: auth };
    await page.goto(`${h.appUrl}/settings`);
    await page.locator(id(`connectors-all-${NAME}`)).click();
    await page.locator(id('app-pick-notion_db')).click();
    await page.locator(id('account-step')).waitFor({ timeout: WAIT });
  };

  // GitHub, stood in for: what gateway does with its answer is its own suite's (test/integrations.test.mjs).
  await begin(MADE.button(h.githubUrl));
  let at = '';
  let asked: Record<string, string> = {};
  await context.route(`${h.githubUrl}/**`, async (route) => {
    asked = Object.fromEntries(new URLSearchParams(route.request().postData() ?? ''));
    await route.fulfill({ contentType: 'text/html', body: 'GitHub' });
  });
  const taken: unknown[] = [];
  await context.route('**/app/made', async (route) => {
    taken.push(route.request().postDataJSON());
    await route.fulfill({ status: 204 });
  });
  await page.locator(id('app-make')).click();
  await page.waitForURL((u) => u.origin === h.githubUrl, { timeout: WAIT });
  const state = new URL(page.url()).searchParams.get('state') ?? '';
  const back = (JSON.parse(asked.manifest ?? '{}') as { redirect_url: string }).redirect_url;
  at = new URL(back).pathname.replace(/\/app$/, '');
  assert.match(at, new RegExp(`^/account/${NAME}/[^/]+$`));
  await page.goto(`${h.appUrl}${new URL(back).pathname}?code=c-1&state=${state}`);
  await page.locator(id('account-step')).waitFor({ timeout: WAIT });
  assert.equal(new URL(page.url()).pathname, at, 'back at the account it was for');
  assert.deepEqual(taken, [{ code: 'c-1', state }], 'the answer is taken once');

  // Google: another kind of file is refused with what to do, and the right one is all there is to it.
  await begin(MADE.file);
  const redirect = (await page.locator(id('signin-redirect')).textContent()) ?? '';
  const choose = (value: unknown) => page.locator(id('app-choose')).setInputFiles({ name: 'client.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(value)) });
  await choose({ installed: { client_id: 'g-1', client_secret: 's-1' } });
  await page.locator(id('app-problem')).waitFor({ timeout: WAIT });
  assert.equal(svc.state.clients.some((c) => c.clientId === 'g-1'), false);
  await choose({ web: { client_id: 'g-1', client_secret: 's-1', redirect_uris: [redirect.match(/https?:\/\/\S+/)?.[0]] } });
  await page.locator(id('account-signin')).waitFor({ timeout: WAIT });
  assert.equal(svc.state.clients.find((c) => c.clientId === 'g-1')?.clientSecret, 's-1');
  svc.state.auth = {};
  await context.close();
});

test('what an agent asks, at the address it gives: all of the call is shown, one answer is sent, and it says so', async () => {
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  // The harness runs no tools server: what gateway answers about one is its own suite's (test/tools-person.test.mjs).
  const answers: unknown[] = [];
  await page.route('**/tools/approvals/**', async (route) => {
    const post = route.request().method() === 'POST';
    if (post) answers.push(route.request().postDataJSON());
    await route.fulfill({ json: post ? { status: 'answered' } : ASK });
  });
  const open = () => page.goto(`${h.appUrl}/approve/apr_1?sessionId=s&grantId=g`);
  await open();
  await page.getByText('Let your agent use Mail?').waitFor({ timeout: WAIT });
  assert.equal(await page.locator(id('approve-tool')).innerText(), 'send');
  const shown = await page.locator(id('approve-input')).innerText();
  for (const [name, value] of Object.entries(ASK.input)) assert.ok(shown.includes(name) && shown.includes(String(value)), `${name} is shown, with all it holds`);
  await page.locator(id('approve-yes')).click();
  await page.locator(id('approve-said')).filter({ hasText: /allowed/i }).waitFor({ timeout: WAIT });
  await open();
  await page.locator(id('approve-no')).click();
  await page.locator(id('approve-said')).filter({ hasText: /not allowed/i }).waitFor({ timeout: WAIT });
  assert.deepEqual(answers, [{ action: 'accept', content: {} }, { action: 'decline' }]);
  await context.close();
});

test('Settings, the apps: one is found and connected at its own page, then disconnected; a member who manages nothing there changes nothing', async () => {
  const context = await browser.newContext({ viewport: WIDE });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  const page = await context.newPage();
  await page.goto(`${h.appUrl}/settings`);
  await page.locator(id('account-acc_github')).waitFor({ timeout: WAIT });
  await page.locator(id(`connectors-all-${NAME}`)).click();
  await page.locator(id('app-search')).fill('noti');
  await page.locator(id('app-pick-github')).waitFor({ state: 'detached', timeout: WAIT });
  await page.locator(id('app-pick-notion_db')).click();
  // The page is the integration's own: a link that opens beside the app, which follows along.
  const link = page.locator(id('account-page'));
  await link.waitFor({ timeout: WAIT });
  const [other] = await Promise.all([context.waitForEvent('page'), link.click()]);
  await other.getByText('Connected.').waitFor({ timeout: WAIT });
  await other.close();
  await page.locator(id('account-connected')).waitFor({ timeout: WAIT });
  await page.locator(id('account-leave')).click();
  await page.locator(id('account-acc_notion_db')).waitFor({ timeout: WAIT });

  // Disconnected: asked first, then gone.
  await page.locator(id('account-remove-acc_notion_db')).click();
  await page.locator(id('account-remove-acc_notion_db-yes')).click();
  await page.locator(id('account-acc_notion_db')).waitFor({ state: 'detached', timeout: WAIT });
  assert.equal(await page.locator(id('account-acc_github')).count(), 1, 'the other one is as it was');

  // Someone who may not change the team's accounts there sees them, and who can.
  svc.state.role = 'member';
  await page.reload();
  await page.locator(id(`connectors-managers-${NAME}`)).waitFor({ timeout: WAIT });
  assert.equal(await page.locator(id(`connectors-all-${NAME}`)).count(), 0);
  assert.equal(await page.locator(id('account-remove-acc_github')).count(), 0);
  svc.state.role = 'owner';
  await context.close();
});
