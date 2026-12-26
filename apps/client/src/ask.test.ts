import test from 'node:test';
import assert from 'node:assert/strict';

import { attentionDraft, quote } from './ask.ts';

test('a quote is one collapsed, capped, marked line', () => {
  assert.equal(quote('a\n\n  b   c'), '> a b c');
  const long = quote('x'.repeat(1000));
  assert.equal(long.length, 2 + 400);
  assert.ok(long.endsWith('…'));
});

test('an attention draft quotes the row; a repository that is behind carries the request', () => {
  const behind = attentionDraft({ kind: 'behind', repo: 'api', title: 'api is out of date for Your Codex', detail: 'It is 4 changes behind the shared copy.' });
  assert.match(behind, /^About this on my Agents screen:\n> api is out of date for Your Codex It is 4 changes behind the shared copy\.\n\nPlease bring api up to date/);
  const failed = attentionDraft({ kind: 'failed', title: "Your Codex couldn't finish in #api", detail: 'Reason: boom' });
  assert.ok(failed.endsWith('\n\n'), 'a failed run asks nothing for the person');
});
