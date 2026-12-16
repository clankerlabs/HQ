import test from 'node:test';
import assert from 'node:assert/strict';

import { createApi, ApiError, type FetchLike } from './api.ts';
import { rowsOf, startPath } from './connect.ts';
import { RUN } from './copy.ts';
import { fieldsOf, kindOf, buildInput, errorText, connectNeed, offeredBy } from './run-workflow.ts';

const WORKFLOW = {
  slug: 'pr-review',
  name: 'PR review',
  input: {
    fields: [
      { name: 'url', type: 'string', description: 'The pull request', required: true },
      { name: 'depth', type: 'number', description: '', required: false },
      { name: 'deep', type: 'boolean', description: '', required: false },
      { name: 'labels', type: 'array', description: '', required: false },
    ],
  },
};

test('fields: the summary read as is, none for a workflow without input or junk; the control follows the type (a lone text field is an area)', () => {
  assert.equal(fieldsOf(WORKFLOW).length, 4);
  const nightly = { slug: 'nightly', input: null };
  assert.deepEqual(fieldsOf(nightly), []);
  assert.deepEqual(fieldsOf(null), []);
  assert.deepEqual(fieldsOf({ input: { fields: [null, { name: '' }, 'x'] } }), []);
  assert.equal(kindOf({ type: 'string' }, 1), 'area');
  assert.equal(kindOf({ type: 'string' }, 3), 'text');
  assert.equal(kindOf({ type: 'boolean' }, 1), 'boolean');
  assert.equal(kindOf({ type: 'array' }, 4), 'area');
  assert.equal(kindOf({ type: 'number' }, 1), 'text');
});

test('buildInput: typed values become the input object; an empty optional field is left out, an empty required one is refused; numbers and JSON are checked', () => {
  const f = fieldsOf(WORKFLOW);
  assert.deepEqual(buildInput(f, { url: ' https://x/pull/1 ', depth: '3', deep: 'yes', labels: '["a","b"]' }), {
    input: { url: 'https://x/pull/1', depth: 3, deep: true, labels: ['a', 'b'] },
  });
  assert.deepEqual(buildInput(f, { url: 'u' }), { input: { url: 'u' } });
  assert.deepEqual(buildInput(f, { url: '  ' }), { error: RUN.required('url') });
  assert.deepEqual(buildInput(f, { url: 'u', depth: 'many' }), { error: RUN.badNumber('depth') });
  assert.deepEqual(buildInput(f, { url: 'u', labels: '[' }), { error: RUN.badJson('labels') });
  assert.deepEqual(buildInput(f, { url: 'u', deep: true }), { input: { url: 'u', deep: true } });
  assert.deepEqual(buildInput([], {}), { input: {} });
});

test('errors: gateway codes have their own sentences; anything else says what it was; connect and reconnect are told apart', () => {
  assert.equal(errorText({ code: 'access_required' }, 'Acme Agents', 'agents.example'), 'Your team does not have Acme Agents access yet. Request it from agents.example.');
  assert.equal(errorText({ code: 'access_required' }, 'Acme Agents'), 'Your team does not have Acme Agents access yet. Ask whoever runs your team.', 'no host: ask whoever runs the team');
  assert.equal(errorText({ code: 'access_required' }), RUN.errors.access_required, 'plain when the connection has no name');
  assert.equal(connectNeed({ code: 'access_required' }), null, 'connecting again cannot help');
  // A refusal never repeats the service's own words.
  for (const text of Object.values(RUN.errors)) assert.ok(!/subscription|credit|plan|billing/i.test(text), text);
  assert.equal(errorText({ code: 'weird', message: 'boom' }), RUN.errorOther);
  assert.equal(connectNeed({ code: 'not_connected' }), 'connect');
  assert.equal(connectNeed({ code: 'scope_missing' }), 'reconnect');
  assert.equal(connectNeed({ code: 'rate_limited' }), null);
  assert.equal(connectNeed(null), null);
  assert.equal(startPath('clanker-chat'), '/connect/clanker-chat/start');
});

test('the action is offered only when the server lists the app-only clanker-chat connection', () => {
  const rows = rowsOf({ servers: [{ name: 'clanker', label: 'C', connected: true }, { name: 'clanker-chat', label: 'Workflows', appOnly: true, connected: false }] });
  assert.equal(rows[0]?.appOnly, undefined);
  assert.equal(rows[1]?.appOnly, true);
  assert.equal(offeredBy(rows)?.name, 'clanker-chat');
  assert.equal(offeredBy(rowsOf({ servers: [{ name: 'clanker-chat', connected: true }] })), null, 'not flagged app-only: not the one');
  assert.equal(offeredBy(rowsOf(null)), null);
});

test('the api: the list is one GET (the workspace named only when asked), a run one same-origin POST with the channel, thread and input; a refusal carries the code', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  /** The n-th call the api made. */
  const callAt = (n: number) => {
    const c = calls[n];
    assert.ok(c && c.init, `call ${n}`);
    return { url: c.url, init: c.init };
  };
  const answers: { status?: number; body: unknown }[] = [
    { body: { workspace: null, workspaces: [], workflows: [] } },
    { status: 201, body: { runId: 'r1', url: 'https://app/x/r1', posted: true } },
    { status: 409, body: { error: 'x', code: 'not_connected', detail: 'connect the service first' } },
  ];
  const f: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const a = answers.shift();
    assert.ok(a, 'an answer is queued');
    return new Response(JSON.stringify(a.body), { status: a.status || 200 });
  };
  const api = createApi({ fetch: f });
  await api.chatWorkflows('ws one');
  assert.equal(callAt(0).url, '/w/ws%20one/connect/clanker-chat/workflows');
  assert.equal(callAt(0).init.method, 'GET');
  assert.deepEqual(await api.runChatWorkflow('ws', 'pr review', { channel: 'c1', threadId: 'm1', input: { url: 'u' }, name: 'PR review' }), { runId: 'r1', url: 'https://app/x/r1', posted: true });
  assert.equal(callAt(1).url, '/w/ws/connect/clanker-chat/workflows/pr%20review/run');
  assert.equal(callAt(1).init.method, 'POST');
  assert.equal(new Headers(callAt(1).init.headers).get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(callAt(1).init.body)), { channel: 'c1', threadId: 'm1', input: { url: 'u' }, name: 'PR review' });
  await assert.rejects(api.runChatWorkflow('ws', 'x', { channel: 'c1' }), (e) => e instanceof ApiError && e.status === 409 && e.code === 'not_connected');
  assert.deepEqual(JSON.parse(String(callAt(2).init.body)), { channel: 'c1' }, 'nothing is sent that was not given');
});
