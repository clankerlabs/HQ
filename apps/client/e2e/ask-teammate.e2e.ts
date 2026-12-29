// apps/client/e2e/ask-teammate.e2e.ts -- several agents of one person, and a teammate who asks one of them: the agent
// button in the message box (a draft goes with the choice), "Ask ada's agent" on ada's page, her yes or no on Home
// before anything runs, and the teammate's own Home. On a phone and beside a pointer, against a real gateway and
// three real runners with the fake coding agent (harness.ts).

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import type { Browser, Page } from 'playwright';

import { launchBrowser, startHarness } from './harness.ts';
import type { AgentHandle, Harness } from './harness.ts';

const WIDE = { viewport: { width: 1280, height: 860 } };
const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const id = (t: string) => `[data-testid="${t}"]`;
let h: Harness;
let browser: Browser;
let claude: AgentHandle;
let codex: AgentHandle;

before(async () => {
  process.env.FAKE_ACP_SAY = 'In src/login.ts.';
  h = await startHarness();
  claude = await h.startAgent('ada.pod', { mode: 'say', repo: 'web' });
  codex = await h.startAgent('ada.pod-codex', { mode: 'say', harness: 'codex' });
  await h.startAgent('ada.pod-agy', { mode: 'say', harness: 'antigravity' });
  browser = await launchBrowser(chromium);
});
after(async () => {
  await browser?.close();
  await h?.stop();
  delete process.env.FAKE_ACP_SAY;
});

async function signIn(user: string, options: object): Promise<Page> {
  const context = await browser.newContext(options);
  await context.addCookies([{ name: 'e2e_user', value: user, url: h.appUrl }]);
  const page = await context.newPage();
  page.on('pageerror', (e) => console.error(`[${user}] page error:`, e.message));
  await page.goto(h.appUrl);
  return page;
}

/** What the agent was asked, as it heard it. */
const heard = (a: AgentHandle): string[] => a.prompts().map((p) => p.text);

for (const [where, options, box] of [['beside a pointer', WIDE, 'composer'], ['on a phone', PHONE, 'home-composer']] as const) {
  test(`${where}: the box says which agent it is to, changing it keeps what is written, and the last choice stays`, async () => {
    const page = await signIn('ada', options);
    const pick = page.locator(id('agent-pick'));
    await pick.waitFor();
    assert.deepEqual(await pick.locator('option').allTextContents(), ['Claude Code', 'Codex', 'Antigravity']);
    const tap = await pick.boundingBox();
    assert.ok(tap && (where !== 'on a phone' || tap.height >= 44), `a phone's button is 44 px high, not ${tap?.height}`);
    const said = `add a test ${where}`;
    await page.locator(id(box)).fill(said);
    await pick.selectOption({ label: 'Codex' });
    assert.equal(await page.locator(id(box)).inputValue(), said);
    await page.locator(id(`${box}-send`)).click();
    await page.locator(id('conversation')).getByText('In src/login.ts.').waitFor();
    assert.ok(heard(codex).some((t) => t.includes(said)), 'Codex was asked');
    assert.ok(!heard(claude).some((t) => t.includes(said)), 'Claude Code was not');
    await page.goto(h.appUrl);
    await pick.waitFor();
    assert.equal(await pick.evaluate((s: HTMLSelectElement) => s.selectedOptions[0]?.textContent), 'Codex');
    await pick.selectOption({ label: 'Claude Code' });
    await page.context().close();
  });
}

for (const [where, options] of [['beside a pointer', WIDE], ['on a phone', PHONE]] as const) {
  test(`${where}: a teammate asks ada's agent from her page; it answers after her yes, and not after "Not now"`, async () => {
    const [ada, bob] = await Promise.all([signIn('ada', options), signIn('bob', options)]);
    const ask = async (text: string) => {
      await bob.goto(`${h.appUrl}/team/ada`);
      await bob.locator(id('person-composer')).fill(text);
      await bob.locator(id('person-composer-send')).click();
      await bob.locator(id('conversation')).getByText('Waiting for ada to say yes').waitFor();
    };
    const first = `where is the login code? (${where})`;
    await ask(first);
    // Bob's Home follows it; ada's asks her, with the whole question.
    await bob.goto(h.appUrl);
    await bob.locator(id('home-working')).locator('li').filter({ hasText: first }).getByText('Waiting for ada to say yes').waitFor();
    const need = ada.locator(id('home-needs')).locator('li').filter({ hasText: 'bob asks Claude Code' });
    await need.waitFor();
    assert.equal(await need.locator(id('need-question')).textContent(), first);
    await need.getByText('without your connectors here or in Claude.').waitFor();
    assert.ok(!heard(claude).some((t) => t.includes(first)), 'nothing ran before her yes');
    await need.getByRole('button', { name: 'Let it answer' }).click();
    const done = bob.locator(id('home-done')).locator('li').filter({ hasText: first });
    await done.waitFor();
    assert.ok(heard(claude).some((t) => t.includes(first)));
    await done.locator('button').click();
    await bob.locator(id('conversation')).getByText('In src/login.ts.').waitFor();
    await need.waitFor({ state: 'detached' });

    const second = `and the tests? (${where})`;
    await ask(second);
    const again = ada.locator(id('home-needs')).locator('li').filter({ hasText: second });
    // From the conversation this time.
    await again.locator('button').first().click();
    await ada.locator(id('ask-deny')).click();
    await bob.locator(id('conversation')).getByText('ada said not now').waitFor();
    assert.ok(!heard(claude).some((t) => t.includes(second)));

    // Bob takes one back himself.
    const third = `never mind (${where})`;
    await ask(third);
    await bob.locator(id('run-stop')).click();
    await bob.locator(id('run-state')).waitFor();
    assert.ok(!heard(claude).some((t) => t.includes(third)));
    const wide = await bob.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(wide, 0, 'nothing slides sideways');
    await Promise.all([ada.context().close(), bob.context().close()]);
  });
}

for (const [where, options, box] of [['beside a pointer', WIDE, 'composer'], ['on a phone', PHONE, 'home-composer']] as const) {
  test(`${where}: a conversation can work in a new copy of the code; the next one starts on the main copy again`, async () => {
    const page = await signIn('ada', options);
    await page.locator(id('agent-pick')).selectOption({ label: 'Claude Code' });
    const copy = page.locator(id('copy-pick'));
    await copy.waitFor();
    assert.deepEqual(await copy.locator('option').allTextContents(), ['Main copy', 'New copy']);
    assert.equal(await copy.inputValue(), 'agent');
    const tap = await copy.boundingBox();
    assert.ok(tap && (where !== 'on a phone' || tap.height >= 44), `a phone's button is 44 px high, not ${tap?.height}`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'nothing slides sideways');
    const said = `change the header ${where}`;
    await page.locator(id(box)).fill(said);
    await copy.selectOption({ label: 'New copy' });
    await page.locator(id(`${box}-send`)).click();
    await page.locator(id('msg-copy')).first().waitFor();
    for (let i = 0; i < 100 && !heard(claude).some((t) => t.includes(said)); i++) await page.waitForTimeout(100);
    const told = heard(claude).find((t) => t.includes(said)) ?? '';
    assert.match(told, /Your working directory is \S+\.worktrees\/pod-[0-9a-f]{8}/);
    await page.goto(h.appUrl);
    await copy.waitFor();
    assert.equal(await copy.inputValue(), 'agent');
    // An agent without a repository has no copy to offer.
    await page.locator(id('agent-pick')).selectOption({ label: 'Codex' });
    await copy.waitFor({ state: 'detached' });
    await page.locator(id('agent-pick')).selectOption({ label: 'Claude Code' });
    await page.context().close();
  });
}
