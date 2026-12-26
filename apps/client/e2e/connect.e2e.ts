// apps/client/e2e/connect.e2e.ts -- the Connected services card of Settings
// in a real browser, against a real gateway and a FAKE ISSUER this test starts
// (issuer.ts): ONE card for the service, whose one Connect runs both approvals
// (the agents' key, then the app's own) in a row; stopping in the middle says
// what is missing; each is turned off on its own under Manage; a service that
// said the team has no access is a disabled card; a team with no such service
// sees no card at all. The Agents screen holds no card: one line while the
// agents' approval is not given, with a button to the card on You.
//
//   pnpm run build && pnpm run test:e2e
//
// The service is two loopback http servers, shaped like the real one: the
// API host (the MCP resource, its protected-resource metadata, /mint and
// /revoke-key) and a SECOND host, the issuer, under a path (`<app>/auth`).
// NOTHING about OAuth is configured in gateway: GATEWAY_CONNECT_SERVERS names
// the server's MCP url and its mint/revoke URLs alone, so this is the
// one-click path whole. gateway DISCOVERS the endpoints --
// `<api>/.well-known/oauth-protected-resource/mcp` (RFC 9728) names the
// issuer, `<app>/.well-known/oauth-authorization-server/auth` (RFC 8414)
// its endpoints, with client metadata documents and S256 -- and its client
// id is a URL of its own. `<app>/auth/oauth2/authorize` FETCHES that client
// document, checks that its `client_id` is the URL it was fetched from, that
// the `redirect_uri` is one it lists and that every scope asked for is one
// it lists (a refusal is a 400 on the issuer, as the real one answers),
// then sends the browser straight back to
// gateway's callback with a code (nobody to click Allow); the token endpoint answers a
// JSON access token for that code and that client id, /mint answers `{key}`
// for the bearer -- the durable key gateway stores -- and /revoke-key, which
// Disconnect calls with DELETE and the key as the bearer (a minted key
// revokes itself; RFC 7009 would revoke nothing). gateway holds
// GATEWAY_CONNECT_KEY (32 bytes, hex) to encrypt the row.


import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

import { launchBrowser, startHarness, CLIENT } from './harness.ts';
import type { Harness } from './harness.ts';
import { MINTED_KEY, issued, refuse, servers, startIssuer } from './issuer.ts';
import type { ClientDocument, Issuer } from './issuer.ts';

const WIDE = { width: 1280, height: 860 };
// A hop through gateway (a cold Auth object on first use) and the issuer.
const WAIT = 30000;
const POD = 'service'; // the agents' key: the server's own id, never shown
const APP = 'service-app'; // the app's own connection
const SERVICE = 'Shared workspace'; // the display name: the card's one name
const KEYS = { GATEWAY_CONNECT_KEY: '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff' };
const USERS = { ghp_ada: { login: 'ada', id: 1001 }, ghp_bob: { login: 'bob', id: 1002 } };
let h: Harness;
// One row of the app's listing of connections (GET /connect).
interface ConnectRow {
  name: string;
  service: string;
  purpose: string;
  access?: string;
}
const rowsOf = (listing: string) => (JSON.parse(listing) as { servers: ConnectRow[] }).servers;
const rowNamed = (rows: ConnectRow[], name: string) => {
  const row = rows.find((r) => r.name === name);
  assert.ok(row, `the listing has ${name}`);
  return row;
};
let none: Harness | undefined; // a gateway whose repository declares no connection
let browser: Browser;
let issuer: Issuer;

before(async () => {
  assert.ok(existsSync(path.join(CLIENT, 'dist', 'index.html')), 'build the app first: pnpm run build');
  issuer = await startIssuer();
  // Signed in: a connection is a person's, so gateway must know who asks
  // (a verified token, as the Pages worker's cookie carries one).
  h = await startHarness({ gateway: { users: USERS, settings: { GATEWAY_CONNECT_SERVERS: JSON.stringify(servers(issuer)) }, secrets: KEYS } });
  browser = await launchBrowser(chromium);
});

after(async () => {
  await browser?.close();
  await h?.stop();
  await none?.stop();
  await issuer?.close();
});

async function signIn(harness: Harness, user: string, viewport = WIDE) {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'e2e_user', value: user, url: harness.appUrl }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error(`[${user}] page error:`, e.message));
  return { context, page };
}

const id = (t: string) => `[data-testid="${t}"]`;
const you = (harness: Harness) => `${harness.appUrl}/settings`;
const agentsNow = (harness: Harness) => `${harness.appUrl}/agents`;
// The Agents screen once its one read of the connections has come back.
async function openAgents(page: Page, harness: Harness) {
  await Promise.all([page.waitForResponse((r) => r.url() === `${harness.appUrl}/connect` && r.request().method() === 'GET', { timeout: WAIT }), page.goto(agentsNow(harness))]);
  await page.locator(id('pod-agents')).waitFor({ timeout: WAIT });
  await page.waitForTimeout(300);
}
const cards = (page: Page) => page.locator('[data-testid^="connect-card-"]');

test('the service is ONE card in Settings under Connected services, named by its display name; one Connect runs both approvals; Manage turns each off on its own; Agents holds only a line', async () => {
  const ada = await signIn(h, 'ada');
  await ada.page.goto(you(h));
  await ada.page.locator(id('connected-services')).waitFor({ timeout: WAIT });
  assert.equal(await cards(ada.page).count(), 1, 'two rows of one service, one card');
  assert.equal(await ada.page.locator(id(`connect-label-${POD}`)).innerText(), SERVICE, 'the display name, not the server id');
  assert.equal(await ada.page.locator(id(`connect-status-${POD}`)).innerText(), 'Not connected');
  assert.equal(await ada.page.locator(id(`connect-line-${POD}`)).innerText(), 'Your agents can use it');
  assert.equal(await ada.page.locator(id(`connect-line-${APP}`)).innerText(), 'Start its workflows from a channel');
  // The title, then a description in plain words under it (the same for any service), then the status and the two lines.
  const about = "Lets you and your agents use your team's skills and memory there, and lets you start its workflows from a channel.";
  assert.equal(await ada.page.locator(id(`connect-about-${POD}`)).innerText(), about);
  const text = await cards(ada.page).first().innerText();
  assert.match(text, new RegExp(`^${SERVICE}\\s+NOT CONNECTED\\s+${about.replace(/[.]/g, '\\.')}\\s+Not connected\\s+Your agents can use it\\s+Start its workflows from a channel\\s+CONNECT`, 'i'));
  // No server id anywhere on the screen.
  assert.ok(!/service-app/.test(await ada.page.locator(id('connected-services')).innerText()));
  assert.equal(await ada.page.locator(`${id('connected-services')} h2, ${id('connected-services')} h3`).first().innerText().then((t) => t.trim().toLowerCase()), 'connected services', 'the section is headed Connected services');
  // The Agents screen holds no card: one line, and a button that opens the card in Settings.
  await openAgents(ada.page, h);
  assert.equal(await ada.page.locator(id('connected-services')).count(), 0);
  assert.equal(await cards(ada.page).count(), 0);
  assert.equal(await ada.page.locator(id('connections-need')).count(), 1);
  assert.match((await ada.page.locator(id('connections-need')).innerText()).replace(/\s+/g, ' '), new RegExp(`^Your agents cannot use ${SERVICE} yet\\. Allow it in Settings, under Connected services\\. Open Settings$`, 'i'));
  await ada.page.locator(id('connections-open')).click();
  await ada.page.waitForURL((u) => u.pathname === '/settings', { timeout: WAIT });
  await ada.page.locator(id('connected-services')).waitFor({ timeout: WAIT });
  await ada.page.locator(id('connect-hint')).waitFor({ state: 'detached' });

  // Connect: a plain link, followed as a navigation -- out to the issuer's
  // consent page, back to gateway's callback, back to the app, which goes on
  // to the second approval by itself and lands on You.
  const link = ada.page.locator(id(`connect-${POD}`));
  assert.equal(await link.getAttribute('href'), `/connect/${POD}/start`);
  await link.click();
  await ada.page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  assert.equal(await ada.page.locator(id('connect-hint')).innerText(), 'Your agents pick this up in a few seconds.');
  // the return query is taken off the URL
  await ada.page.waitForURL((u) => u.pathname === '/settings' && u.search === '', { timeout: WAIT });
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Connected as Ada at Acme' }).waitFor({ timeout: WAIT });
  assert.equal(await ada.page.locator(id(`connect-line-${POD}`)).getAttribute('data-on'), 'yes');
  assert.equal(await ada.page.locator(id(`connect-line-${APP}`)).getAttribute('data-on'), 'yes');
  assert.equal(await ada.page.locator(id(`connect-${POD}`)).count(), 0, 'nothing left to connect');
  assert.equal(await ada.page.locator(id(`connect-workspaces-${POD}`)).innerText(), 'Covers: Acme, Acme Labs');
  await ada.page.locator(id(`connect-manage-toggle-${POD}`)).click();
  const manage = ada.page.locator(id(`connect-manage-${POD}`));
  assert.equal(await manage.getAttribute('href'), `${issuer.url}/manage`);
  assert.equal(await manage.getAttribute('target'), '_blank');
  assert.equal(await manage.getAttribute('rel'), 'noreferrer');
  assert.equal(await ada.page.locator(id(`connect-note-${POD}`)).innerText(), 'Your agents use it from your cloud computer, and it never holds your key.');
  assert.equal(await ada.page.locator(id(`connect-note-${APP}`)).innerText(), 'This app uses it for you, to start workflows from a channel. Your cloud computer never gets it.');

  // The issuer saw TWO consents (one per approval, each with its own client
  // document and scopes), two code exchanges (PKCE) and ONE mint -- only the
  // agents' key is minted -- and the key is nowhere in the page.
  assert.equal(issued.authorize.length, 2);
  const docs: Record<string, ClientDocument> = Object.fromEntries(
    issued.clientDocs.map((d) => {
      assert.ok(d, 'a client document was read');
      return [String(d.client_id), d];
    }),
  );
  assert.equal(docs[`${h.gwUrl}/connect/${POD}/client.json`]?.scope, 'apikey:pod');
  assert.equal(docs[`${h.gwUrl}/connect/${APP}/client.json`]?.scope, 'workflows:run');
  assert.ok(issued.authorize.every((a) => a.response_type === 'code' && a.code_challenge), 'PKCE');
  assert.equal(issued.token.length, 2);
  assert.ok(issued.token.every((t) => t.code_verifier), 'PKCE');
  assert.equal(issued.mint.length, 1);
  assert.equal(issued.mint[0]?.authorization, 'Bearer <token>');
  assert.equal(issued.mint[0]?.workspace, null, 'the service chooses what it covers: none is named to it');
  assert.ok(!(await ada.page.content()).includes(MINTED_KEY), 'the minted key never reaches the page');
  const listed = await (await fetch(`${h.appUrl}/connect`, { headers: { cookie: 'e2e_user=ada' } })).text();
  assert.ok(!listed.includes(MINTED_KEY), 'nor the listing');
  assert.ok(!h.gatewayLog.includes(MINTED_KEY), "nor gateway's log");
  // The listing says which service and what for.
  const rows = rowsOf(listed);
  assert.deepEqual(rows.map((r) => [r.name, r.service, r.purpose]), [[POD, SERVICE, 'agents'], [APP, SERVICE, 'app']]);

  // Someone else sees the same card, not connected: the connection is per person.
  const bob = await signIn(h, 'bob');
  await bob.page.goto(you(h));
  await bob.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Not connected' }).waitFor({ timeout: WAIT });
  await bob.context.close();

  // Turn off ONE (asked first, one DELETE): the app's own goes, the agents' stays, and the card says what is missing.
  await ada.page.locator(id(`disconnect-${APP}`)).click();
  assert.match(await ada.page.locator('[role="dialog"]').innerText(), /Disconnect Shared workspace for workflows\?/i);
  await ada.page.locator(id('disconnect-cancel')).click();
  // The dialog fades out; asked again once it is gone (a click during the fade
  // is taken by the closing dialog as a click outside it).
  await ada.page.locator('[role="dialog"]').waitFor({ state: 'detached' });
  await ada.page.locator(id(`disconnect-${APP}`)).click();
  await ada.page.locator(id('disconnect-confirm')).click();
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Still to allow: starting its workflows from a channel.' }).waitFor({ timeout: WAIT });
  assert.equal(await ada.page.locator(id(`connect-line-${POD}`)).getAttribute('data-on'), 'yes', 'the agents\' connection is untouched');
  assert.equal(await ada.page.locator(id(`connect-line-${APP}`)).getAttribute('data-on'), 'no');
  assert.equal(issued.revoke.length, 0, 'the app\'s OAuth row has no key to revoke at the service');
  // Agents says nothing while the agents' half is connected.
  await openAgents(ada.page, h);
  assert.equal(await ada.page.locator(id('connections-need')).count(), 0, 'the agents\' approval is in place');
  await ada.page.goto(you(h));
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Still to allow' }).waitFor({ timeout: WAIT });
  const finish = ada.page.locator(id(`connect-${APP}`));
  assert.equal((await finish.textContent())?.trim(), 'Finish connecting');
  assert.equal(await finish.getAttribute('href'), `/connect/${APP}/start`);

  // Finish connecting: the one approval that was missing.
  await finish.click();
  await ada.page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Connected as Ada at Acme' }).waitFor({ timeout: WAIT });
  assert.equal(issued.authorize.length, 3, 'one more consent, not two');

  // Turn off the agents' own: asked first, the key revokes itself at the service.
  await ada.page.locator(id(`connect-manage-toggle-${POD}`)).click();
  await ada.page.locator(id(`disconnect-${POD}`)).click();
  await ada.page.locator(id('disconnect-confirm')).click();
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Still to allow: your agents using it.' }).waitFor({ timeout: WAIT });
  assert.deepEqual(issued.revoke, [{ authorization: 'Bearer <the minted key>' }], 'the minted key revoked itself at the issuer');
  assert.match(await ada.page.locator(id('connect-hint')).innerText(), /^Shared workspace for your agents disconnected\. Your agents pick this up in a few seconds\.$/);
  // ...and the last one: not connected at all (the dialog has faded out first).
  await ada.page.locator('[role="dialog"]').waitFor({ state: 'detached' });
  await ada.page.locator(id(`disconnect-${APP}`)).click();
  await ada.page.locator(id('disconnect-confirm')).click();
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Not connected' }).waitFor({ timeout: WAIT });
  assert.equal((await ada.page.locator(id(`connect-${POD}`)).textContent())?.trim(), 'Connect');
  // The line is back on Agents once the agents' approval is gone.
  await openAgents(ada.page, h);
  assert.equal(await ada.page.locator(id('connections-need')).count(), 1, 'the line is back once the agents\' approval is gone');
  await ada.context.close();
});

test('stopping after the first approval leaves it connected and says what is missing; the consent page refusing is worded on You, and the old Agents address with a return query is sent there', async () => {
  const ada = await signIn(h, 'ada');
  // Only the agents\' approval (no chain was started: the person left it there).
  await ada.page.goto(`${h.appUrl}/connect/${POD}/start`);
  await ada.page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  await ada.page.waitForURL((u) => u.pathname === '/settings' && u.search === '', { timeout: WAIT });
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Still to allow: starting its workflows from a channel.' }).waitFor({ timeout: WAIT });
  assert.equal((await ada.page.locator(id(`connect-${APP}`)).textContent())?.trim(), 'Finish connecting');

  // The consent page refusing: the code is worded where the card is. /settings?connect_error=
  // is where the worker sends the browser: Settings, and nowhere else.
  await ada.page.goto(`${h.appUrl}/settings?connect_error=denied`);
  await ada.page.locator(id('connect-error')).waitFor({ timeout: WAIT });
  assert.equal(await ada.page.locator(id('connect-error')).innerText(), 'You did not allow it on the service.');
  assert.equal(new URL(ada.page.url()).pathname, '/settings');
  // ...and a return from a service goes the same way.
  await ada.page.goto(`${h.appUrl}/settings?connected=${POD}`);
  await ada.page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  assert.equal(new URL(ada.page.url()).pathname, '/settings');
  // The old Agents address with a return query is sent to You, query kept.
  await ada.page.goto(`${h.appUrl}/agents?tab=now&connect_error=denied`);
  await ada.page.locator(id('connect-error')).waitFor({ timeout: WAIT });
  assert.equal(new URL(ada.page.url()).pathname, '/settings');
  // Tidy: both off.
  await ada.page.locator(id(`connect-manage-toggle-${POD}`)).click();
  await ada.page.locator(id(`disconnect-${POD}`)).click();
  await ada.page.locator(id('disconnect-confirm')).click();
  await ada.page.locator(id(`connect-status-${POD}`)).filter({ hasText: 'Not connected' }).waitFor({ timeout: WAIT });
  await ada.context.close();
});

test('a service that says the team has no access is a DISABLED card for a day: its sentence, no Connect to walk to, and no server id', async () => {
  const ada = await signIn(h, 'ada');
  await ada.page.goto(you(h));
  await ada.page.locator(id(`connect-${POD}`)).waitFor({ timeout: WAIT });
  refuse.code = 'ACCESS_REQUIRED';
  try {
    // The one walk that finds out: the consent page, then the service refuses the key.
    await ada.page.locator(id(`connect-${POD}`)).click();
    await ada.page.locator(id('connect-error')).waitFor({ timeout: WAIT });
    assert.equal(await ada.page.locator(id('connect-error')).innerText(), `Your team does not have Shared workspace access yet. Request it from ${new URL(issuer.url).hostname}.`);
    // From now on the card says so and offers nothing to try.
    await ada.page.goto(you(h));
    const refused = ada.page.locator(id(`connect-refused-${POD}`));
    await refused.waitFor({ timeout: WAIT });
    assert.equal(await refused.innerText(), `Your team does not have Shared workspace access yet. Request it from ${new URL(issuer.url).hostname}.`);
    assert.equal(await ada.page.locator(id(`connect-about-${POD}`)).count(), 1, 'the description stays in the disabled state');
    assert.doesNotMatch(await cards(ada.page).first().innerText(), /connect$/i, 'no Connect button');
    assert.equal(await ada.page.locator(id(`connect-${POD}`)).count(), 0, 'no Connect');
    assert.equal(await ada.page.locator(id(`connect-${APP}`)).count(), 0);
    assert.equal(await cards(ada.page).count(), 1);
    assert.ok(!/service-app/.test(await ada.page.locator(id('connected-services')).innerText()));
    // The gateway said it: the row carries it, and only for this person.
    const rows = rowsOf(await (await fetch(`${h.appUrl}/connect`, { headers: { cookie: 'e2e_user=ada' } })).text());
    assert.equal(rowNamed(rows, POD).access, 'refused');
    const bobRows = rowsOf(await (await fetch(`${h.appUrl}/connect`, { headers: { cookie: 'e2e_user=bob' } })).text());
    assert.equal(rowNamed(bobRows, POD).access, undefined);
    // Agents still says its line (the agents cannot use it), and the Connect is on You alone.
    await openAgents(ada.page, h);
    assert.equal(await ada.page.locator(id('connections-need')).count(), 1);
  } finally {
    refuse.code = null;
  }
  await ada.context.close();
});

test('a team whose repository declares no such connection sees no card and no empty section', async () => {
  none = await startHarness({ gateway: { users: USERS, settings: { GATEWAY_CONNECT_SERVERS: '[]' }, secrets: KEYS } });
  const ada = await signIn(none, 'ada');
  await openAgents(ada.page, none);
  assert.equal(await ada.page.locator(id('connected-services')).count(), 0);
  assert.equal(await ada.page.locator(id('connections-notice')).count(), 0, 'no line either');
  assert.doesNotMatch(await ada.page.locator(id('agents')).innerText(), /Connected services|Connected/);
  await ada.page.goto(you(none));
  await ada.page.locator(id('settings')).waitFor({ timeout: WAIT });
  assert.equal(await ada.page.locator(id('connected-services')).count(), 0);
  assert.equal(await cards(ada.page).count(), 0);
  assert.doesNotMatch(await ada.page.locator(id('settings')).innerText(), /Connected services/);
  await ada.context.close();
});
