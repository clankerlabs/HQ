// src/run-flow.test.ts -- "Run on <service>…" as the composer lives it,
// against a fake service: the run's state is held above the sheet (closing, reopening or
// crossing the breakpoint loses nothing), a double tap is one run, and a retry after a response
// that never came is the SAME request -- the idempotency key (`Idempotency-Key`) -- so it cannot
// start two. Plus the request itself: the header, and the same errors api.ts gives.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, createApi, type ChatWorkflow, type FetchLike } from './api.ts';
import { createRunFlows, runRequest, type RunDone, type RunFlow, type RunRequest, type RunResult } from './run-flow.ts';

const WORKFLOWS: ChatWorkflow[] = [
  { slug: 'pr-review', name: 'PR review', description: '', input: { fields: [{ name: 'url', type: 'string', required: true }, { name: 'deep', type: 'boolean' }] } },
  { slug: 'nightly', name: 'Nightly', description: '', input: null },
];
const where = { workspace: 'e2e', channel: 'team', threadRoot: null };
const refusal = (status: number, code: string) => new ApiError(status, code, 'x');
const offline = () => new ApiError(0, 'offline', 'down');
const tick = () => new Promise((r) => setImmediate(r));

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** What the fake service answers: the list of workflows and a run. */
interface Calls {
  list: (workspace: string) => Promise<{ workflows?: ChatWorkflow[] }>;
  run: (request: RunRequest) => Promise<RunResult | null>;
}

function setup(over: Partial<Calls> = {}) {
  const log: { lists: number; runs: RunRequest[]; done: RunDone[] } = { lists: 0, runs: [], done: [] };
  let n = 0;
  const calls: Calls = {
    list: async () => ({ workflows: WORKFLOWS }),
    run: async () => ({ runId: 'r1', posted: true }),
    ...over,
  };
  const flows = createRunFlows({
    api: {
      chatWorkflows: (ws) => {
        log.lists += 1;
        return calls.list(ws);
      },
    },
    run: (req) => {
      log.runs.push(req);
      return calls.run(req);
    },
    newKey: () => `key-${++n}-abcdefgh`,
    onDone: (what) => log.done.push(what),
    staleMs: 1000,
    now: () => Date.now(),
  });
  const flow = flows.flow(where);
  flow.setService('Workspace', 'agents.example');
  /** The n-th run request sent. */
  const sent = (i: number): RunRequest => {
    const r = log.runs[i];
    assert.ok(r, `run request ${i}`);
    return r;
  };
  return { flows, flow, log, calls, sent };
}

const fill = (flow: RunFlow, url = 'https://example.test/pr/1') => {
  flow.select('pr-review');
  flow.setValue('url', url);
};

test('opening reads the workflows once and picks the first; the form waits as it was filled', async () => {
  const t = setup();
  await t.flow.open();
  assert.equal(t.flow.snapshot().state, 'ready');
  assert.equal(t.flow.snapshot().slug, 'pr-review');
  assert.equal(t.log.lists, 1);
  fill(t.flow, 'half typed');
  await t.flow.open(); // the sheet closed and opened again
  assert.equal(t.log.lists, 1, 'not read again');
  assert.equal(t.flow.snapshot().values.url, 'half typed');
});

test('a double tap on Run is one run, and it carries an idempotency key', async () => {
  const gate = deferred<RunResult | null>();
  const t = setup({ run: () => gate.promise });
  await t.flow.open();
  fill(t.flow);
  const a = t.flow.submit();
  const b = t.flow.submit();
  assert.equal(t.flow.snapshot().state, 'submitting');
  assert.equal((await b).ok, false, 'the second tap is refused');
  assert.equal(t.log.runs.length, 1);
  assert.match(t.sent(0).key ?? '', /^key-1-/);
  assert.deepEqual(t.sent(0).body, { channel: 'team', input: { url: 'https://example.test/pr/1' }, name: 'PR review' });
  gate.resolve({ runId: 'r1', posted: true });
  await a;
  assert.equal(t.flow.snapshot().state, 'announced');
  assert.deepEqual(t.log.done, [{ kind: 'announced', name: 'PR review' }]);
});

test('a run in flight survives the sheet: closed, reopened or swapped for a drawer, it is the same run', async () => {
  const gate = deferred<RunResult | null>();
  const t = setup({ run: () => gate.promise });
  await t.flow.open();
  fill(t.flow);
  const going = t.flow.submit();
  // The sheet unmounts (closing, or the breakpoint swapping the dialog for a drawer) and mounts again.
  const again = t.flows.flow(where);
  assert.equal(again, t.flow, 'the same flow, held above the sheet');
  assert.equal(again.snapshot().state, 'submitting');
  await again.open();
  assert.equal(again.snapshot().state, 'submitting', 'reopened: still going');
  assert.equal((await again.submit()).ok, false, 'and Run cannot be pressed again');
  gate.resolve({ runId: 'r1', posted: true });
  await going;
  assert.equal(t.log.runs.length, 1);
  assert.equal(t.log.done.length, 1, 'said once, whoever was looking');
});

test('the run started but the channel could not be told: said so, and not as a failure', async () => {
  const t = setup({ run: async () => ({ runId: 'r1', posted: false }) });
  await t.flow.open();
  fill(t.flow);
  await t.flow.submit();
  assert.equal(t.flow.snapshot().state, 'started');
  assert.deepEqual(t.log.done, [{ kind: 'started', name: 'PR review' }]);
});

test('a retry after a response that never came is the same request: the same key', async () => {
  let fail = true;
  const t = setup({
    run: async () => {
      if (fail) throw offline();
      return { runId: 'r1', posted: true };
    },
  });
  await t.flow.open();
  fill(t.flow);
  await t.flow.submit();
  assert.equal(t.flow.snapshot().state, 'ready', 'the form is kept');
  assert.match(t.flow.snapshot().error ?? '', /./);
  fail = false;
  await t.flow.submit();
  assert.equal(t.log.runs.length, 2);
  assert.equal(t.sent(1).key, t.sent(0).key, 'one run, however many times it was asked for');
  assert.equal(t.flow.snapshot().state, 'announced');
});

test('a server error is an unknown outcome too: the retry keeps its key; a refusal does not', async () => {
  const errors = [refusal(502, 'upstream_unreachable'), refusal(400, 'invalid_input')];
  const t = setup({
    run: async () => {
      if (errors.length) throw errors.shift();
      return { runId: 'r1', posted: true };
    },
  });
  await t.flow.open();
  fill(t.flow);
  await t.flow.submit();
  await t.flow.submit(); // the retry of the 502: same key; answered 400, a refusal
  await t.flow.submit(); // a new attempt after a refusal: a new key
  const keys = t.log.runs.map((r) => r.key);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[2], keys[1]);
});

test('a different run gets a different key; a finished one is not repeated by the next', async () => {
  const t = setup();
  await t.flow.open();
  fill(t.flow, 'one');
  await t.flow.submit();
  t.flow.close();
  await t.flow.open();
  fill(t.flow, 'two');
  await t.flow.submit();
  assert.equal(t.log.runs.length, 2);
  assert.notEqual(t.sent(0).key, t.sent(1).key);
});

test('changing what is to be run after a lost answer is another run: another key', async () => {
  let fail = true;
  const t = setup({
    run: async () => {
      if (fail) throw offline();
      return { runId: 'r1', posted: true };
    },
  });
  await t.flow.open();
  fill(t.flow, 'first');
  await t.flow.submit();
  t.flow.setValue('url', 'second');
  fail = false;
  await t.flow.submit();
  assert.notEqual(t.sent(1).key, t.sent(0).key);
});

test('the form is checked before anything is sent: a missing field is said, nothing goes', async () => {
  const t = setup();
  await t.flow.open();
  t.flow.select('pr-review');
  const r = await t.flow.submit();
  assert.equal(r.ok, false);
  assert.equal(t.log.runs.length, 0);
  assert.match(t.flow.snapshot().error ?? '', /url is required/);
  assert.equal(t.flow.snapshot().state, 'ready');
});

test('not connected: the sheet is sent to Connect, from the list or from the run', async () => {
  const a = setup({ list: async () => { throw refusal(409, 'not_connected'); } });
  await a.flow.open();
  assert.equal(a.flow.snapshot().state, 'not_connected');
  assert.equal(a.flow.snapshot().need, 'connect');

  const b = setup({ run: async () => { throw refusal(403, 'scope_missing'); } });
  await b.flow.open();
  fill(b.flow);
  await b.flow.submit();
  assert.equal(b.flow.snapshot().state, 'not_connected');
  assert.equal(b.flow.snapshot().need, 'reconnect');
  // Connected again, the sheet reads afresh.
  b.calls.run = async () => ({ runId: 'r1', posted: true });
  await b.flow.open();
  assert.equal(b.flow.snapshot().state, 'ready');
});

test('a team with no access to the service is told where to ask for it, from the list or from the run', async () => {
  const a = setup({ list: async () => { throw refusal(403, 'access_required'); } });
  await a.flow.open();
  assert.equal(a.flow.snapshot().error, 'Your team does not have Workspace access yet. Request it from agents.example.');
  const b = setup({ run: async () => { throw refusal(403, 'access_required'); } });
  await b.flow.open();
  fill(b.flow);
  await b.flow.submit();
  assert.equal(b.flow.snapshot().error, 'Your team does not have Workspace access yet. Request it from agents.example.');
  assert.notEqual(b.flow.snapshot().state, 'not_connected', 'connecting again cannot help');
});

test('a list that could not be read says so and is read again on the next open', async () => {
  let up = false;
  const t = setup({ list: async () => { if (!up) throw offline(); return { workflows: WORKFLOWS }; } });
  await t.flow.open();
  assert.equal(t.flow.snapshot().state, 'error');
  assert.match(t.flow.snapshot().error ?? '', /./);
  up = true;
  await t.flow.open();
  assert.equal(t.flow.snapshot().state, 'ready');
  assert.equal(t.log.lists, 2);
});

test('a list read that hangs is asked again on the next open, and the late answer of the old ask is ignored', async () => {
  const pending: ((answer: { workflows?: ChatWorkflow[] }) => void)[] = [];
  const t = setup({ list: () => new Promise((r) => pending.push(r)) });
  const answer = (n: number, value: { workflows?: ChatWorkflow[] }) => {
    const resolve = pending[n];
    assert.ok(resolve, `ask ${n}`);
    resolve(value);
  };
  const first = t.flow.open();
  assert.equal(t.flow.snapshot().state, 'loading');
  await t.flow.open(); // too soon: still the same read
  assert.equal(pending.length, 1);
  await new Promise((r) => setTimeout(r, 1100)); // past staleMs
  const second = t.flow.open();
  assert.equal(pending.length, 2, 'asked again');
  answer(1, { workflows: WORKFLOWS.slice(1) });
  await second;
  answer(0, { workflows: WORKFLOWS }); // the hung one answers at last
  await first;
  assert.deepEqual(t.flow.snapshot().list?.map((w) => w.slug), ['nightly'], 'the late answer changed nothing');
});

test('closing after a run is done forgets the form; a flow per channel and thread', async () => {
  const t = setup();
  await t.flow.open();
  fill(t.flow);
  await t.flow.submit();
  t.flow.close();
  assert.equal(t.flow.snapshot().state, 'idle');
  assert.deepEqual(t.flow.snapshot().values, {});
  assert.notEqual(t.flows.flow({ ...where, threadRoot: 't1' }), t.flow);
  assert.notEqual(t.flows.flow({ ...where, channel: 'ops' }), t.flow);
});

test('subscribers hear every change, and a snapshot stays the same object until something changes', async () => {
  const t = setup();
  let heard = 0;
  const off = t.flow.subscribe(() => (heard += 1));
  const s0 = t.flow.snapshot();
  assert.equal(t.flow.snapshot(), s0);
  await t.flow.open();
  assert.ok(heard >= 2, 'loading, then ready');
  assert.notEqual(t.flow.snapshot(), s0);
  off();
  const before = heard;
  t.flow.setValue('url', 'x');
  assert.equal(heard, before);
  await tick();
});

// ---- the request itself ------------------------------------------------------------------

test('the run request carries the key as an Idempotency-Key header and the body as the api sends it', async () => {
  const seen: { path: string; init?: RequestInit }[] = [];
  const fetch: FetchLike = async (path, init) => {
    seen.push({ path, init });
    return new Response(JSON.stringify({ runId: 'r9', posted: true }), { status: 201, headers: { 'content-type': 'application/json' } });
  };
  const r = await runRequest({ fetch, workspace: 'e2e', slug: 'pr-review', body: { channel: 'team', input: { url: 'u' }, name: 'PR review' }, key: 'key-1-abcdefgh' });
  assert.deepEqual(r, { runId: 'r9', posted: true });
  const call = seen[0];
  assert.ok(call && call.init);
  const headers = new Headers(call.init.headers);
  assert.equal(call.path, '/w/e2e/connect/clanker-chat/workflows/pr-review/run');
  assert.equal(call.init.method, 'POST');
  assert.equal(headers.get('idempotency-key'), 'key-1-abcdefgh');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(call.init.credentials, 'same-origin');
  assert.deepEqual(JSON.parse(String(call.init.body)), { channel: 'team', input: { url: 'u' }, name: 'PR review' });
});

test('the same body and path as api.ts sends, and the same errors', async () => {
  const sent: { path: string; body: unknown }[] = [];
  const answers: (() => Response)[] = [
    () => new Response(JSON.stringify({ error: { code: 'not_connected', message: 'connect first' } }), { status: 409, headers: { 'content-type': 'application/json' } }),
    () => {
      throw new TypeError('Failed to fetch');
    },
  ];
  const fetch: FetchLike = async (path, init) => {
    sent.push({ path, body: init && init.body });
    const answer = answers[0];
    assert.ok(answer, 'an answer is queued');
    return answer();
  };
  const bodyOf = (n: number): unknown => {
    const entry = sent[n];
    assert.ok(entry, `request ${n}`);
    return JSON.parse(String(entry.body));
  };
  const args = { channel: 'team', threadId: 't1', input: { a: 1 }, name: 'N', workspace: 'w2' };
  const viaApi = await createApi({ fetch }).runChatWorkflow('e2e', 'slug', args).catch((e: unknown) => e);
  const viaFlow = await runRequest({ fetch, workspace: 'e2e', slug: 'slug', body: args, key: 'k-12345678' }).catch((e: unknown) => e);
  assert.ok(viaApi instanceof ApiError && viaFlow instanceof ApiError);
  assert.deepEqual([viaFlow.status, viaFlow.code, viaFlow.message], [viaApi.status, viaApi.code, viaApi.message]);
  assert.equal(viaFlow.name, 'ApiError');
  assert.equal(sent[0]?.path, sent[1]?.path);
  assert.deepEqual(bodyOf(1), bodyOf(0), 'one body, written one way');
  answers.shift();
  const off = await runRequest({ fetch, workspace: 'e2e', slug: 'slug', body: args, key: 'k-12345678' }).catch((e: unknown) => e);
  assert.ok(off instanceof ApiError);
  assert.equal(off.status, 0);
  assert.equal(off.code, 'offline');
});
