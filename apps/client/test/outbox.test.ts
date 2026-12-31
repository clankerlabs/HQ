import test from "node:test";
import assert from "node:assert/strict";

import { createApi } from "../src/api/api.ts";
import * as S from "../src/chat/chat-store.ts";
import type { PendingPost } from "../src/chat/chat-store.ts";
import type { Attachment } from "../src/api/answers.ts";
import { createOutbox, outboxKey } from "../src/chat/outbox.ts";

const T0 = Date.parse("2026-11-26T10:00:00.000Z");

/** A message as the fake board keeps it. */
interface StoredMessage {
  id: string;
  channel: string;
  re: string | null;
  replyTo?: string | null;
  text: string;
  labels: Record<string, string>;
  reactions?: Record<string, unknown>;
  by: { actor: string; principal?: string; profile?: string | null };
  attachments?: unknown[];
  createdAt: string;
  version: number;
}

/** The post a client sends: what the fake board reads of it. */
interface PostedBody {
  id: string;
  channel?: string;
  re?: string | null;
  text: string;
}

interface FakeBoard {
  messages: Map<string, StoredMessage>;
  posts: number;
  requests: string[];
  drop: number;
  refuse: number;
  hang: number;
  hung: unknown[];
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

/** The message that must be there; the test fails if it is not. */
function must<T>(value: T | null | undefined, what = "a message"): T {
  assert.ok(value !== null && value !== undefined, `${what} is there`);
  return value;
}

// A board that keeps posts by their id, answers a repeated id with the message it holds (the
// real board's rule), and can lose the answer or hang. `drop` is how many of the next answers
// are lost AFTER the post landed; `refuse` how many are refused before it landed.
function fakeBoard(): FakeBoard {
  const board: Omit<FakeBoard, "fetch"> = {
    messages: new Map(),
    posts: 0,
    requests: [],
    drop: 0,
    refuse: 0,
    hang: 0,
    hung: [],
  };
  const fetch: FakeBoard["fetch"] = async (url, init = {}) => {
    board.requests.push(`${init.method} ${url}`);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), { status });
    if (init.method === "POST" && /\/messages$/.test(url)) {
      if (board.hang > 0) {
        board.hang -= 1;
        return new Promise<Response>((resolve, reject) =>
          must(init.signal, "a signal").addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          ),
        );
      }
      if (board.refuse > 0) {
        board.refuse -= 1;
        return json(403, {
          error: { code: "forbidden", message: "not yours" },
        });
      }
      const body = JSON.parse(String(init.body)) as PostedBody;
      let m = board.messages.get(body.id);
      if (!m) {
        board.posts += 1;
        m = {
          id: body.id,
          channel: body.channel || "team",
          re: body.re || null,
          replyTo: body.re || null,
          text: body.text,
          labels: {},
          reactions: {},
          by: {
            actor: "gateway:user:ada",
            principal: "gateway:user:ada",
            profile: null,
          },
          attachments: [],
          createdAt: new Date(T0 + board.posts * 1000).toISOString(),
          version: board.posts,
        };
        board.messages.set(body.id, m);
      }
      if (board.drop > 0) {
        board.drop -= 1;
        throw new TypeError("Failed to fetch");
      }
      return json(200, { message: m });
    }
    const one = /\/messages\/([^/?]+)/.exec(url);
    if (init.method === "GET" && one) {
      const m = board.messages.get(decodeURIComponent(one[1] ?? ""));
      return m
        ? json(200, { message: m, replies: [] })
        : json(404, { error: { code: "message_not_found", message: "no" } });
    }
    return json(404, { error: { code: "not_found", message: url } });
  };
  return Object.assign(board, { fetch });
}

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    keys: () => [...m.keys()],
    raw: m,
  };
}

/** What the store takes. */
type StoreAction = Parameters<typeof S.reduce>[1];

// The store the outbox dispatches to, as the provider holds it.
function rig({
  board = fakeBoard(),
  name = "e2e",
  login = "ada",
  storage = memoryStorage(),
  timeoutMs = 25,
}: {
  board?: FakeBoard;
  name?: string;
  login?: string;
  storage?: ReturnType<typeof memoryStorage>;
  timeoutMs?: number;
} = {}) {
  let state = S.reduce(
    S.reduce(S.initial(null), { type: "me", me: S.meOf(login) }),
    { type: "board", name },
  );
  const dispatch = (a: StoreAction) => {
    state = S.reduce(state, a);
  };
  let n = 0;
  const outbox = createOutbox({
    api: createApi({ fetch: board.fetch }),
    board: name,
    login,
    dispatch,
    getPending: () => state.pending,
    storage,
    newKey: () => `app-${++n}`,
    now: () => T0,
    timeoutMs,
  });
  return {
    board,
    outbox,
    storage,
    get state() {
      return state;
    },
    dispatch,
  };
}

test('a lost response is settled by reading the post back by its key: no "not sent" bubble for a post that landed', async () => {
  const r = rig();
  r.board.drop = 1; // the post lands, the answer is lost
  assert.equal(
    await r.outbox.send({ channel: "team", text: "deploy it" }),
    null,
  );
  assert.equal(r.board.posts, 1);
  assert.deepEqual(r.state.pending, []);
  assert.equal(must(r.state.messages["app-1"]).text, "deploy it");
});

test("a lost response the board cannot confirm is UNKNOWN, and Retry reuses the key so the board still holds ONE message", async () => {
  const r = rig();
  r.board.drop = 1;
  // The reconcile read is refused too (the connection is still down), so the post stays unknown.
  const real = r.board.fetch;
  let down = true;
  const api = createApi({
    fetch: async (url, init) =>
      down && init?.method === "GET"
        ? Promise.reject(new TypeError("Failed to fetch"))
        : real(url, init),
  });
  const o = createOutbox({
    api,
    board: "e2e",
    login: "ada",
    dispatch: r.dispatch,
    getPending: () => r.state.pending,
    storage: r.storage,
    newKey: () => "app-9",
    now: () => T0,
    timeoutMs: 25,
  });
  assert.equal(await o.send({ channel: "team", text: "deploy it" }), null);
  assert.deepEqual(
    r.state.pending.map((p: PendingPost) => [p.key, p.state, p.failed]),
    [["app-9", "unknown", null]],
  );
  down = false;
  const m = must(await o.retry("app-9"));
  assert.equal(m.id, "app-9");
  assert.equal(r.board.posts, 1, "the board holds one message, not two");
  assert.deepEqual(r.state.pending, []);
  assert.equal(
    S.threadsOf(
      S.reduce(r.state, {
        type: "threads",
        channel: "team",
        threads: [{ message: m, replies: 0, last: null }],
        next: null,
      }),
      "team",
    ).length,
    1,
  );
});

test("a request nobody answers is cut off and becomes a post that can be retried", async () => {
  const r = rig();
  r.board.hang = 1;
  const started = Date.now();
  assert.equal(await r.outbox.send({ channel: "team", text: "hello" }), null);
  assert.ok(Date.now() - started < 1000, "it did not wait for ever");
  // The reconcile read found nothing: the post never landed.
  assert.deepEqual(
    r.state.pending.map((p: PendingPost) => p.state),
    ["unknown"],
  );
  const m = must(await r.outbox.retry("app-1"));
  assert.equal(m.text, "hello");
  assert.deepEqual([r.board.posts, r.state.pending.length], [1, 0]);
});

test("a refusal is a failure with a sentence for the person, and Retry keeps the key too", async () => {
  const r = rig();
  r.board.refuse = 1;
  assert.equal(await r.outbox.send({ channel: "team", text: "x" }), null);
  assert.deepEqual(
    r.state.pending.map((p: PendingPost) => [p.state, p.failed]),
    [["failed", "You don’t have access to that. Ask a teammate who does."]],
  );
  assert.equal(r.board.posts, 0);
  const m = must(await r.outbox.retry("app-1"));
  assert.equal(m.id, "app-1");
  assert.equal(r.board.posts, 1);
});

test("a label goes with the message, and with a retry after a reload too", async () => {
  const labels = { copy: "new" };
  const r = rig();
  r.board.refuse = 1;
  assert.equal(
    await r.outbox.send({ channel: "team", text: "x", labels }),
    null,
  );
  assert.deepEqual(r.state.pending[0]?.labels, labels);
  const again = S.reduce(
    S.reduce(S.initial(null), { type: "board", name: "e2e" }),
    { type: "outbox", items: JSON.parse(JSON.stringify(r.state.pending)) },
  );
  assert.deepEqual(again.pending[0]?.labels, labels);
  const sent: unknown[] = [];
  const o = createOutbox({
    api: {
      post: async (_b: string, body: { labels?: unknown }) => {
        sent.push(body.labels);
        throw new TypeError("Failed to fetch");
      },
      thread: async () => {
        throw new TypeError("Failed to fetch");
      },
    } as never,
    board: "e2e",
    login: "ada",
    dispatch: () => {},
    getPending: () => again.pending,
    storage: null,
  });
  await o.retry("app-1");
  assert.deepEqual(sent, [labels]);
});

test("two taps on Retry in one breath send one request", async () => {
  const r = rig();
  r.board.refuse = 1;
  await r.outbox.send({ channel: "team", text: "x" });
  const before = r.board.requests.length;
  await Promise.all([r.outbox.retry("app-1"), r.outbox.retry("app-1")]);
  assert.equal(
    r.board.requests.slice(before).filter((q) => q.startsWith("POST")).length,
    1,
  );
  assert.equal(r.board.posts, 1);
});

test("a retry is refused for a post that is not unknown or failed", async () => {
  const r = rig();
  assert.equal(await r.outbox.retry("nope"), null);
  const m = await r.outbox.send({ channel: "team", text: "x" });
  assert.ok(m);
  assert.equal(await r.outbox.retry(m.id), null, "it landed: nothing to retry");
  assert.equal(r.board.posts, 1);
});

test("the unsent posts are kept for this person and this board, and a reload gets the text and the key back", async () => {
  const storage = memoryStorage();
  const a = rig({ storage });
  a.board.refuse = 1;
  await a.outbox.send({
    channel: "team",
    re: "5",
    text: "a long message I do not want to lose",
    files: [{ id: "f1", name: "a.txt", type: "text/plain", size: 1 }],
  });
  a.outbox.save(a.state.pending);
  assert.deepEqual(storage.keys(), [outboxKey("ada", "e2e")]);
  assert.ok(!storage.keys().some((k) => /attachments|secret/.test(k)));

  // A reload: a new page, the same tab's storage.
  const b = rig({ storage, board: a.board });
  await b.outbox.restore();
  assert.deepEqual(
    b.state.pending.map((p: PendingPost) => [
      p.key,
      p.state,
      p.text,
      p.re,
      (p.attachments ?? []).map((f: Attachment) => f.id),
    ]),
    [["app-1", "failed", "a long message I do not want to lose", "5", ["f1"]]],
  );
  const m = must(await b.outbox.retry("app-1"));
  assert.equal(m.id, "app-1", "the same key as before the reload");
  b.outbox.save(b.state.pending);
  assert.equal(
    storage.getItem(outboxKey("ada", "e2e")),
    null,
    "nothing pending: nothing kept",
  );

  // Someone else on the same browser, or another board, inherits nothing.
  const c = rig({ storage, login: "bob" });
  a.outbox.save([
    {
      key: "app-7",
      channel: "team",
      re: null,
      text: "mine",
      attachments: [],
      createdAt: new Date(T0).toISOString(),
      state: "failed",
      failed: "x",
      tries: 1,
    },
  ]);
  await c.outbox.restore();
  assert.deepEqual(c.state.pending, []);
  const d = rig({ storage, name: "ops" });
  await d.outbox.restore();
  assert.deepEqual(d.state.pending, []);
});

test("a post that was in flight when the page went away is UNKNOWN on reload and settles by its key", async () => {
  const storage = memoryStorage();
  const a = rig({ storage });
  a.board.hang = 1;
  const pending = a.outbox.send({ channel: "team", text: "in flight" });
  a.outbox.save(a.state.pending); // what the page wrote before it went away, the request still out
  // The request landed on the board while the page was away.
  a.board.messages.set("app-1", {
    id: "app-1",
    channel: "team",
    re: null,
    text: "in flight",
    labels: {},
    by: { actor: "gateway:user:ada" },
    createdAt: new Date(T0).toISOString(),
    version: 1,
  });
  await pending;
  const b = rig({ storage, board: a.board });
  await b.outbox.restore();
  assert.deepEqual(
    b.state.pending,
    [],
    'found by its key: it is on the board, not "not sent"',
  );
  assert.equal(must(b.state.messages["app-1"]).text, "in flight");
});

test("an answer for a board that is no longer the one shown is dropped", async () => {
  const r = rig();
  r.board.drop = 0;
  const sent = r.outbox.send({ channel: "team", text: "x" });
  r.dispatch({ type: "board", name: "ops" });
  await sent;
  assert.equal(r.state.board, "ops");
  assert.deepEqual([r.state.pending, Object.keys(r.state.messages)], [[], []]);
});

test('when the connection comes back, the posts with no answer are read back by their key at once: the ones that landed are no longer "not sent"', async () => {
  const board = fakeBoard();
  const real = board.fetch;
  let down = true;
  const api = createApi({
    fetch: async (url, init) =>
      down && init?.method === "GET"
        ? Promise.reject(new TypeError("Failed to fetch"))
        : real(url, init),
  });
  const r = rig({ board });
  const o = createOutbox({
    api,
    board: "e2e",
    login: "ada",
    dispatch: r.dispatch,
    getPending: () => r.state.pending,
    storage: r.storage,
    newKey: () => "app-3",
    now: () => T0,
    timeoutMs: 25,
  });
  board.drop = 1; // landed, answer lost, and the read back fails too (offline)
  await o.send({ channel: "team", text: "landed while offline" });
  assert.deepEqual(
    r.state.pending.map((p: PendingPost) => p.state),
    ["unknown"],
  );
  down = false;
  await o.settle();
  assert.deepEqual(r.state.pending, []);
  assert.equal(must(r.state.messages["app-3"]).text, "landed while offline");
  // A post that did not land stays, to retry; a failed one is not read back (the board refused it).
  const board2 = fakeBoard();
  const r2 = rig({ board: board2 });
  board2.hang = 1;
  await r2.outbox.send({ channel: "team", text: "never landed" });
  await r2.outbox.settle();
  assert.deepEqual(
    r2.state.pending.map((p: PendingPost) => p.state),
    ["unknown"],
  );
});

test("the unsent posts of two teams are kept apart: a board of one name in each has its own key", () => {
  assert.notEqual(outboxKey("ada", "ops"), outboxKey("ada", "ops", "beta"));
  assert.equal(
    outboxKey("ada", "ops", ""),
    outboxKey("ada", "ops"),
    "home keeps the key it always had",
  );
  assert.notEqual(
    outboxKey("ada", "ops", "beta"),
    outboxKey("ada", "ops", "gamma"),
  );
});
