import { friendly } from './errors.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { connect, browserSocket, SOCKET_TRIES } from './socket.js';

const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 5) {
  for (let i = 0; i < n; i += 1) await tick();
}

function fakeSockets() {
  const made = [];
  const open = (path) => {
    const s = {
      path,
      sent: [],
      closed: false,
      send(x) { this.sent.push(JSON.parse(x)); },
      close() {
        if (this.closed) return;
        this.closed = true;
        if (this.onclose) this.onclose({ code: 1000 });
      },
      hello(seq) {
        if (this.onopen) this.onopen();
        this.onmessage({ data: JSON.stringify({ kind: 'hello', seq }) });
      },
      event(ev) { this.onmessage({ data: JSON.stringify({ kind: 'event', event: ev }) }); },
      drop() {
        this.closed = true;
        this.onclose({ code: 1006 });
      },
    };
    made.push(s);
    return s;
  };
  return { made, open };
}

const noTimers = { setTimer: () => 0, clearTimer: () => {}, sleep: () => Promise.resolve() };

test('the first hello is the baseline: live and fresh, later events delivered in order', async () => {
  const { made, open } = fakeSockets();
  const got = [];
  const statuses = [];
  const api = { events: async () => assert.fail('nothing to backfill on a fresh baseline') };
  const c = connect({ api, workspace: 'w s', openSocket: open, onEvent: (e) => got.push(e), onStatus: (s) => statuses.push(s), ...noTimers });
  await settle();
  assert.equal(made[0].path, '/w/w%20s/ws');
  made[0].hello(10);
  await settle();
  assert.deepEqual(statuses.at(-1), { live: true, mode: 'socket', error: null, fresh: true });
  made[0].event({ seq: 11, type: 'agent.activity', data: { n: 1 } });
  made[0].event({ seq: 11, type: 'agent.activity', data: { n: 1 } }); // a duplicate is dropped
  made[0].event({ seq: null, type: 'agent.note', data: { agent: 'bob.pod' } });
  made[0].event({ seq: 12, type: 'head', data: {} });
  assert.deepEqual(got.map((e) => [e.seq, e.type, !!e.ephemeral]), [
    [11, 'agent.activity', false],
    [null, 'agent.note', true],
    [12, 'head', false],
  ]);
  c.stop();
});

test('a dropped socket loses nothing: the gap is read back before live events, which wait in order', async () => {
  const { made, open } = fakeSockets();
  const got = [];
  const statuses = [];
  const asked = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const api = {
    async events(ws, since, wait) {
      asked.push([since, wait]);
      if (since === 5) {
        await gate;
        return { events: [{ seq: 6, type: 'a' }, { seq: 7, type: 'b' }], seq: 7 };
      }
      return { events: [], seq: since };
    },
  };
  const c = connect({ api, workspace: 'w', openSocket: open, onEvent: (e) => got.push(e.seq), onStatus: (s) => statuses.push(s), ...noTimers });
  await settle();
  made[0].hello(4);
  await settle();
  made[0].event({ seq: 5, type: 'x' });
  made[0].drop();
  await settle();
  assert.equal(statuses.at(-1).live, false);
  assert.equal(made.length, 2, 'reconnected');
  made[1].hello(8);
  made[1].event({ seq: 8, type: 'live' }); // arrives while the gap is read: held
  await settle();
  assert.deepEqual(got, [5]);
  release();
  await settle(10);
  assert.deepEqual(got, [5, 6, 7, 8]);
  assert.deepEqual(asked, [[5, 0], [7, 0]]);
  assert.deepEqual(statuses.at(-1), { live: true, mode: 'socket', error: null, fresh: false });
  c.stop();
});

test('no socket after a few tries: the long poll carries the log, from the state\'s seq', async () => {
  const { made, open } = fakeSockets();
  const got = [];
  const statuses = [];
  let polls = 0;
  let c;
  const api = {
    state: async () => ({ seq: 20 }),
    async events(ws, since, wait) {
      polls += 1;
      assert.equal(wait > 0, true);
      if (polls === 1) {
        assert.equal(since, 20);
        return { events: [{ seq: 21, type: 'agent.activity' }], seq: 21 };
      }
      c.stop();
      return { events: [], seq: since };
    },
  };
  const refuse = (p) => {
    const s = open(p);
    setImmediate(() => s.drop()); // the upgrade is refused: it never opens
    return s;
  };
  c = connect({ api, workspace: 'w', openSocket: refuse, onEvent: (e) => got.push(e.seq), onStatus: (s) => statuses.push(s), ...noTimers });
  await settle(30);
  assert.equal(made.length, SOCKET_TRIES);
  assert.deepEqual(got, [21]);
  assert.ok(statuses.some((s) => s.live && s.mode === 'poll' && s.fresh));
});

test('a refused session ends it: 401 is fatal, never retried', async () => {
  const statuses = [];
  let calls = 0;
  const err = Object.assign(new Error('sign in'), { status: 401, code: 'unauthorized' });
  const api = { state: async () => { calls += 1; throw err; } };
  connect({ api, workspace: 'w', openSocket: null, onEvent: () => {}, onStatus: (s) => statuses.push(s), ...noTimers });
  await settle(10);
  assert.equal(calls, 1);
  assert.deepEqual(statuses, [{ live: false, mode: 'poll', error: friendly(err), fatal: true, httpStatus: 401, code: 'unauthorized' }]);
});

test('a quiet socket is pinged, and one that stays quiet is replaced', async () => {
  const { made, open } = fakeSockets();
  const timers = [];
  const c = connect({
    api: { events: async () => ({ events: [] }) },
    workspace: 'w',
    openSocket: open,
    onEvent: () => {},
    onStatus: () => {},
    sleep: () => Promise.resolve(),
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    pingMs: 1,
  });
  await settle();
  made[0].hello(1);
  await settle();
  timers.shift()();
  assert.deepEqual(made[0].sent, [{ type: 'ping' }]);
  await new Promise((r) => setTimeout(r, 5));
  timers.shift()(); // nothing heard for > 2 pings
  await settle();
  assert.equal(made[0].closed, true);
  assert.equal(made.length, 2);
  c.stop();
});

test('browserSocket: same host, wss under https', () => {
  class WS { constructor(u) { this.url = u; } }
  assert.equal(browserSocket({ protocol: 'https:', host: 'app.example.com' }, WS)('/w/a/ws').url, 'wss://app.example.com/w/a/ws');
  assert.equal(browserSocket({ protocol: 'http:', host: 'localhost:8080' }, WS)('/w/a/ws').url, 'ws://localhost:8080/w/a/ws');
  assert.equal(browserSocket(null, WS), null);
});
