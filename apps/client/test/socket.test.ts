import test from "node:test";
import assert from "node:assert/strict";
import { friendly } from "../src/app/errors.ts";

import {
  connect,
  browserSocket,
  SOCKET_TRIES,
  type SocketApi,
  type SocketLike,
  type SocketStatus,
} from "../src/api/socket.ts";
import type { WorkspaceEvent } from "../src/api/answers.ts";
import { deferred } from "../../../packages/common/src/testing/index.ts";

const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 5) {
  for (let i = 0; i < n; i += 1) await tick();
}

/** A socket of the fake browser, with what the test drives and counts of it. */
interface FakeSocket extends SocketLike {
  path: string;
  sent: unknown[];
  closed: boolean;
  hello(seq: number): void;
  event(ev: WorkspaceEvent): void;
  drop(): void;
}

function fakeSockets() {
  const made: FakeSocket[] = [];
  const open = (path: string): FakeSocket => {
    const message = (s: FakeSocket, body: unknown) => {
      const handler = s.onmessage;
      assert.ok(handler, "the socket has a message handler");
      handler({ data: JSON.stringify(body) });
    };
    const s: FakeSocket = {
      path,
      sent: [],
      closed: false,
      send(x: string) {
        this.sent.push(JSON.parse(x));
      },
      close() {
        if (this.closed) return;
        this.closed = true;
        if (this.onclose) this.onclose({ code: 1000 });
      },
      hello(seq: number) {
        if (this.onopen) this.onopen(undefined);
        message(this, { kind: "hello", seq });
      },
      event(ev: WorkspaceEvent) {
        message(this, { kind: "event", event: ev });
      },
      drop() {
        this.closed = true;
        assert.ok(this.onclose, "the socket has a close handler");
        this.onclose({ code: 1006 });
      },
    };
    made.push(s);
    return s;
  };
  /** The n-th socket opened. */
  const socket = (n = 0): FakeSocket => {
    const s = made[n];
    assert.ok(s, `socket ${n}`);
    return s;
  };
  return { made, open, socket };
}

/** An api that answers only what a test gives it: the other read is a failure. */
const apiOf = (parts: Partial<SocketApi>): SocketApi => ({
  events: async () => assert.fail("no read of events was expected"),
  state: async () => assert.fail("no read of state was expected"),
  ...parts,
});

const noTimers = {
  setTimer: () => 0,
  clearTimer: () => {},
  sleep: () => Promise.resolve(),
};

test("the first hello is the baseline: live and fresh, later events delivered in order", async () => {
  const { open, socket } = fakeSockets();
  const got: WorkspaceEvent[] = [];
  const statuses: SocketStatus[] = [];
  const api = apiOf({
    events: async () => assert.fail("nothing to backfill on a fresh baseline"),
  });
  const c = connect({
    api,
    workspace: "w s",
    openSocket: open,
    onEvent: (e) => got.push(e),
    onStatus: (s) => statuses.push(s),
    ...noTimers,
  });
  await settle();
  assert.equal(socket(0).path, "/w/w%20s/ws");
  socket(0).hello(10);
  await settle();
  assert.deepEqual(statuses.at(-1), {
    live: true,
    mode: "socket",
    error: null,
    fresh: true,
  });
  socket(0).event({ seq: 11, type: "agent.activity", data: { n: 1 } });
  socket(0).event({ seq: 11, type: "agent.activity", data: { n: 1 } }); // a duplicate is dropped
  socket(0).event({
    seq: null,
    type: "agent.note",
    data: { agent: "bob.pod" },
  });
  socket(0).event({ seq: 12, type: "head", data: {} });
  assert.deepEqual(
    got.map((e) => [e.seq, e.type, !!e.ephemeral]),
    [
      [11, "agent.activity", false],
      [null, "agent.note", true],
      [12, "head", false],
    ],
  );
  c.stop();
});

test("say: a word of the page goes out once the socket is ready, and is refused before and after", async () => {
  const { open, socket } = fakeSockets();
  const c = connect({
    api: apiOf({}),
    workspace: "w",
    openSocket: open,
    onEvent: () => {},
    onStatus: () => {},
    ...noTimers,
  });
  await settle();
  const word = { type: "reading", review: "rv_1", path: null };
  assert.equal(c.say(word), false, "no hello yet");
  socket().hello(1);
  await settle();
  assert.equal(c.say(word), true);
  assert.deepEqual(socket().sent, [word]);
  c.stop();
  assert.equal(c.say(word), false);
});

test("a dropped socket loses nothing: the gap is read back before live events, which wait in order", async () => {
  const { made, open, socket } = fakeSockets();
  const got: (number | null | undefined)[] = [];
  const statuses: SocketStatus[] = [];
  const asked: [number | null, number][] = [];
  const gate = deferred<void>();
  const api = apiOf({
    async events(ws, since, wait) {
      asked.push([since, wait]);
      if (since === 5) {
        await gate.promise;
        return {
          events: [
            { seq: 6, type: "a" },
            { seq: 7, type: "b" },
          ],
          seq: 7,
        };
      }
      return { events: [], seq: since ?? undefined };
    },
  });
  const c = connect({
    api,
    workspace: "w",
    openSocket: open,
    onEvent: (e) => got.push(e.seq),
    onStatus: (s) => statuses.push(s),
    ...noTimers,
  });
  await settle();
  socket(0).hello(4);
  await settle();
  socket(0).event({ seq: 5, type: "x" });
  socket(0).drop();
  await settle();
  assert.equal(statuses.at(-1)?.live, false);
  assert.equal(made.length, 2, "reconnected");
  socket(1).hello(8);
  socket(1).event({ seq: 8, type: "live" }); // arrives while the gap is read: held
  await settle();
  assert.deepEqual(got, [5]);
  gate.resolve();
  await settle(10);
  assert.deepEqual(got, [5, 6, 7, 8]);
  assert.deepEqual(asked, [
    [5, 0],
    [7, 0],
  ]);
  assert.deepEqual(statuses.at(-1), {
    live: true,
    mode: "socket",
    error: null,
    fresh: false,
  });
  c.stop();
});

test("no socket after a few tries: the long poll carries the log, from the state's seq", async () => {
  const { made, open } = fakeSockets();
  const got: (number | null | undefined)[] = [];
  const statuses: SocketStatus[] = [];
  let polls = 0;
  const api = apiOf({
    state: async () => ({ seq: 20 }),
    async events(ws, since, wait) {
      polls += 1;
      assert.equal(wait > 0, true);
      if (polls === 1) {
        assert.equal(since, 20);
        return { events: [{ seq: 21, type: "agent.activity" }], seq: 21 };
      }
      c.stop();
      return { events: [], seq: since ?? undefined };
    },
  });
  const refuse = (p: string) => {
    const s = open(p);
    setImmediate(() => s.drop()); // the upgrade is refused: it never opens
    return s;
  };
  const c: { stop(): void } = connect({
    api,
    workspace: "w",
    openSocket: refuse,
    onEvent: (e) => got.push(e.seq),
    onStatus: (s) => statuses.push(s),
    ...noTimers,
  });
  await settle(30);
  assert.equal(made.length, SOCKET_TRIES);
  assert.deepEqual(got, [21]);
  assert.ok(statuses.some((s) => s.live && s.mode === "poll" && s.fresh));
});

test("a refused session ends it: 401 is fatal, never retried", async () => {
  const statuses: SocketStatus[] = [];
  let calls = 0;
  const err = Object.assign(new Error("sign in"), {
    status: 401,
    code: "unauthorized",
  });
  const api = apiOf({
    state: async () => {
      calls += 1;
      throw err;
    },
  });
  connect({
    api,
    workspace: "w",
    openSocket: null,
    onEvent: () => {},
    onStatus: (s) => statuses.push(s),
    ...noTimers,
  });
  await settle(10);
  assert.equal(calls, 1);
  assert.deepEqual(statuses, [
    {
      live: false,
      mode: "poll",
      error: friendly(err),
      fatal: true,
      httpStatus: 401,
      code: "unauthorized",
    },
  ]);
});

test("a quiet socket is pinged, and one that stays quiet is replaced", async () => {
  const { made, open, socket } = fakeSockets();
  const timers: (() => void)[] = [];
  const fire = () => {
    const fn = timers.shift();
    assert.ok(fn, "a timer is waiting");
    fn();
  };
  const c = connect({
    api: apiOf({ events: async () => ({ events: [] }) }),
    workspace: "w",
    openSocket: open,
    onEvent: () => {},
    onStatus: () => {},
    sleep: () => Promise.resolve(),
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
    pingMs: 1,
  });
  await settle();
  socket(0).hello(1);
  await settle();
  fire();
  assert.deepEqual(socket(0).sent, [{ type: "ping" }]);
  await new Promise((r) => setTimeout(r, 5));
  fire(); // nothing heard for > 2 pings
  await settle();
  assert.equal(socket(0).closed, true);
  assert.equal(made.length, 2);
  c.stop();
});

test("browserSocket: same host, wss under https", () => {
  class WS implements SocketLike {
    url: string;
    constructor(u: string) {
      this.url = u;
    }
    send() {}
    close() {}
  }
  const secure = browserSocket(
    { protocol: "https:", host: "app.example.com" },
    WS,
  );
  const plain = browserSocket(
    { protocol: "http:", host: "localhost:8080" },
    WS,
  );
  assert.ok(secure && plain);
  assert.equal(secure("/w/a/ws").url, "wss://app.example.com/w/a/ws");
  assert.equal(plain("/w/a/ws").url, "ws://localhost:8080/w/a/ws");
  assert.equal(browserSocket(null, WS), null);
});
