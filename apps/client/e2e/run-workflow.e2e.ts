// apps/client/e2e/run-workflow.e2e.ts -- "Run on <service>…" in a real browser,
// against a real gateway and a FAKE SERVICE this test starts: the composer
// offers the action, the sheet sends a person who has not connected to the
// same place the permissions are (You), and once connected it lists their
// workflows, asks for the chosen one's input and runs it; gateway posts
// "Started …" with the run's link on the workspace's BOARD, as the person, in
// the channel the sheet was opened from (or as a reply in the thread), and it
// arrives through the board's feed like any other message.
//
//   pnpm run build && pnpm run test:e2e
//
// The service is ONE loopback http server (the issuer and the API on one
// host, as the unit suite's fake service in apps/gateway/test has it;
// connect.e2e.ts proves discovery across two hosts). GATEWAY_CONNECT_SERVERS
// declares only the app-only `clanker-chat` connection: its MCP url (whose
// ORIGIN is the one host the person's token may go to), its scopes and the
// service's app origin for the run's link. gateway discovers the issuer
// (RFC 9728, then RFC 8414), sends the browser to `/as/authorize` -- which
// consents at once and comes straight back with a code -- and exchanges the
// code (PKCE) for an access token AND a refresh token, which it keeps; no
// key is minted for an app-only connection. The API answers the two calls
// gateway makes, `GET /api/v1/workflows/definitions` and `POST
// /api/v1/workflows/:slug/launch`, and records each with its bearer and body.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

import { launchBrowser, startHarness, portOf, CLIENT } from './harness.ts';
import type { Harness } from './harness.ts';

const WIDE = { width: 1280, height: 860 };
// A hop through gateway (a cold Auth object on first use) and the service.
const WAIT = 30000;
const NAME = 'clanker-chat';
const LABEL = 'Shared workspace';
const SCOPES = ['library:read', 'workflow:run', 'offline_access'];
const ACCESS = 'at-run-e2e-secret';
const REFRESH = 'rt-run-e2e-secret';
let h: Harness;
let browser: Browser;
let svc: RunService;

// One call the fake service's API took, as it was sent.
interface ApiCall {
  method: string | undefined;
  path: string;
  authorization: string | null;
  workspace: string | string[] | null;
  body: unknown;
}
interface RunService {
  server: http.Server;
  seen: { authorize: Record<string, string>[]; token: (string | undefined)[]; api: ApiCall[] };
  url: string;
  close(): Promise<void>;
}

// The fake service: discovery, a consent page that agrees at once, a token
// endpoint, and the two workflow routes -- recording what each was sent.
async function startService(): Promise<RunService> {
  const seen: RunService['seen'] = { authorize: [], token: [], api: [] };
  const codes = new Map<string, string | null>(); // code -> code_challenge
  let n = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const url = new URL(req.url ?? '', 'http://x');
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return send(200, { resource: `${svc.url}/mcp/`, authorization_servers: [`${svc.url}/as`] });
      }
      if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server/as') {
        return send(200, {
          issuer: `${svc.url}/as`,
          authorization_endpoint: `${svc.url}/as/authorize`,
          token_endpoint: `${svc.url}/as/token`,
          code_challenge_methods_supported: ['S256'],
          client_id_metadata_document_supported: true,
        });
      }
      if (req.method === 'GET' && url.pathname === '/as/authorize') {
        const p = url.searchParams;
        seen.authorize.push(Object.fromEntries(p));
        const code = `code-${++n}`;
        codes.set(code, p.get('code_challenge'));
        const back = new URL(p.get('redirect_uri') ?? '');
        back.searchParams.set('code', code);
        back.searchParams.set('state', p.get('state') || '');
        res.writeHead(302, { location: back.toString() });
        return res.end();
      }
      if (req.method === 'POST' && url.pathname === '/as/token') {
        const form: Record<string, string> = Object.fromEntries(new URLSearchParams(raw));
        seen.token.push(form.grant_type);
        const challenge = codes.get(form.code ?? '');
        const s256 = createHash('sha256').update(form.code_verifier || '').digest('base64url');
        if (form.grant_type !== 'authorization_code' || !challenge || challenge !== s256) return send(400, { error: 'invalid_grant' });
        codes.delete(form.code ?? ''); // one use
        return send(200, { access_token: ACCESS, token_type: 'bearer', expires_in: 3600, refresh_token: REFRESH, scope: SCOPES.join(' ') });
      }
      if (url.pathname.startsWith('/api/v1/')) {
        seen.api.push({ method: req.method, path: url.pathname, authorization: req.headers.authorization || null, workspace: req.headers['x-workspace-id'] || null, body: raw ? JSON.parse(raw) : null });
        if (req.headers.authorization !== `Bearer ${ACCESS}`) return send(401, { error: { code: 'UNAUTHORIZED', message: 'no' } });
        if (req.method === 'GET' && url.pathname === '/api/v1/workflows/definitions') {
          return send(200, {
            workflows: [
              {
                slug: 'pr-review',
                name: 'PR review',
                description: 'Review a pull request and post notes',
                category: 'dev',
                inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The pull request' }, deep: { type: 'boolean' } }, required: ['url'] },
              },
              { slug: 'nightly', name: 'Nightly', description: '', category: 'general', inputSchema: null },
            ],
          });
        }
        const m = /^\/api\/v1\/workflows\/([^/]+)\/launch$/.exec(url.pathname);
        if (req.method === 'POST' && m) return send(201, { runId: `run-${m[1]}-${seen.api.length}`, status: 'started' });
      }
      return send(404, { error: { code: 'NOT_FOUND', message: 'nope' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { server, seen, url: `http://127.0.0.1:${portOf(server)}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

before(async () => {
  assert.ok(existsSync(path.join(CLIENT, 'dist', 'index.html')), 'build the app first: pnpm run build');
  svc = await startService();
  const servers = [{ name: NAME, label: LABEL, url: `${svc.url}/mcp/`, scopes: SCOPES, appOnly: true, appUrl: `${svc.url}/` }];
  // Signed in: a connection is a person's, and only a person's own verified
  // token runs a workflow (an agent's never acts as its owner there).
  h = await startHarness({
    gateway: {
      users: { ghp_ada: { login: 'ada', id: 1001 } },
      settings: { GATEWAY_CONNECT_SERVERS: JSON.stringify(servers) },
      secrets: { GATEWAY_CONNECT_KEY: '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff' },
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

  // The action is there (the server offers `clanker-chat`); not connected,
  // the sheet sends the person to Settings, under Connected services, where the one card
  // is, and nothing has been asked of the service's API.
  const action = page.locator(id('composer-run-workflow'));
  await action.waitFor({ timeout: WAIT });
  assert.equal(await action.getAttribute('aria-label'), `Run on ${LABEL}…`);
  await action.click();
  await page.locator(id('run-connect')).waitFor({ timeout: WAIT });
  const link = page.locator(id('run-connect-link'));
  assert.equal(await link.getAttribute('href'), '/settings');
  assert.match(await page.locator(id('run-connect')).innerText(), /under Connected services/);
  assert.equal(svc.seen.api.length, 0);

  // The link opens Settings and its Connected services card; Connect there goes out to the
  // consent page, back to gateway's callback, back to Settings.
  await link.click();
  await page.waitForURL((u) => u.pathname === '/settings', { timeout: WAIT });
  await page.locator(id('connected-services')).waitFor({ timeout: WAIT });
  await page.locator(id(`connect-${NAME}`)).click();
  await page.locator(id('connect-hint')).waitFor({ timeout: WAIT });
  await page.locator(id(`connect-status-${NAME}`)).filter({ hasText: 'Connected' }).waitFor({ timeout: WAIT });
  assert.equal(svc.seen.authorize.length, 1);
  assert.equal(svc.seen.authorize[0]?.scope, SCOPES.join(' '), "the connection's own scopes");
  assert.equal(svc.seen.authorize[0]?.client_id, `${h.gwUrl}/connect/${NAME}/client.json`);
  assert.deepEqual(svc.seen.token, ['authorization_code'], 'one code exchange, PKCE checked');

  // Back in the channel: the sheet lists the workflows; the first takes input.
  await page.goto(`${h.appUrl}/boards/e2e/c/runs`);
  await page.locator(id('channel-title')).filter({ hasText: '#runs' }).waitFor({ timeout: WAIT });
  await page.locator(id('composer-run-workflow')).click();
  await page.locator(id('run-form')).waitFor({ timeout: WAIT });
  const options = await page.locator(`${id('run-workflow')} option`).allInnerTexts();
  assert.deepEqual(options, ['PR review', 'Nightly']);
  assert.equal(await page.locator(id('run-description')).innerText(), 'Review a pull request and post notes');
  await page.locator(id('run-field-url')).waitFor();
  await page.locator(id('run-field-deep')).waitFor();
  // A required field left empty stops the run here, before the service is asked.
  await page.locator(id('run-submit')).click();
  assert.equal(await page.locator(id('run-error')).innerText(), 'url is required.');
  await page.locator(id('run-field-url')).fill('https://github.com/o/r/pull/7');
  await page.locator(id('run-field-deep')).check();
  await page.locator(id('run-submit')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });

  // The launch went to the service with the person's bearer and `{inputs}`,
  // and no workspace header (the connection lists none: the consent's).
  const launch = svc.seen.api.filter((c) => c.method === 'POST');
  assert.equal(launch.length, 1);
  const launched = launch[0];
  assert.ok(launched, 'one launch');
  assert.equal(launched.path, '/api/v1/workflows/pr-review/launch');
  assert.equal(launched.authorization, `Bearer ${ACCESS}`);
  assert.equal(launched.workspace, null);
  assert.deepEqual(launched.body, { inputs: { url: 'https://github.com/o/r/pull/7', deep: true } });
  const listed = svc.seen.api.filter((c) => c.method === 'GET');
  assert.ok(listed.length >= 1 && listed.every((c) => c.path === '/api/v1/workflows/definitions' && c.authorization === `Bearer ${ACCESS}`));

  // "Started …" as a new thread of the channel, from the board's feed, with the run's link at the service's app.
  const started = page.locator(id('msg-body')).filter({ hasText: 'Started PR review on Shared workspace' });
  await started.waitFor({ timeout: WAIT });
  assert.equal(await started.locator('a').getAttribute('href'), `${svc.url}/workflows/runs/run-pr-review-${svc.seen.api.indexOf(launched) + 1}`);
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
  await page.locator(id('run-workflow')).selectOption('nightly');
  await page.locator(id('run-submit')).click();
  await page.locator(id('run-form')).waitFor({ state: 'detached', timeout: WAIT });
  await pane.locator(id('msg-body')).filter({ hasText: 'Started Nightly on Shared workspace' }).waitFor({ timeout: WAIT });
  const nightly = svc.seen.api.filter((c) => c.method === 'POST')[1];
  assert.ok(nightly, 'a second launch');
  assert.equal(nightly.path, '/api/v1/workflows/nightly/launch');
  assert.deepEqual(nightly.body, { inputs: {} }, 'a workflow that takes no input is sent none');
  await page.locator('[data-testid^="replies-"]').filter({ hasText: '1 reply' }).waitFor({ timeout: WAIT });
  // Two runs announced: one as a thread of the channel, the other only as a reply in its thread.
  assert.equal(await page.locator(id('msg-body')).filter({ hasText: 'Started Nightly' }).count(), 1, 'the thread run is in the pane alone');
  const nightlyRoot = await root.first().getAttribute('data-id');
  assert.ok(nightlyRoot, 'the message names its id');
  const inThread = await h.board('ada').thread(nightlyRoot);
  assert.deepEqual(inThread.map((m) => [m.re, /^Started Nightly on Shared workspace/.test(m.text)]), [[null, false], [nightlyRoot, true]]);

  // The person's token (and its refresh token) reached nothing the page read, nor gateway's log.
  await page.waitForTimeout(200);
  const all = bodies.join('\n') + (await page.content());
  assert.ok(bodies.some((t) => t.includes('"pr-review"')) && bodies.some((t) => t.includes('Started Nightly')), 'the list and the run\'s answer were read');
  for (const secret of [ACCESS, REFRESH]) {
    assert.ok(!all.includes(secret), 'never in a page-visible answer');
    assert.ok(!h.gatewayLog.includes(secret), "never in gateway's log");
  }
  await context.close();
});
