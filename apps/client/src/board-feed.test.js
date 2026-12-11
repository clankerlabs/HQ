import { friendly } from './errors.js';
import test from 'node:test';
import assert from 'node:assert/strict';

// The parser the app hands in (src/chat/ChatProvider.jsx): the shared one.
import { parseSSEChunk } from '../../../packages/common/src/core/sse.ts';
import { follow, STREAM_TRIES } from './board-feed.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const frame = (ev) => `id: ${ev.cursor}\nevent: board\ndata: ${JSON.stringify(ev)}\n\n`;
const posted = (cursor, text) => ({ cursor: String(cursor), type: 'message.posted', message: { id: String(cursor), version: cursor, text } });

// A streamed answer the test writes to and ends.
function stream() {
  let ctl;
  const body = new ReadableStream({
    start(c) {
      ctl = c;
    },
  });
  const enc = new TextEncoder();
  return {
    res: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: (s) => ctl.enqueue(enc.encode(s)),
    end: () => ctl.close(),
    fail: (e) => ctl.error(e),
  };
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function harness(answer) {
  const calls = [];
  const events = [];
  const statuses = [];
  const f = async (url, init) => {
    const call = { url, headers: init.headers, signal: init.signal };
    calls.push(call);
    return answer(call, calls.length);
  };
  const conn = follow({ fetch: f, board: 'e2e', parse: parseSSEChunk, onEvent: (e) => events.push(e), onStatus: (s) => statuses.push(s), sleep: () => tick(1) });
  return { calls, events, statuses, conn };
}

test('a stream: live and fresh on its first frame, each event delivered, frames split across chunks put back together', async () => {
  const s = stream();
  const h = harness(() => s.res);
  await tick();
  assert.equal(h.calls[0].url, '/b/e2e/events');
  assert.equal(h.calls[0].headers.accept, 'text/event-stream');
  assert.equal(h.calls[0].headers['last-event-id'], undefined, 'the first stream starts from now');
  assert.deepEqual(h.statuses, [], 'not live before the board says anything');
  s.write(': connected\n\nid: 12\n\n');
  await tick();
  assert.deepEqual(h.statuses, [{ live: true, mode: 'stream', error: null, fresh: true }]);
  const one = frame(posted(13, 'hello'));
  s.write(one.slice(0, 20));
  await tick();
  assert.equal(h.events.length, 0, 'half a frame is not an event');
  s.write(one.slice(20) + frame(posted(14, 'again')) + ': ping\n\n');
  await tick();
  assert.deepEqual(h.events.map((e) => [e.type, e.message.text]), [['message.posted', 'hello'], ['message.posted', 'again']]);
  h.conn.stop();
});

test('a stream that ends is resumed from the last cursor, a bare id included, and says nothing in between', async () => {
  const first = stream();
  const second = stream();
  const h = harness((call, n) => (n === 1 ? first.res : second.res));
  await tick();
  first.write(': connected\n\nid: 12\n\n' + frame(posted(13, 'one')) + 'id: 15\n\n');
  await tick();
  first.end();
  await tick(5);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].headers['last-event-id'], '15', 'what the board skipped moved the cursor too');
  second.write(': connected\n\n' + frame(posted(16, 'two')));
  await tick();
  assert.deepEqual(h.events.map((e) => e.message.text), ['one', 'two']);
  assert.deepEqual(h.statuses.map((s) => [s.live, !!s.fresh]), [[true, true], [true, false]], 'only the first baseline is fresh: nothing was missed');
  h.conn.stop();
});

test('a session that is over, or a board that is gone, is fatal: no retry', async () => {
  for (const [status, code] of [[401, 'unauthorized'], [404, 'no_board'], [403, 'forbidden']]) {
    const h = harness(() => json(status, { error: { code, message: 'no' } }));
    // eslint-disable-next-line no-await-in-loop
    await tick(10);
    assert.equal(h.calls.length, 1, String(status));
    assert.deepEqual(h.statuses, [{ live: false, mode: 'stream', error: friendly({ status, code }), fatal: true, httpStatus: status, code }]);
    assert.ok(!/\b\d{3}\b|HTTP|no_board/.test(h.statuses[0].error), 'a sentence, never a code');
    h.conn.stop();
  }
});

test('a cursor the board no longer knows starts a new baseline, fresh', async () => {
  const first = stream();
  const third = stream();
  const h = harness((call, n) => (n === 1 ? first.res : n === 2 ? json(400, { error: { code: 'invalid_cursor', message: 'not a cursor' } }) : third.res));
  await tick();
  first.write(': connected\n\nid: 7\n\n');
  await tick();
  first.end();
  await tick(5);
  assert.equal(h.calls[1].headers['last-event-id'], '7');
  assert.equal(h.calls[2].headers['last-event-id'], undefined);
  third.write(': connected\n\nid: 1\n\n');
  await tick();
  assert.deepEqual(h.statuses.map((s) => [s.live, !!s.fresh]), [[true, true], [true, true]]);
  h.conn.stop();
});

test('where a stream cannot be read, the same feed is long polled: the head first, then what comes after it', async () => {
  const h = harness((call, n) => {
    if (n === 1) return json(200, { events: [], cursor: '0' }); // a proxy answered the stream as one JSON body
    if (call.url.endsWith('?last=1')) return json(200, { events: [posted(40, 'old')], cursor: '40' });
    if (call.url.endsWith('?after=40&wait=25')) return json(200, { events: [posted(41, 'new')], cursor: '41' });
    return new Promise(() => {}); // the next poll holds
  });
  await tick(10);
  assert.deepEqual(h.calls.map((c) => c.url), ['/b/e2e/events', '/b/e2e/events?last=1', '/b/e2e/events?after=40&wait=25', '/b/e2e/events?after=41&wait=25']);
  assert.deepEqual(h.events.map((e) => e.message.text), ['new'], 'the head is where to start, not news');
  assert.deepEqual(h.statuses, [{ live: true, mode: 'poll', error: null, fresh: true }]);
  h.conn.stop();
});

test('streams that never open give way to the long poll after a few tries; a failed poll backs off and comes back', async () => {
  let polls = 0;
  const h = harness((call) => {
    if (call.headers.accept === 'text/event-stream') throw new TypeError('network down');
    if (call.url.endsWith('?last=1')) return json(200, { events: [], cursor: '3' });
    polls += 1;
    if (polls === 1) return json(502, { error: { code: 'unreachable', message: 'bad gateway' } });
    if (polls === 2) return json(200, { events: [posted(4, 'back')], cursor: '4' });
    return new Promise(() => {});
  });
  await tick(40);
  assert.equal(h.calls.filter((c) => c.headers.accept === 'text/event-stream').length, STREAM_TRIES);
  assert.deepEqual(h.events.map((e) => e.message.text), ['back']);
  const live = h.statuses.map((s) => `${s.live ? 'live' : 'down'}:${s.mode}`);
  assert.deepEqual(live, ['down:stream', 'down:stream', 'down:stream', 'live:poll', 'down:poll', 'live:poll']);
  assert.equal(h.statuses[4].httpStatus, 502);
  h.conn.stop();
});

test('a stream that goes quiet is dropped and read again from the cursor', async () => {
  const first = stream();
  const second = stream();
  const calls = [];
  const timers = [];
  const conn = follow({
    fetch: async (url, init) => {
      calls.push(init.headers);
      const s = calls.length === 1 ? first : second;
      // An aborted fetch ends its body, as a browser's does.
      init.signal.addEventListener('abort', () => s.fail(new DOMException('aborted', 'AbortError')));
      return s.res;
    },
    board: 'e2e',
    parse: parseSSEChunk,
    onEvent: () => {},
    onStatus: () => {},
    sleep: () => tick(1),
    setTimer: (fn) => timers.push(fn) && timers.length,
    clearTimer: (n) => {
      timers[n - 1] = null;
    },
  });
  await tick();
  first.write(': connected\n\nid: 9\n\n');
  await tick();
  timers.filter(Boolean).at(-1)(); // no ping for too long
  await tick(5);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]['last-event-id'], '9');
  conn.stop();
});

test('stop ends it: the request is aborted and nothing more is delivered', async () => {
  const s = stream();
  const h = harness(() => s.res);
  await tick();
  s.write(': connected\n\nid: 1\n\n');
  await tick();
  h.conn.stop();
  assert.equal(h.calls[0].signal.aborted, true);
  s.write(frame(posted(2, 'late')));
  await tick();
  assert.deepEqual(h.events, []);
  assert.equal(h.calls.length, 1);
});

// ---- the feed is a transport machine: every wait has a timeout -----------------------------

// A fetch that answers nothing until it is aborted, as a connection that hangs before its headers.
const hangs = (call) => new Promise((resolve, reject) => call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));

function phased(answer, options = {}) {
  const calls = [];
  const events = [];
  const statuses = [];
  const phases = [];
  const f = async (url, init) => {
    const call = { url, headers: init.headers, signal: init.signal };
    calls.push(call);
    return answer(call, calls.length);
  };
  const conn = follow({ fetch: f, board: 'e2e', parse: parseSSEChunk, onEvent: (e) => events.push(e), onStatus: (s) => statuses.push(s), onPhase: (p, d) => phases.push(d ? [p, d] : p), sleep: () => tick(1), ...options });
  return { calls, events, statuses, phases, conn };
}
const isStream = (call) => call.headers.accept === 'text/event-stream';

test('a stream request that never answers its headers is cut off and tried again, then the long poll takes over', async () => {
  const h = phased(
    (call) => {
      if (isStream(call)) return hangs(call);
      if (call.url.endsWith('?last=1')) return json(200, { events: [], cursor: '5' });
      return new Promise(() => {});
    },
    { connectMs: 20 },
  );
  await tick(150);
  assert.equal(h.calls.filter(isStream).length, STREAM_TRIES, 'each hung request ended by its own timeout');
  assert.ok(h.calls.filter(isStream).every((c) => c.signal.aborted));
  assert.ok(h.statuses.filter((s) => s.mode === 'stream').every((s) => s.live === false && /./.test(s.error)));
  assert.deepEqual(h.phases.slice(0, 7), ['connecting', 'reconnecting', 'connecting', 'reconnecting', 'connecting', 'reconnecting', 'polling']);
  assert.equal(h.statuses.at(-1).mode, 'poll');
  h.conn.stop();
});

test('on the long poll it tries a stream again every few minutes, and goes back to it when one opens', async () => {
  let streams = 0;
  const live = stream();
  const h = phased(
    (call) => {
      if (isStream(call)) {
        streams += 1;
        return streams <= STREAM_TRIES ? json(502, { error: { code: 'unreachable', message: 'bad gateway' } }) : live.res;
      }
      if (call.url.endsWith('?last=1')) return json(200, { events: [], cursor: '9' });
      return tick(8).then(() => json(200, { events: [], cursor: '9' }));
    },
    { probeMs: 120 },
  );
  await tick(60);
  assert.ok(h.statuses.some((s) => s.mode === 'poll' && s.live), 'on the long poll first');
  assert.equal(streams, STREAM_TRIES);
  await tick(150);
  assert.equal(streams, STREAM_TRIES + 1, 'a stream was tried again');
  live.write(': connected\n\nid: 10\n\n' + frame(posted(11, 'by stream')));
  await tick(10);
  assert.ok(h.events.some((e) => e.message.text === 'by stream'), 'and the stream carries the feed again');
  assert.ok(h.phases.includes('streaming'));
  assert.deepEqual(h.statuses.at(-1), { live: true, mode: 'stream', error: null, fresh: false });
  await tick(100);
  assert.equal(h.calls.filter((c) => !isStream(c) && /after=/.test(c.url)).length > 0, true);
  h.conn.stop();
});

test('a probe that finds the stream still down goes back to polling, and the next probe is a few minutes on', async () => {
  let streams = 0;
  const h = phased(
    (call) => {
      if (isStream(call)) {
        streams += 1;
        return json(502, { error: { code: 'unreachable', message: 'bad gateway' } });
      }
      if (call.url.endsWith('?last=1')) return json(200, { events: [], cursor: '9' });
      return tick(8).then(() => json(200, { events: [], cursor: '9' }));
    },
    { probeMs: 50 },
  );
  await tick(300);
  assert.ok(streams > STREAM_TRIES, 'probed');
  assert.ok(streams < STREAM_TRIES + 8, 'but not in a tight loop');
  assert.equal(h.statuses.at(-1).mode === 'poll' || h.statuses.at(-1).mode === 'stream', true);
  h.conn.stop();
});

test('no access after the feed was live is fatal: it says so once, with a sentence, and stops asking', async () => {
  const first = stream();
  const h = phased((call, n) => (n === 1 ? first.res : json(403, { error: { code: 'forbidden', message: 'ada may not read e2e' } })));
  await tick();
  first.write(': connected\n\nid: 3\n\n');
  await tick();
  first.end();
  await tick(10);
  assert.equal(h.calls.length, 2, 'it asked once more and was refused');
  const last = h.phases.at(-1);
  assert.equal(last[0], 'fatal');
  assert.deepEqual([last[1].reason, last[1].httpStatus], ['forbidden', 403]);
  assert.match(last[1].message, /access/i);
  assert.ok(!/403|forbidden|e2e/.test(last[1].message), 'a sentence, never a code or the server\'s own words');
  assert.equal(h.statuses.at(-1).fatal, true);
  await tick(30);
  assert.equal(h.calls.length, 2);
  h.conn.stop();
});

test('a stream that goes quiet is stale, then reconnecting, then streaming again', async () => {
  const first = stream();
  const second = stream();
  const timers = [];
  const calls = [];
  const phases = [];
  const conn = follow({
    fetch: async (url, init) => {
      calls.push(init.headers);
      const s = calls.length === 1 ? first : second;
      init.signal.addEventListener('abort', () => s.fail(new DOMException('aborted', 'AbortError')));
      return s.res;
    },
    board: 'e2e',
    parse: parseSSEChunk,
    onEvent: () => {},
    onStatus: () => {},
    onPhase: (p) => phases.push(p),
    sleep: () => tick(1),
    setTimer: (fn) => timers.push(fn) && timers.length,
    clearTimer: (n) => {
      timers[n - 1] = null;
    },
  });
  await tick();
  first.write(': connected\n\nid: 9\n\n');
  await tick();
  timers.filter(Boolean).at(-1)();
  await tick(5);
  second.write(': connected\n\n');
  await tick(5);
  assert.deepEqual(phases, ['connecting', 'streaming', 'stale', 'reconnecting', 'connecting', 'streaming']);
  conn.stop();
});

test('a poll that never returns is cut off too, and read again', async () => {
  let polls = 0;
  const h = phased(
    (call) => {
      if (isStream(call)) return json(200, { events: [], cursor: '0' }); // a proxy that cannot stream
      if (call.url.endsWith('?last=1')) return json(200, { events: [], cursor: '5' });
      polls += 1;
      if (polls === 1) return hangs(call);
      return polls === 2 ? json(200, { events: [posted(6, 'after the hang')], cursor: '6' }) : new Promise(() => {});
    },
    { waitS: 0.001, pollSlackMs: 20 },
  );
  await tick(150);
  assert.deepEqual(h.events.map((e) => e.message.text), ['after the hang']);
  h.conn.stop();
});
