// apps/client/e2e/manage-apps.e2e.ts -- managing an integration's apps in a real browser, against a real gateway and
// the fake integration declared as managed here (integration.ts): what stands behind the card in Settings, on pages
// of their own. An app added by its address, who may use an app, its schedules and webhooks, its code, what was used,
// groups; and which apps a person's agents may use, whose answers are given here (the harness runs no tools server).
//
//   pnpm run build && pnpm run test:e2e

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { Browser, BrowserContext, Page } from 'playwright';

import type { AgentsApps } from '../src/api.ts';
import { launchBrowser, startHarness } from './harness.ts';
import type { Harness } from './harness.ts';
import { NAME, declared, startFakeIntegration } from './integration.ts';
import type { FakeIntegration } from './integration.ts';

const WAIT = 30000;
const APP = 'app_connector.github';
const id = (t: string) => `[data-testid="${t}"]`;
let h: Harness;
let browser: Browser;
let svc: FakeIntegration;
let context: BrowserContext;
let page: Page;

before(async () => {
  svc = await startFakeIntegration();
  h = await startHarness({ gateway: { users: { ghp_ada: { login: 'ada', id: 1001 } }, ...declared(svc, { manage: true }) } });
  browser = await launchBrowser(chromium);
  context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.addCookies([{ name: 'e2e_user', value: 'ada', url: h.appUrl }]);
  page = await context.newPage();
  page.setDefaultTimeout(WAIT);
  await page.goto(`${h.appUrl}/settings`);
  await page.locator(id(`connect-${NAME}`)).click();
  await page.locator(id(`apps-${NAME}`)).waitFor();
});
after(async () => {
  await browser?.close();
  await h?.stop();
  await svc?.close();
});

const tap = (t: string) => page.locator(id(t)).click();
const see = (t: string, hasText?: string | RegExp) => page.locator(id(t)).filter(hasText === undefined ? {} : { hasText }).waitFor();
const gone = (t: string) => page.locator(id(t)).waitFor({ state: 'detached' });

test('an app that is in no list is added by its address; one that takes only a key says so', async () => {
  await tap(`apps-add-${NAME}`);
  await see('app-pick-weather', /Asks for a key/);
  await see('app-pick-github', /You sign in/);
  await tap('app-by-address');
  await page.locator(id('server-name')).fill('Payments');
  await page.locator(id('server-url')).fill('https://token-only.example/mcp');
  await tap('server-add');
  await see('server-problem', /takes only a key/);
  await page.locator(id('server-url')).fill('https://mcp.pay.example/mcp');
  await tap('server-add');
  await see('app-app_srv_1', 'Payments');
});

test('the page of an app: a manager keeps it to a group made there, a schedule is turned on and run, a webhook set', async () => {
  await tap(`app-manage-${APP}`);
  await see('manage-schedules', /Every day at 09:30/);
  await tap('who-groups');
  await tap('who-save');
  await see('who-problem', /at least one group/);
  await page.locator(id('who-group-grp_1')).check();
  await tap('who-save');
  await gone('who-save');
  assert.deepEqual(svc.state.managed.access.get(APP)?.audience, { kind: 'groups', groups: ['grp_1'] });

  await tap('schedule-syncEveryHour-on');
  await tap('schedule-syncEveryHour-run');
  await see('schedule-syncEveryHour', /Went well/);
  await tap('schedule-dailyDigest-on');
  await see('schedule-dailyDigest-ask');
  assert.ok(await page.locator(id('schedule-dailyDigest-ask')).isChecked(), 'one of the person’s own asks unless they say otherwise');
  assert.equal(await page.locator(id('schedule-syncEveryHour-ask')).count(), 0, 'one for everyone has nobody to ask');

  await tap('webhook-issueEvents-set');
  await tap('webhook-issueEvents-save');
  await see('webhook-issueEvents-problem', /project is needed/);
  await page.locator(id('form-project')).fill('hq');
  await tap('webhook-issueEvents-save');
  await see('webhook-whk_1-finish');

  // What is left to do at the service, on its own page, and back.
  await page.route('**/tools/webhooks/**', (route) => route.fulfill({ json: route.request().method() === 'POST' ? { step: 'done' } : { step: 'set', instructions: 'Add it at **Acme**.', address: 'https://tools.example/hook', revision: 'r1', fields: [], secret: 'sig-1' } }));
  await tap('webhook-whk_1-finish');
  await see('webhook-secret', 'sig-1');
  await tap('webhook-done');
  await see('webhook-said');
  await tap('webhook-back');
  await see('manage-app');
});

test('code: what does not work is said and not used, and what does is; an earlier version is one tap away', async () => {
  await tap('manage-code');
  const file = page.locator(id('code-file'));
  await file.fill('export default {{');
  await tap('code-save');
  await see('code-not-built', /index\.ts:1:17/);
  await file.fill('export default 2;');
  assert.ok(await page.locator(id('code-path')).isDisabled(), 'no other file is opened over what was typed');
  await tap('code-save');
  await see('code-live');
  assert.equal(svc.state.managed.files[0]?.content, 'export default 2;');
  assert.equal(await page.locator(id('version-dep_2')).getAttribute('data-live'), 'yes');
  await page.locator(id('version-dep_1')).getByRole('button').click();
  await page.locator(`${id('version-dep_1')}[data-live="yes"]`).waitFor();
});

test('what was used, page by page; groups are made and removed', async () => {
  await page.goto(`${h.appUrl}/settings`);
  await tap(`apps-activity-${NAME}`);
  await see('tool-call', /send/);
  await tap('tool-calls-older');
  await page.locator(id('tool-call')).nth(1).waitFor();
  await gone('tool-calls-older');

  await page.goto(`${h.appUrl}/settings`);
  await tap(`apps-groups-${NAME}`);
  await tap('group-new');
  await page.locator(id('group-name')).fill('Sales');
  await page.locator(id('group-person-usr_ada')).check();
  await tap('group-save');
  await see('group-grp_2', /1 person/);
  await tap('group-remove-grp_2');
  await tap('group-remove-grp_2-yes');
  await gone('group-grp_2');
  assert.deepEqual(svc.state.managed.groups.map((g) => g.name), ['Design']);
});

test('a member opens the same page with nothing of a manager’s on it', async () => {
  svc.state.role = 'member';
  await page.goto(`${h.appUrl}/manage/${NAME}/apps/${APP}`);
  await see('manage-schedules');
  for (const t of ['manage-who', 'manage-code', 'manage-remove']) assert.equal(await page.locator(id(t)).count(), 0, t);
  assert.ok(await page.locator(id('schedule-syncEveryHour-on')).isDisabled());
  svc.state.role = 'owner';
});

test('which apps the agents have: going to only some ends their connection before the choice is saved, and starts it again after', async () => {
  const held: AgentsApps = { limited: false, apps: [{ id: 'a', name: 'Mail', on: true, ready: true }, { id: 'b', name: 'Files', on: true, ready: false }], others: [] };
  const did: string[] = [];
  await page.route('**/connect', (route) => route.fulfill({ json: { servers: [{ name: 'team', label: 'Team', service: 'Team', purpose: 'agents', connected: true, apps: true }] } }));
  await page.route('**/connect/team', (route) => {
    did.push(route.request().method());
    return route.fulfill({ status: 204 });
  });
  await page.route('**/connect/team/start', (route) => {
    did.push('start');
    return route.fulfill({ status: 302, headers: { location: `${h.appUrl}/settings?connected=team` } });
  });
  await page.route('**/tools/agents', (route) => {
    const post = route.request().postData();
    if (post) did.push(post);
    return route.fulfill({ json: held });
  });
  await page.goto(`${h.appUrl}/settings`);
  await see('agents-apps-now', 'Every app');
  await tap('agents-apps-change');
  await tap('agents-some');
  await see('agents-again');
  assert.ok(await page.locator(id('agents-app-b')).isDisabled(), 'an app without the person’s account cannot be given');
  await tap('agents-save');
  await see('agents-problem', /at least one app/);
  assert.deepEqual(did, []);
  await page.locator(id('agents-app-a')).check();
  await tap('agents-save');
  await see('connect-hint');
  assert.deepEqual(did, ['DELETE', '{"apps":["a"]}', 'start']);
});
