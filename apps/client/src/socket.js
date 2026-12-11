// src/socket.js -- keeps the app on a WORKSPACE's event log, live: the agents
// (joined, online, signed in), the repositories and the work feed. What is
// written on a board comes by the board's own feed (src/board-feed.js).
//
// A WebSocket (`/w/:ws/ws`, which the Pages worker forwards with the session's
// bearer: apps/client/pages/_worker.js) carries every event the moment it is
// written, plus the EPHEMERAL ones that are never stored.  The log has a
// `seq`, so a dropped socket loses nothing: the next socket's `hello` names
// the newest seq, and anything between the last one delivered and it is read
// back from `GET /events` before live events flow again.  Where a socket
// cannot be opened at all (a proxy that refuses the upgrade), the same log is
// long-polled instead.
//
// Plain JavaScript: the socket factory, `sleep` and the timers are injected,
// so socket.test.js drives every path under `node --test`.

import { friendly } from './errors.js';

const WAIT_MS = 25000;
const PING_MS = 25000;
const BACKOFF_MS = [500, 1000, 2000, 5000, 10000, 30000];
// Sockets that never opened before the long poll takes over.
const SOCKET_TRIES = 3;

/**
 * connect({ api, workspace, openSocket, onEvent, onStatus }) -> { stop }
 *
 *   openSocket(path)  -> a WebSocket-like object, or null when there is none
 *   onEvent(event)    every event, stored ({seq, type, data}) or ephemeral
 *                     ({seq: null, ephemeral: true, type, data}), in seq order
 *   onStatus(s)       { live, mode: 'socket'|'poll', error, fatal, httpStatus,
 *                     fresh } -- `fresh` is the first live moment of a new
 *                     baseline: the caller (re)reads its state then, because
 *                     events before it are not delivered.
 */
function connect({
  api,
  workspace,
  openSocket,
  onEvent,
  onStatus,
  sleep,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (t) => clearTimeout(t),
  waitMs = WAIT_MS,
  pingMs = PING_MS,
}) {
  const pause = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let stopped = false;
  let since = null; // the newest stored seq delivered
  let failures = 0;
  let neverOpened = 0;
  let socket = null;
  let controller = null;
  const status = (s) => {
    if (!stopped && onStatus) onStatus(s);
  };
  const deliver = (ev) => {
    if (stopped || !ev) return;
    if (ev.seq === null || ev.seq === undefined) {
      onEvent(Object.assign({ ephemeral: true }, ev));
      return;
    }
    if (since !== null && ev.seq <= since) return;
    since = ev.seq;
    onEvent(ev);
  };
  const fatal = (e) => e && (e.status === 401 || e.status === 403);
  const fail = (e, mode) => {
    status({ live: false, mode, error: friendly(e), fatal: fatal(e), httpStatus: e && e.status, code: (e && e.code) || null });
  };

  // Everything after `since`, in pages, then the baseline is current.
  async function backfill() {
    for (;;) {
      const r = await api.events(workspace, since, 0);
      if (stopped) return;
      const events = (r && r.events) || [];
      for (const ev of events) deliver(ev);
      if (!events.length) return;
    }
  }

  function socketOnce() {
    return new Promise((resolve) => {
      let ws;
      try {
        ws = openSocket(`/w/${encodeURIComponent(workspace)}/ws`);
      } catch (e) {
        ws = null;
      }
      if (!ws) {
        resolve({ opened: false, error: new Error('no socket') });
        return;
      }
      socket = ws;
      let opened = false;
      let ready = false; // hello handled and backfill done
      let buffer = [];
      let pingTimer = null;
      let lastHeard = Date.now();
      let done = false;
      const finish = (error) => {
        if (done) return;
        done = true;
        if (pingTimer) clearTimer(pingTimer);
        try {
          ws.close();
        } catch (e) {
          /* closed already */
        }
        socket = null;
        resolve({ opened, error });
      };
      const ping = () => {
        if (done) return;
        if (Date.now() - lastHeard > pingMs * 2) {
          finish(new Error('the socket went quiet'));
          return;
        }
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch (e) {
          /* the close handler says why */
        }
        pingTimer = setTimer(ping, pingMs);
      };
      ws.onopen = () => {
        opened = true;
        pingTimer = setTimer(ping, pingMs);
      };
      ws.onmessage = (m) => {
        lastHeard = Date.now();
        let msg;
        try {
          msg = JSON.parse(typeof m.data === 'string' ? m.data : String(m.data));
        } catch (e) {
          return;
        }
        if (msg.kind === 'hello') {
          opened = true;
          const fresh = since === null;
          const head = Number(msg.seq) || 0;
          (async () => {
            try {
              if (fresh) since = head;
              else if (head > since) await backfill();
              if (done || stopped) return;
              ready = true;
              failures = 0;
              neverOpened = 0;
              const queued = buffer;
              buffer = [];
              for (const ev of queued) deliver(ev);
              status({ live: true, mode: 'socket', error: null, fresh });
            } catch (e) {
              if (fatal(e)) {
                fail(e, 'socket');
                stopped = true;
              }
              finish(e);
            }
          })();
        } else if (msg.kind === 'event' && msg.event) {
          if (ready) deliver(msg.event);
          else if (msg.event.seq !== null && msg.event.seq !== undefined) buffer.push(msg.event);
        }
      };
      ws.onerror = () => {
        /* onclose follows */
      };
      ws.onclose = (e) => finish(new Error(`the socket closed${e && e.code ? ` (${e.code})` : ''}`));
    });
  }

  async function pollLoop() {
    while (!stopped) {
      try {
        if (since === null) {
          const s = await api.state(workspace);
          if (stopped) return;
          since = Number(s && s.seq) || 0;
          status({ live: true, mode: 'poll', error: null, fresh: true });
        }
        controller = typeof AbortController === 'function' ? new AbortController() : null;
        const r = await api.events(workspace, since, waitMs, controller ? controller.signal : undefined);
        if (stopped) return;
        for (const ev of (r && r.events) || []) deliver(ev);
        if (failures) status({ live: true, mode: 'poll', error: null });
        failures = 0;
      } catch (e) {
        if (stopped) return;
        fail(e, 'poll');
        if (fatal(e)) return;
        await pause(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]);
        failures += 1;
      }
    }
  }

  async function run() {
    while (!stopped && openSocket && neverOpened < SOCKET_TRIES) {
      const r = await socketOnce();
      if (stopped) return;
      if (!r.opened) neverOpened += 1;
      fail(r.error || new Error('the socket closed'), 'socket');
      await pause(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]);
      failures += 1;
    }
    if (!stopped) await pollLoop();
  }
  run();

  return {
    stop() {
      stopped = true;
      if (controller) controller.abort();
      if (socket) {
        try {
          socket.close();
        } catch (e) {
          /* closed */
        }
      }
    },
  };
}

/** The app's socket factory: same origin, ws:// or wss:// as the page is. */
function browserSocket(loc, WS) {
  if (!loc || typeof WS !== 'function') return null;
  return (path) => new WS(`${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${path}`);
}

export { connect, browserSocket,    SOCKET_TRIES };
