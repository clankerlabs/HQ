import test from 'node:test';
import assert from 'node:assert/strict';

import { agentName, attentionLine, bars, compact, headline, numbers, recentLine, tzOffset, type AttentionEntry, type AttentionLine, type Figure, type Overview } from './overview.ts';
import { duration, plural } from './view.ts';

/** One thing that needs a look; what it says does not matter to the headline. */
const entry = (): AttentionEntry => ({ kind: 'failed', agent: 'bob.pod', at: 1 });

const o = (over: Partial<Overview> = {}): Overview => ({
  totals: { runs: 12, done: 10, failed: 2, minutes: 95, added: 1240, removed: 310, commits: 7, tokens: null, tokens_reported: 0 },
  attention_total: 2,
  attention: [entry(), entry()],
  byDay: [],
  ...over,
});

/** The figure with this key; the test fails if there is none. */
function figure(list: readonly Figure[], key: string): Figure {
  const found = list.find((n) => n.key === key);
  assert.ok(found, `a figure ${key}`);
  return found;
}

/** The line that must be there (an attention item of a kind this app knows). */
function said(line: AttentionLine | null): AttentionLine {
  assert.ok(line, 'a line');
  return line;
}

test('figures read as short numbers and durations', () => {
  assert.deepEqual([0, 950, 1000, 1234, 12_400, 999_999, 3_100_000].map(compact), ['0', '950', '1k', '1.2k', '12k', '1M', '3.1M']);
  assert.deepEqual([45_000, 120_000, 3_600_000, 5_700_000, 3_900_000].map(duration), ['45s', '2m', '1h', '1h 35m', '1h 5m']);
  assert.equal(compact(undefined), '0');
  assert.deepEqual([plural(1, 'step'), plural(3, 'step'), plural(2, 'change')], ['1 step', '3 steps', '2 changes']);
});

test("whose agent: 'Your' for the reader, the owner's name for anyone else", () => {
  const name = () => 'Claude Code';
  assert.equal(agentName('bob.pod', { name, me: 'bob' }), 'Your Claude Code');
  assert.equal(agentName('ada.pod', { name, me: 'bob' }), "ada's Claude Code");
});

test('the headline says how it went, and how many things need a look (the real count, not the list length)', () => {
  assert.equal(headline(o()), '10 of 12 tasks finished. 2 need a look.');
  assert.equal(headline(o({ attention_total: 1 })), '10 of 12 tasks finished. 1 needs a look.');
  assert.equal(headline(o({ attention_total: 30, attention: Array.from({ length: 8 }, entry) })), '10 of 12 tasks finished. 30 need a look.');
  assert.equal(headline(o({ attention_total: 0 })), '10 of 12 tasks finished.');
  assert.equal(headline(o({ totals: { runs: 3, done: 3 } })), 'All 3 tasks finished.');
  assert.equal(headline(o({ totals: { runs: 1, done: 1 } })), '1 task finished.');
  assert.equal(headline(o({ totals: { runs: 0 } })), 'No agent work in this period yet.');
  assert.equal(headline(null), 'No agent work in this period yet.');
});

test('the figures say only what the data backs: tokens appear only when a run reported them', () => {
  const plain = numbers(o());
  assert.deepEqual(plain.map((n) => n.key), ['done', 'code', 'commits', 'time']);
  assert.equal(figure(plain, 'code').value, '+1.2k −310');
  assert.equal(figure(plain, 'commits').label, 'Changes shared');
  assert.equal(figure(plain, 'time').value, '1h 35m');
  assert.equal(figure(plain, 'time').sub, 'added up across agents');
  const withTokens = numbers(o({ totals: { ...o().totals, tokens: 52_000, tokens_reported: 4 } }));
  const tokens = figure(withTokens, 'tokens');
  assert.deepEqual([tokens.label, tokens.value, tokens.sub], ['AI usage', '52k tokens', 'from 4 of 12 tasks']);
  assert.equal(numbers(o({ totals: { runs: 1, done: 1, minutes: 0 } })).some((n) => n.key === 'time'), false);
});

test('per-day bars scale to the busiest day and say what did not finish', () => {
  const day = Date.UTC(2026, 10, 8);
  const b = bars([{ day, runs: 4, failed: 1, commits: 2 }, { day: day + 86_400_000, runs: 2, failed: 0, commits: 0 }], { locale: 'en-US' });
  assert.deepEqual(b.map((x) => x.h), [1, 0.5]);
  assert.equal(b[0]?.title, '4 tasks, 1 not finished, 2 changes shared');
  assert.equal(b[1]?.title, '2 tasks');
  assert.deepEqual(bars([]), []);
});

test('attention lines are plain sentences with a reason and a place to go', () => {
  const opts = { name: () => 'Codex', me: 'bob' };
  const failed = said(attentionLine({ kind: 'failed', agent: 'bob.pod', where: '#api', error: 'the agent stopped: refusal', conversation: 'c1', at: 5 }, opts));
  assert.equal(failed.title, "Your Codex couldn't finish in #api");
  assert.equal(failed.detail, 'Reason: the agent stopped: refusal');
  assert.equal(Reflect.get(failed, 'conversation'), undefined, 'a line links nowhere: what was said stays on the board');
  const behind = said(attentionLine({ kind: 'behind', agent: 'ada.pod', repo: 'api', behind: 4, ahead: 0, at: 4 }, opts));
  assert.equal(behind.title, "api is out of date for ada's Codex");
  assert.equal(behind.detail, 'It is 4 changes behind.');
  assert.equal(behind.next, 'ada can ask it to bring the project up to date.', "someone else's agent: the owner's step");
  assert.equal(said(attentionLine({ kind: 'behind', agent: 'bob.pod', repo: 'api', behind: 1, at: 4 }, opts)).next, 'Ask it to bring the project up to date.');
  const diverged = said(attentionLine({ kind: 'diverged', agent: 'ada.pod', repo: 'web', behind: 3, ahead: 2, at: 3 }, opts));
  assert.equal(diverged.title, "web is out of step with the team's copy");
  assert.match(diverged.detail ?? '', /Ask an agent to bring them together/);
  // a kind a newer gateway invents is skipped, never mis-worded
  assert.equal(attentionLine({ kind: 'on-fire', agent: 'ada.pod', at: 1 }, opts), null);
});

test('recent work: what happened, how long, what changed, and whether there is something to review', () => {
  const opts = { name: () => 'Codex', me: 'bob' };
  const r = recentLine({ run: 'r1', agent: 'bob.pod', at: 9, state: 'done', where: '#api', duration_ms: 240_000, files: 3, added: 42, removed: 7, conversation: 'c1' }, opts);
  assert.equal(r.title, 'Your Codex finished in #api');
  assert.equal(r.detail, '4m · 3 files +42 −7');
  assert.equal(r.review, true);
  const none = recentLine({ agent: 'ada.pod', at: 1, state: 'failed', where: '', files: 0, added: 0, removed: 0, duration_ms: 0 }, opts);
  assert.equal(none.title, "ada's Codex couldn't finish in a board thread");
  assert.equal(none.detail, null);
  assert.equal(none.review, false);
});

test("the reader's offset is minutes east of UTC", () => {
  assert.equal(typeof tzOffset(), 'number');
});
