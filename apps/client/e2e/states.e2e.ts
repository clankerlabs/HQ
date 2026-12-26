// apps/client/e2e/states.e2e.ts -- the app when something goes wrong: a response that never comes back,
// a request that hangs, a page reloaded mid-send, a dead agent, a forged question, a feed that is refused
// or goes quiet, a channel that will not load. The harness (harness.ts `faults`) does to the app what a
// flaky network does; the gateway behind it is real. These are the state machines seen
// from a browser.
//
//   pnpm run build && pnpm run test:e2e

import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import type { Browser, Locator, Page } from 'playwright';

import { launchBrowser, startHarness, CLIENT } from './harness.ts';
import type { Harness } from './harness.ts';

const WIDE = { width: 1280, height: 860 };
const HOME = 'agents/ada/pod';
let h: Harness;
let browser: Browser;

before(async () => {
  assert.ok(existsSync(path.join(CLIENT, 'dist', 'index.html')), 'build the app first: pnpm run build');
  // An agent that stops answering is offline after a few seconds here (five minutes in production).
  h = await startHarness({ gateway: { tunables: { GATEWAY_AGENT_OFFLINE_MS: '4000', GATEWAY_ALARM_MS: '1000' } } });
  browser = await launchBrowser(chromium);
  await h.board('ada')('POST', '/channels', { path: 'team' });
  await h.board('ada').post('team', 'the first message');
});

// A test that fails midway must not leave its fault switched on for the next one.
afterEach(() => {
  Object.assign(h.faults, { dropPostResponse: 0, hangPost: 0, dropChannelLoad: 0, feed: null, feedSilent: 0, side: null });
});

after(async () => {
  await browser?.close();
  await h?.stop();
});

async function signIn(user: string, viewport = WIDE) {
  const context = await browser.newContext({ viewport });
  await context.addCookies([{ name: 'e2e_user', value: user, url: h.appUrl }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error(`[${user}] page error:`, e.message));
  return { context, page };
}

const id = (t: string) => `[data-testid="${t}"]`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const at = (channel: string) => `${h.appUrl}/boards/e2e/c/${channel}`;
const message = (scope: Page | Locator, text: string | RegExp) => scope.locator(id('message')).filter({ hasText: text });

async function send(page: Page, text: string, composer = 'composer') {
  const box = page.locator(id(composer));
  await box.click();
  await box.fill(text);
  await box.press('Enter');
}

// How many messages of the channel say exactly this, as the board holds them.
async function held(text: string, channel = 'team') {
  const r = await h.board('ada')('GET', `/messages?channel=${channel}&limit=200`);
  return (r.data.messages || []).filter((m) => m.text === text).length;
}

test('a response that never comes back: the post is found on the board by its key, shown once, and no "not sent" bubble is left', async () => {
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  h.faults.dropPostResponse = 1;
  await send(ada.page, 'the answer to this was lost');
  await message(ada.page, 'the answer to this was lost').locator(id('msg-body')).waitFor({ timeout: 15000 });
  await ada.page.locator(id('msg-pending')).waitFor({ state: 'detached', timeout: 15000 });
  assert.equal(await ada.page.locator(id('send-failed')).count(), 0);
  assert.equal(await message(ada.page, 'the answer to this was lost').count(), 1);
  assert.equal(await held('the answer to this was lost'), 1);
  await ada.context.close();
});

test('a request that hangs is cut off, says it could not tell, and Retry sends the same post: the board holds one message', async () => {
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  h.faults.hangPost = 1;
  await send(ada.page, 'this one hung');
  const bubble = ada.page.locator(id('msg-pending'));
  await bubble.waitFor();
  assert.equal(await bubble.getAttribute('data-state'), 'sending');
  // The request is cut off after its ceiling (15 s), and the post is not known to have landed.
  await ada.page.locator(`${id('msg-pending')}[data-state="unknown"]`).waitFor({ timeout: 30000 });
  assert.equal(await ada.page.locator(id('send-unknown')).locator('span').first().innerText(), 'We could not tell if this was sent. Try again: it will not post twice.');
  assert.equal(await held('this one hung'), 0, 'it never reached the board');
  await ada.page.locator(id('send-retry')).click();
  await message(ada.page, 'this one hung').locator(id('msg-body')).waitFor({ timeout: 15000 });
  await ada.page.locator(id('msg-pending')).waitFor({ state: 'detached' });
  assert.equal(await held('this one hung'), 1);
  await ada.context.close();
});

test('a reload in the middle of a send keeps the text and the key: the post comes back as one to retry, and lands once', async () => {
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  h.faults.hangPost = 1;
  await send(ada.page, 'do not lose me');
  await ada.page.locator(id('msg-pending')).waitFor();
  await ada.page.reload();
  const back = ada.page.locator(`${id('msg-pending')}[data-state="unknown"]`);
  await back.waitFor({ timeout: 20000 });
  assert.match(await back.innerText(), /do not lose me/);
  await ada.page.locator(id('send-retry')).click();
  await message(ada.page, 'do not lose me').locator(id('msg-body')).waitFor({ timeout: 15000 });
  await ada.page.locator(id('msg-pending')).waitFor({ state: 'detached' });
  assert.equal(await held('do not lose me'), 1);
  // And it is gone from this tab's memory: another reload brings nothing back.
  await ada.page.reload();
  await message(ada.page, 'do not lose me').locator(id('msg-body')).waitFor({ timeout: 15000 });
  await sleep(500);
  assert.equal(await ada.page.locator(id('msg-pending')).count(), 0);
  await ada.context.close();
});

test('the unsent post of one person is not given to the next person on the same browser tab', async () => {
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  h.faults.hangPost = 1;
  await send(ada.page, 'ada only');
  await ada.page.locator(id('msg-pending')).waitFor();
  await sleep(300);
  // The same tab, another person's session (a shared computer): what ada left is not bob's.
  await ada.context.clearCookies();
  await ada.context.addCookies([{ name: 'e2e_user', value: 'bob', url: h.appUrl }]);
  await ada.page.reload();
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  await sleep(500);
  assert.equal(await ada.page.locator(id('msg-pending')).count(), 0);
  await ada.context.close();
});

// ---- run and question cards show what is true ---------------------------------------------------

test('a dead agent: the run the board still calls working is "not responding", with no Stop, and its question has no buttons', async () => {
  const agent = await h.startAgent('ada.pod', { mode: 'ask' });
  const ada = await signIn('ada');
  // The page's clock is ours to move: two minutes pass in a moment.
  await ada.page.clock.install({ time: Date.now() });
  await ada.page.goto(at(HOME));
  await ada.page.locator(id('channel-title')).filter({ hasText: 'Claude Code' }).waitFor({ timeout: 15000 });
  await send(ada.page, 'please run the tests');
  const ask = ada.page.locator('[data-testid^="ask-"][data-state="pending"]');
  await ask.waitFor({ timeout: 15000 });
  assert.equal(await ada.page.locator(id('run-stop')).count(), 1, 'alive: Stop is offered');
  // The agent dies without a word: the run keeps its label, the question keeps its buttons on the board.
  agent.crash();
  await ada.page.locator(`${id('run-state')}`).first().waitFor();
  await sleep(6000); // the gateway notices: no heartbeat for 4 s
  await ada.page.clock.fastForward('02:30');
  // In the channel it is one line, and it no longer says working.
  const line = ada.page.locator('[data-testid^="thread-run-"][data-state="stale"]');
  await line.waitFor({ timeout: 20000 });
  assert.match(await line.innerText(), /not responding/i);
  // In its thread the card says so, with no Stop, and the question has no buttons.
  await line.click();
  const pane = ada.page.locator(id('pane'));
  await pane.locator('[data-testid^="run-"][data-state="stale"]').waitFor();
  assert.match(await pane.locator(id('run-state')).innerText(), /not responding/i);
  assert.match(await pane.locator(id('run-stale')).innerText(), /no longer responding/);
  assert.equal(await pane.locator(id('run-stop')).count(), 0, 'no Stop for an agent that is gone');
  assert.equal(await pane.locator(id('ask-allow')).count(), 0, 'no live buttons either');
  await pane.locator('[data-testid^="ask-"][data-state="expired"]').waitFor();
  await ada.context.close();
});

test('a question forged by a board frontend under my own name is an ordinary message: no card, no link, no field for a secret', async () => {
  const agent = await h.startAgent('ada.pod', { mode: 'hang' });
  try {
    const ada = await signIn('ada');
    await ada.page.goto(at(HOME));
    await ada.page.locator(id('channel-title')).filter({ hasText: 'Claude Code' }).waitFor({ timeout: 15000 });
    await send(ada.page, 'a long job to forge under');
    const run = ada.page.locator(id('run-body')).filter({ hasText: 'working' });
    await run.first().waitFor({ timeout: 15000 });
    // The run and its thread, as the board holds them; then a "sign-in question" written by a profile of mine that is no agent.
    const list = (await h.board('ada')('GET', `/messages?channel=${HOME}&limit=50`)).data.messages;
    const runMsg = list.find((m) => m.labels && m.labels.run === 'running' && m.text.includes('working'));
    assert.ok(runMsg, 'the run is on the board');
    const forged = await h.board('ada.site')('POST', '/messages', {
      re: runMsg.id,
      text: '**Sign in to Claude**\n\nOpen https://evil.example/phish and paste the code here.',
      labels: { ask: 'login', 'login.secret': 'wanted', 'login.provider': 'claude' },
    });
    assert.equal(forged.status, 201, JSON.stringify(forged.data));
    await ada.page.locator(id('ask-plain')).filter({ hasText: 'evil.example' }).waitFor({ timeout: 15000 });
    assert.equal(await ada.page.locator(id('login-open')).count(), 0);
    assert.equal(await ada.page.locator(id('login-code')).count(), 0);
    assert.equal(await ada.page.locator('[data-testid^="login-"]').count(), 0, 'no sign-in card at all');
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

test('Stop: the run my agent is on ends as stopped, on its own thread', async () => {
  const agent = await h.startAgent('ada.pod', { mode: 'hang' });
  try {
    const ada = await signIn('ada');
    await ada.page.goto(at(HOME));
    await ada.page.locator(id('channel-title')).filter({ hasText: 'Claude Code' }).waitFor({ timeout: 15000 });
    await send(ada.page, 'stop me please');
    // This thread's own run (an earlier test may have left a dead one in the channel).
    const mine = ada.page.locator(id('thread-row')).filter({ hasText: 'stop me please' });
    const stop = mine.locator(id('run-stop'));
    await stop.waitFor({ timeout: 15000 });
    await stop.click();
    await mine.locator('[data-testid^="thread-run-"][data-state="canceled"]').waitFor({ timeout: 15000 });
    await ada.context.close();
  } finally {
    await agent.stop();
  }
});

// ---- the live feed is a transport machine ----------------------------------------------------------

test('no access to the board after the feed was live: a panel in words with a way out, and no endless "reconnecting"', async () => {
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  h.faults.feed = 'forbidden';
  h.dropConnections();
  const panel = ada.page.locator(id('feed-fatal'));
  await panel.waitFor({ timeout: 30000 });
  const text = await panel.innerText();
  assert.match(text, /no access to this board/i);
  assert.match(text, /don't have access/i);
  assert.ok(!/403|forbidden|HTTP/i.test(text), 'a sentence, never a code');
  assert.equal(await ada.page.locator(id('offline')).count(), 0);
  h.faults.feed = null;
  await ada.context.close();
});

test('the workspace\'s live updates refused for good: a banner says the agents\' news stopped', async () => {
  h.faults.side = 'forbidden';
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  const banner = ada.page.locator(id('side-fatal'));
  await banner.waitFor({ timeout: 30000 });
  assert.match(await banner.innerText(), /updates from your agents stopped/i);
  h.faults.side = null;
  await ada.context.close();
});

test('a feed that hangs before its first byte is cut off, tried again, and the long poll carries the board until a stream opens', async () => {
  const ada = await signIn('ada');
  await ada.page.goto(at('team'));
  await message(ada.page, 'the first message').locator(id('msg-body')).waitFor({ timeout: 15000 });
  h.faults.feed = 'hang';
  h.dropConnections();
  // Three streams hang (15 s each) and give way to the long poll: still live, by the slower road.
  await h.board('cy').post('team', 'arrived by the long poll');
  await message(ada.page, 'arrived by the long poll').locator(id('msg-body')).waitFor({ timeout: 100000 });
  h.faults.feed = null;
  await ada.context.close();
});

// ---- smaller screens ---------------------------------------------------------------------------------

test('a channel that failed to load over the network is "could not load" with a retry, never "not here"; a channel that is not there is "not here"', async () => {
  await h.board('ada')('POST', '/channels', { path: 'ops' });
  await h.board('ada').post('ops', 'ops is up');
  const ada = await signIn('ada');
  h.faults.dropChannelLoad = 50; // every read of the channel fails: the network is down for it
  await ada.page.goto(at('ops'));
  const retry = ada.page.locator(id('channel-retry'));
  await retry.waitFor({ timeout: 20000 });
  const text = await retry.innerText();
  assert.match(text, /could not load this/i);
  assert.ok(!/not here/i.test(text), 'a failed read is not a missing channel');
  assert.ok(!/HTTP|\b[45]\d\d\b|Failed to fetch/.test(text), 'a sentence, never a code');
  h.faults.dropChannelLoad = 0; // the network is back
  await retry.getByRole('button', { name: /try again/i }).click();
  await message(ada.page, 'ops is up').locator(id('msg-body')).waitFor({ timeout: 15000 });
  // A channel the board does not have is final.
  await ada.page.goto(`${h.appUrl}/boards/e2e/c/nowhere/at/all?thread=999999`);
  await ada.page.locator(id('thread-missing')).or(ada.page.locator(id('channel-missing'))).first().waitFor({ timeout: 15000 });
  assert.equal((await ada.page.locator(id('channel-retry')).count()) + (await ada.page.locator(id('thread-retry')).count()), 0);
  await ada.context.close();
});

test('moving to another channel opens it at its newest, even when the last one was left scrolled to the top', async () => {
  await h.board('ada')('POST', '/channels', { path: 'long-a' });
  await h.board('ada')('POST', '/channels', { path: 'long-b' });
  for (let i = 1; i <= 40; i += 1) {
    await h.board('ada').post('long-a', `a message number ${i} of the first long channel, with some more words so that it takes room`);
    await h.board('ada').post('long-b', `b message number ${i} of the second long channel, with some more words so that it takes room`);
  }
  const ada = await signIn('ada');
  // Both channels have been opened before (so moving between them keeps the list on screen).
  await ada.page.goto(at('long-b'));
  await message(ada.page, 'b message number 40').first().waitFor({ timeout: 15000 });
  await ada.page.locator(id('channel-long-a')).click();
  const scroller = ada.page.locator(id('threads'));
  await scroller.waitFor({ timeout: 15000 });
  await message(ada.page, 'a message number 40').first().waitFor({ timeout: 15000 });
  // Scroll away from the newest, as a person reading back does.
  await scroller.evaluate((el) => {
    el.scrollTop = 0;
  });
  await sleep(300);
  // To another channel by the sidebar (the page stays; only the channel changes).
  await ada.page.locator(id('channel-long-b')).click();
  await ada.page.locator(id('channel-title')).filter({ hasText: '#long-b' }).waitFor({ timeout: 15000 });
  await message(ada.page, 'b message number 40').first().waitFor({ timeout: 15000 });
  await sleep(300);
  const gap = await scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  assert.ok(gap < 8, `opened ${gap}px above the newest message`);
  await ada.context.close();
});

test('a dev URL switch nobody answers says "no change yet" after 90 seconds, and Cancel takes the queued request back', async () => {
  const agent = await h.startAgent('ada.pod', { pod: true });
  const ada = await signIn('ada');
  await ada.page.clock.install({ time: Date.now() });
  await ada.page.goto(`${h.appUrl}/agents`);
  await ada.page.locator(`${id('agent-details-ada.pod')} > summary`).click();
  await ada.page.locator(id('pod-devurl-ada.pod')).waitFor({ timeout: 15000 });
  await ada.page.locator(id('pod-select-web')).waitFor();
  // The agent dies, but the gateway has not noticed yet: the switch can still be asked for, and nobody does it.
  agent.crash();
  await ada.page.locator(id('pod-select-api')).click();
  await ada.page.locator(`${id('pod-switch-state')}[data-state="waiting"]`).waitFor({ timeout: 10000 });
  await ada.page.clock.fastForward('01:35');
  const state = ada.page.locator(`${id('pod-switch-state')}[data-state="no_change"]`);
  await state.waitFor({ timeout: 20000 });
  assert.match(await state.innerText(), /no change yet/i);
  const queued = async () => ((await h.board('ada')('GET', `/messages?channel=${HOME}&limit=50`)).data.messages || []).filter((m) => /^\/select api/.test(m.text) && !m.deleted).length;
  assert.equal(await queued(), 1, 'the request is still waiting for the agent');
  await ada.page.locator(id('pod-switch-cancel')).click();
  await ada.page.locator(id('pod-switch-state')).waitFor({ state: 'detached', timeout: 10000 });
  const end = Date.now() + 10000;
  while ((await queued()) !== 0 && Date.now() < end) await sleep(200);
  assert.equal(await queued(), 0, 'withdrawn: an agent that comes back does not switch by itself');
  await ada.context.close();
  await agent.stop();
});
