import test from "node:test";
import assert from "node:assert/strict";
import { friendly } from "../src/app/errors.ts";

import { createApi, ApiError } from "../src/api/api.ts";

/** What the fake answers: a status (200 by default) and a JSON body. */
interface Answer {
  status?: number;
  body?: unknown;
}
/** A request as the fake saw it: what the api wrote, in the shape the tests read. */
interface Seen {
  url: string;
  init: {
    method: string;
    headers: Record<string, string>;
    body?: BodyInit | null;
    credentials?: RequestCredentials;
    signal?: AbortSignal | null;
  };
}

const nth = <T>(list: readonly T[], i: number): T => {
  const item = list[i < 0 ? list.length + i : i];
  if (item === undefined) throw new Error(`no item at ${i}`);
  return item;
};
/** The JSON a call carried, or undefined when it carried none. */
const jsonBody = (c: Seen): unknown =>
  typeof c.init.body === "string" && c.init.body
    ? JSON.parse(c.init.body)
    : undefined;
const signalOf = (init: RequestInit | undefined): AbortSignal => {
  if (!init || !init.signal) throw new Error("the request carried no signal");
  return init.signal;
};

function fakeFetch(
  answers: Answer[] | ((url: string, init?: RequestInit) => Answer),
) {
  const calls: Seen[] = [];
  const f = async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      init: {
        method: init?.method ?? "",
        headers: { ...(init?.headers as Record<string, string> | undefined) },
        body: init?.body,
        credentials: init?.credentials,
        signal: init?.signal,
      },
    });
    const a =
      typeof answers === "function" ? answers(url, init) : answers.shift();
    if (!a) throw new Error("the fake has no more answers");
    return new Response(a.body === undefined ? null : JSON.stringify(a.body), {
      status: a.status || 200,
    });
  };
  return { f, calls };
}

test("same origin, no bearer, cookies ride along", async () => {
  const { f, calls } = fakeFetch([{ body: { login: "ada", agent: "ada" } }]);
  const api = createApi({ fetch: f });
  assert.deepEqual(await api.whoami(), { login: "ada", agent: "ada" });
  assert.equal(nth(calls, 0).url, "/auth/whoami");
  assert.equal(nth(calls, 0).init.headers.authorization, undefined);
  assert.equal(nth(calls, 0).init.credentials, "same-origin");
});

test("a refusal is an ApiError carrying gateway's status, code and detail", async () => {
  const { f } = fakeFetch([
    {
      status: 403,
      body: {
        error: "x",
        code: "no_repo_access",
        detail: "ada has no push access",
      },
    },
  ]);
  const api = createApi({ fetch: f });
  await assert.rejects(
    api.whoami(),
    (e) =>
      e instanceof ApiError &&
      e.status === 403 &&
      e.code === "no_repo_access" &&
      e.detail === "ada has no push access" &&
      e.message === friendly({ code: "no_repo_access" }),
  );
  const { f: g } = fakeFetch([{ status: 502 }]);
  await assert.rejects(
    createApi({ fetch: g }).config(),
    (e) =>
      e instanceof ApiError &&
      e.status === 502 &&
      /HTTP 502/.test(e.detail) &&
      !/\d{3}|HTTP/.test(e.message),
  );
});

test("the envelope shape, {error: {code, message}}, reads the same: it is the boards' own", async () => {
  const { f } = fakeFetch([
    {
      status: 404,
      body: {
        error: { code: "message_not_found", message: "message not found: #9" },
      },
    },
  ]);
  await assert.rejects(
    createApi({ fetch: f }).thread("team", "9"),
    (e) =>
      e instanceof ApiError &&
      e.status === 404 &&
      e.code === "message_not_found" &&
      e.detail === "message not found: #9" &&
      e.message === friendly({ status: 404 }),
  );
});

test("board calls: every path is under /b, a write is a POST, and nothing names an author", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  const seen = async (
    p: Promise<unknown>,
    check: (c: Seen, body: unknown) => void,
  ) => {
    await p;
    const c = nth(calls, -1);
    check(c, jsonBody(c));
  };
  await seen(api.boards(), (c: Seen) => assert.equal(c.url, "/b"));
  await seen(
    api.createBoard("ops", "acme/platform"),
    (c: Seen, body: unknown) => {
      assert.equal(c.init.method, "POST");
      assert.equal(c.url, "/b");
      assert.deepEqual(body, { name: "ops", team: "acme/platform" });
    },
  );
  await seen(api.setTeam("ops", null), (c: Seen, body: unknown) => {
    assert.equal(c.init.method, "POST");
    assert.equal(c.url, "/b/ops/x/team");
    assert.deepEqual(body, { team: null });
  });
  await seen(api.boardMe("e2e"), (c: Seen) => assert.equal(c.url, "/b/e2e/me"));
  await seen(api.channels("e2e"), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/channels"),
  );
  await seen(
    api.createChannel("e2e", "ops/deploys"),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/channels");
      assert.deepEqual(body, { path: "ops/deploys" });
    },
  );
  await seen(
    api.threads("e2e", { channel: "agents/ada/pod", limit: 50 }),
    (c: Seen) =>
      assert.equal(c.url, "/b/e2e/threads?channel=agents%2Fada%2Fpod&limit=50"),
  );
  await seen(
    api.threads("e2e", { channel: "team", before: "790.771" }),
    (c: Seen) =>
      assert.equal(c.url, "/b/e2e/threads?channel=team&before=790.771"),
  );
  await seen(api.threads("e2e", { mentions: "me" }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/threads?mentions=me"),
  );
  await seen(api.threads("e2e", { text: "run the tests" }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/threads?text=run%20the%20tests"),
  );
  await seen(api.threads("e2e", { label: ["run=running", "ask"] }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/threads?label=run%3Drunning&label=ask"),
  );
  await seen(api.messages("e2e", { channel: "team", limit: 200 }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/messages?channel=team&limit=200"),
  );
  await seen(api.thread("e2e", "m 1", { limit: 500 }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/messages/m%201?limit=500"),
  );
  await seen(
    api.post("e2e", {
      channel: "team",
      text: "hi @bob",
      attachments: ["f1"],
      id: "k1",
    }),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/messages");
      assert.deepEqual(body, {
        channel: "team",
        text: "hi @bob",
        attachments: ["f1"],
        id: "k1",
      });
    },
  );
  // A reply names the message it answers and never a channel; labels ride with it.
  await seen(
    api.post("e2e", {
      channel: "team",
      re: "12",
      text: "allow",
      labels: { answer: "allow" },
    }),
    (c: Seen, body: unknown) =>
      assert.deepEqual(body, {
        re: "12",
        text: "allow",
        labels: { answer: "allow" },
      }),
  );
  await seen(api.edit("e2e", "12", "fixed"), (c: Seen, body: unknown) => {
    assert.equal(c.init.method, "POST");
    assert.equal(c.url, "/b/e2e/messages/12/edit");
    assert.deepEqual(body, { text: "fixed" });
  });
  await seen(api.remove("e2e", "12"), (c: Seen) => {
    assert.equal(c.init.method, "POST");
    assert.equal(c.url, "/b/e2e/messages/12/delete");
  });
  await seen(api.react("e2e", "12", "thumbs_up"), (c: Seen, body: unknown) => {
    assert.equal(c.url, "/b/e2e/messages/12/reactions");
    assert.deepEqual(body, { emoji: "thumbs_up" });
  });
  await seen(
    api.react("e2e", "12", "thumbs_up", { remove: true }),
    (c: Seen, body: unknown) =>
      assert.deepEqual(body, { emoji: "thumbs_up", remove: true }),
  );
  await seen(
    api.label("e2e", "12", { set: { status: "open" }, unset: ["old"] }),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/messages/12/labels");
      assert.deepEqual(body, { set: { status: "open" }, unset: ["old"] });
    },
  );
  await seen(api.boardEvents("e2e", { after: "813", wait: 25 }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/events?after=813&wait=25"),
  );
  await seen(api.boardEvents("e2e", { last: 100, label: "ask" }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/events?last=100&label=ask"),
  );
  await seen(api.tasks("e2e", { channel: "work/", state: "all" }), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/tasks?channel=work%2F&state=all"),
  );
  await seen(api.grants("e2e"), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/grants"),
  );
  await seen(
    api.createTask("e2e", { channel: "work", text: "fix it" }),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/tasks");
      assert.deepEqual(body, { channel: "work", text: "fix it" });
    },
  );
  await seen(api.createTask("e2e", { re: "12" }), (c: Seen, body: unknown) =>
    assert.deepEqual(body, { re: "12" }),
  );
  await seen(
    api.claimTask("e2e", "12", { lease: 3600 }),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/tasks/12/claim");
      assert.deepEqual(body, { lease: 3600 });
    },
  );
  const claim = { epoch: 2, token: "t0k" };
  await seen(
    api.renewTask("e2e", "12", claim, { lease: 600 }),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/tasks/12/renew");
      assert.deepEqual(body, { epoch: 2, token: "t0k", lease: 600 });
    },
  );
  await seen(api.releaseTask("e2e", "12", claim), (c: Seen, body: unknown) => {
    assert.equal(c.url, "/b/e2e/tasks/12/release");
    assert.deepEqual(body, { epoch: 2, token: "t0k" });
  });
  await seen(
    api.completeTask("e2e", "12", claim, "done it"),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/tasks/12/complete");
      assert.deepEqual(body, { epoch: 2, token: "t0k", result: "done it" });
    },
  );
  await seen(
    api.failTask("e2e", "12", claim, "no access"),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/tasks/12/fail");
      assert.deepEqual(body, { epoch: 2, token: "t0k", reason: "no access" });
    },
  );
  await seen(api.explain("e2e", "secret"), (c: Seen) =>
    assert.equal(c.url, "/b/e2e/grants/explain?channel=secret"),
  );
  await seen(
    api.createGrants("e2e", [
      { principals: [{ kind: "everyone" }], can: { "secret/": [] } },
    ]),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/grants/batch");
      assert.deepEqual(body, {
        grants: [
          { principals: [{ kind: "everyone" }], can: { "secret/": [] } },
        ],
      });
    },
  );
  await seen(
    api.createGrant("e2e", {
      principals: [{ kind: "user", userId: "bob" }],
      can: { "secret/": ["read"] },
    }),
    (c: Seen) => assert.equal(c.url, "/b/e2e/grants"),
  );
  await seen(
    api.updateGrant("e2e", "g7", { remove: [{ kind: "user", userId: "bob" }] }),
    (c: Seen, body: unknown) => {
      assert.equal(c.url, "/b/e2e/grants/g7/update");
      assert.deepEqual(body, { remove: [{ kind: "user", userId: "bob" }] });
    },
  );
  await seen(api.removeGrant("e2e", "g7"), (c: Seen, body: unknown) => {
    assert.equal(c.url, "/b/e2e/grants/g7/revoke");
    assert.deepEqual(body, {});
  });
  assert.equal(api.fileUrl("e2e", "CUb4/x"), "/b/e2e/attachments/CUb4%2Fx");
  for (const c of calls) {
    assert.ok(c.url === "/b" || c.url.startsWith("/b/"), c.url);
    assert.ok(
      ["GET", "POST"].includes(c.init.method),
      "the boards take GET and POST only",
    );
    assert.ok(
      !/[?&](as|agent)=|"(as|author|by|from)"/.test(
        c.url + String(c.init.body ?? ""),
      ),
      c.url,
    );
  }
});

test("an upload is the file's own bytes: its type and its name ride in headers", async () => {
  const { f, calls } = fakeFetch([
    {
      status: 201,
      body: {
        attachment: {
          id: "a1",
          name: "notes one.txt",
          type: "text/plain",
          size: 5,
        },
      },
    },
    {
      status: 413,
      body: {
        error: { code: "too_large", message: "attachments are at most 4 MB" },
      },
    },
  ]);
  const api = createApi({ fetch: f });
  const blob = new Blob(["hello"], { type: "text/plain" });
  assert.deepEqual(
    await api.uploadFile("e2e", blob, { name: "notes one.txt" }),
    {
      attachment: {
        id: "a1",
        name: "notes one.txt",
        type: "text/plain",
        size: 5,
      },
    },
  );
  const c = nth(calls, 0);
  assert.equal(c.url, "/b/e2e/attachments");
  assert.equal(c.init.method, "POST");
  assert.equal(c.init.body, blob, "the body is the file, not JSON");
  assert.equal(c.init.headers["content-type"], "text/plain");
  assert.equal(c.init.headers["x-board-filename"], "notes%20one.txt");
  assert.equal(c.init.credentials, "same-origin");
  await assert.rejects(
    api.uploadFile("e2e", blob, { name: "big.bin" }),
    (e) => e instanceof ApiError && e.status === 413 && e.code === "too_large",
  );
});

test("what stays on the workspace: its state and feed, agents, the numbers, and the one-time sign-in code", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  await api.state("ws");
  await api.events("ws", 7, 25000);
  await api.agentLog("ws", "ada.pod", 4);
  await api.repoRemove("ws", "old app");
  await api.overview("ws", { days: 30, tz: 120 });
  await api.activity("ws", 9, 50, "head");
  await api.agentLogin("ws", "ada", "17", "code#1");
  assert.deepEqual(
    calls.map((c: Seen) => [c.init.method, c.url]),
    [
      ["GET", "/w/ws"],
      ["GET", "/w/ws/events?since=7&wait=25000"],
      ["GET", "/w/ws/agents/ada.pod/log?after=4"],
      ["DELETE", "/w/ws/repos/old%20app"],
      ["GET", "/w/ws/overview?days=30&tz=120"],
      ["GET", "/w/ws/activity?limit=50&before=9&types=head"],
      ["POST", "/w/ws/agents/ada/login"],
    ],
  );
  assert.deepEqual(jsonBody(nth(calls, -1)), { ask: "17", secret: "code#1" });
});

test("incoming hooks stay on the workspace: list, make one (a name and a channel), revoke one", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  await api.hooks("ws");
  await api.createHook("ws", { channel: "alerts", name: "Build bot" });
  await api.revokeHook("ws", "h/1");
  assert.deepEqual(
    calls.map((c: Seen) => [c.init.method, c.url]),
    [
      ["GET", "/w/ws/hooks"],
      ["POST", "/w/ws/hooks"],
      ["DELETE", "/w/ws/hooks/h%2F1"],
    ],
  );
  assert.deepEqual(jsonBody(nth(calls, 1)), {
    channel: "alerts",
    name: "Build bot",
  });
});

test("alerts for this device: the key, this device added with the address of the app, and taken away", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  await api.pushKey("ws");
  await api.pushAdd(
    "ws",
    { endpoint: "https://web.push.apple.com/x" },
    "https://app.example.dev",
  );
  await api.pushDrop("ws", "https://web.push.apple.com/x");
  assert.deepEqual(
    calls.map((c: Seen) => [c.init.method, c.url]),
    [
      ["GET", "/w/ws/push"],
      ["POST", "/w/ws/push"],
      ["DELETE", "/w/ws/push"],
    ],
  );
  assert.deepEqual(jsonBody(nth(calls, 1)), {
    subscription: { endpoint: "https://web.push.apple.com/x" },
    app: "https://app.example.dev",
  });
  assert.deepEqual(jsonBody(nth(calls, 2)), {
    endpoint: "https://web.push.apple.com/x",
  });
});

test("reviews stay on the workspace: list, one, a revision, open, revise, a batch of comments, resolve, the state, send to the agent", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  await api.reviews("ws");
  await api.reviews("ws", { needs: "me" });
  await api.reviews("ws", { state: "closed", limit: 200 });
  await api.review("ws", "rv_0123456789abcdef");
  await api.reviewRevision("ws", "rv_1", 2);
  await api.openReview("ws", {
    repo: "api",
    title: "T",
    base: "main",
    head: "abc1234",
    patch: "P",
    files: [{ path: "a" }],
  });
  await api.reviseReview("ws", "rv_1", {
    head: "def5678",
    patch: "Q",
    files: [],
  });
  await api.commentReview("ws", "rv_1", [
    { revision: 2, path: "a", side: "new", line: 3, body: "why?" },
  ]);
  await api.resolveComment("ws", "rv_1", 7, true);
  await api.setReviewState("ws", "rv_1", "approved");
  await api.sendReviewToAgent("ws", "rv_1", [7, 8]);
  assert.deepEqual(
    calls.map((c: Seen) => [c.init.method, c.url]),
    [
      ["GET", "/w/ws/reviews"],
      ["GET", "/w/ws/reviews?needs=me"],
      ["GET", "/w/ws/reviews?state=closed&limit=200"],
      ["GET", "/w/ws/reviews/rv_0123456789abcdef"],
      ["GET", "/w/ws/reviews/rv_1/revisions/2"],
      ["POST", "/w/ws/reviews"],
      ["POST", "/w/ws/reviews/rv_1/revisions"],
      ["POST", "/w/ws/reviews/rv_1/comments"],
      ["PATCH", "/w/ws/reviews/rv_1/comments/7"],
      ["PATCH", "/w/ws/reviews/rv_1"],
      ["POST", "/w/ws/reviews/rv_1/send-to-agent"],
    ],
  );
  const body = (i: number) => jsonBody(nth(calls, i));
  assert.deepEqual(
    body(5),
    {
      repo: "api",
      title: "T",
      base: "main",
      head: "abc1234",
      patch: "P",
      files: [{ path: "a" }],
    },
    "no link and no reviewers: none sent",
  );
  assert.deepEqual(
    body(6),
    { head: "def5678", patch: "Q", files: [] },
    "the base carries over when none is named",
  );
  assert.deepEqual(body(7), {
    comments: [{ revision: 2, path: "a", side: "new", line: 3, body: "why?" }],
  });
  assert.deepEqual(body(8), { resolved: true });
  assert.deepEqual(body(9), {
    state: "approved",
    note: null,
  });
  assert.deepEqual(body(10), { comments: [7, 8] });
  // Nothing names who is acting: the session does.
  for (const c of calls)
    assert.ok(
      !/[?&](as|agent)=|"(as|author|by)"/.test(
        c.url + String(c.init.body ?? ""),
      ),
      c.url,
    );
});

test("the retired chat API is gone: no call goes under /w/:ws/chat, and none of its verbs is left", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  const surface: Record<string, unknown> = { ...api };
  for (const name of [
    "conversations",
    "conversation",
    "createConversation",
    "updateConversation",
    "join",
    "leave",
    "changeMembers",
    "history",
    "read",
    "typing",
    "search",
    "presence",
    "setPresence",
    "requests",
    "decide",
    "answer",
    "stop",
    "submitLogin",
    "cancelLogin",
    "revokeGrant",
    "setPolicy",
  ]) {
    assert.equal(surface[name], undefined, name);
  }
  const args: Record<string, unknown[]> = {
    uploadFile: ["b", new Blob(["x"]), { name: "x" }],
    fileUrl: ["b", "f"],
  };
  for (const [name, fn] of Object.entries(surface)) {
    const call = fn as (...a: unknown[]) => unknown; // every member of the surface is a function: they are all called
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve(call(...(args[name] || ["x", "y", "z"]))).catch(
      () => {},
    );
  }
  for (const c of calls)
    assert.ok(
      !/\/chat(\/|\?|$)/.test(c.url) &&
        !/\/(send|inbox|messages|claims)(\?|$)/.test(
          c.url.replace(/^\/b\/.*/, ""),
        ),
      c.url,
    );
});

test("connections: the rows are read, a disconnect is one DELETE (204, no body), and nothing here starts one", async () => {
  const { f, calls } = fakeFetch([
    {
      body: {
        servers: [{ name: "clanker", label: "Workspace", connected: false }],
      },
    },
    { status: 204 },
  ]);
  const api = createApi({ fetch: f });
  assert.deepEqual(await api.connections(), {
    servers: [{ name: "clanker", label: "Workspace", connected: false }],
  });
  assert.equal(nth(calls, 0).url, "/connect");
  assert.equal(nth(calls, 0).init.method, "GET");
  assert.equal(
    await api.disconnect("a b/c"),
    null,
    "a 204 resolves with nothing",
  );
  assert.equal(nth(calls, 1).url, "/connect/a%20b%2Fc");
  assert.equal(nth(calls, 1).init.method, "DELETE");
  assert.equal(nth(calls, 1).init.body, undefined);
  for (const c of calls) {
    assert.equal(c.init.credentials, "same-origin");
    assert.equal(c.init.headers.authorization, undefined);
  }
  assert.ok(
    !Object.keys(api).some((k) => /^start(?!Run)|callback|connectUrl/i.test(k)),
    "the consent flow is a navigation the worker owns, not a call",
  );
  const { f: g } = fakeFetch([
    { status: 404, body: { error: "x", code: "unknown_server" } },
  ]);
  await assert.rejects(
    createApi({ fetch: g }).disconnect("nope"),
    (e) =>
      e instanceof ApiError && e.status === 404 && e.code === "unknown_server",
  );
});

test("an integration: every call is a path of it, encoded, and what it takes is in the body", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  await api.integration("a b");
  await api.catalog("tools");
  await api.catalog("tools", "git hub");
  await api.addApp("tools", { id: "github", name: "GitHub" }, "team");
  await api.connectAccount("tools", "app/1", "account");
  await api.accountConnection("tools", "con/1");
  await api.giveAccount("tools", "con/1", "key", { token: "t" });
  await api.signInAccount("tools", "con/1", "oauth");
  await api.saveSignIn("tools", "con/1", "oauth", "cid", "s");
  await api.removeAccount("tools", "acc/1");
  await api.removeApp("tools", "app/1");
  await api.workflows("tools");
  await api.runs("tools");
  await api.stopRun("tools", "app/1", "run/1");
  assert.deepEqual(
    calls.map((c) => [c.init.method, c.url, c.init.body ?? null]),
    [
      ["GET", "/integrations/a%20b", null],
      ["GET", "/integrations/tools/catalog", null],
      ["GET", "/integrations/tools/catalog?search=git%20hub", null],
      [
        "POST",
        "/integrations/tools/apps",
        '{"entry":"github","name":"GitHub","workspace":"team"}',
      ],
      ["POST", "/integrations/tools/apps/app%2F1/accounts/account", "{}"],
      ["GET", "/integrations/tools/connections/con%2F1", null],
      [
        "POST",
        "/integrations/tools/connections/con%2F1/fields",
        '{"method":"key","fields":{"token":"t"}}',
      ],
      [
        "POST",
        "/integrations/tools/connections/con%2F1/sign-in",
        '{"method":"oauth"}',
      ],
      [
        "POST",
        "/integrations/tools/connections/con%2F1/client",
        '{"method":"oauth","clientId":"cid","clientSecret":"s"}',
      ],
      ["DELETE", "/integrations/tools/accounts/acc%2F1", null],
      ["DELETE", "/integrations/tools/apps/app%2F1", null],
      ["GET", "/integrations/tools/workflows", null],
      ["GET", "/integrations/tools/runs", null],
      ["POST", "/integrations/tools/apps/app%2F1/runs/run%2F1/stop", "{}"],
    ],
  );
});

test("what an agent asks, and the end of a sign-in: the link's own query is passed on as it came", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  await api.approval("a/1", "sessionId=s&grantId=g");
  await api.answerApproval("a/1", "sessionId=s&grantId=g", {
    action: "decline",
  });
  await api.signInReturned("code=c&state=s");
  assert.deepEqual(
    calls.map((c) => [c.init.method, c.url, c.init.body ?? null]),
    [
      ["GET", "/tools/approvals/a%2F1?sessionId=s&grantId=g", null],
      [
        "POST",
        "/tools/approvals/a%2F1?sessionId=s&grantId=g",
        '{"action":"decline"}',
      ],
      ["POST", "/tools/callback", '{"query":"code=c&state=s"}'],
    ],
  );
});

test("a run names its workflow, the board channel and, in a thread, the message it answers; its key is a header, so a repeat is the same request", async () => {
  const { f, calls } = fakeFetch(() => ({ body: {} }));
  const api = createApi({ fetch: f });
  const body = {
    app: "app_1",
    workflow: "pr-review",
    input: { url: "x" },
    channel: "ops/deploys",
    threadId: "41",
  };
  await api.startRun("e2e", "tools", body, "run-1");
  assert.equal(nth(calls, 0).url, "/w/e2e/integrations/tools/runs");
  assert.deepEqual(jsonBody(nth(calls, 0)), body);
  const headers = new Headers(nth(calls, 0).init.headers);
  assert.equal(headers.get("idempotency-key"), "run-1");
  assert.equal(headers.get("content-type"), "application/json");
});

test("a fetch that never answered is an ApiError the person reads as being offline; the technical text is the detail", async () => {
  const api = createApi({
    fetch: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  await assert.rejects(
    api.config(),
    (e) =>
      e instanceof ApiError &&
      e.status === 0 &&
      e.code === "offline" &&
      e.detail === "Failed to fetch" &&
      e.message === friendly({ status: 0 }),
  );
});

// A request that gets no answer must end: a hung connection left a send "pending" for good.
const aborted = () =>
  Object.assign(new Error("aborted"), { name: "AbortError" });
const hang = async (_url: string, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) =>
    signalOf(init).addEventListener("abort", () => reject(aborted())),
  );

test("a call that is not answered in time ends as a timeout, and its request is aborted", async () => {
  const got: { signal: AbortSignal | null } = { signal: null };
  const f = async (url: string, init?: RequestInit) => {
    got.signal = signalOf(init);
    return hang(url, init);
  };
  const api = createApi({ fetch: f });
  await assert.rejects(
    api.post(
      "e2e",
      { channel: "team", text: "x", id: "k1" },
      { timeoutMs: 20 },
    ),
    (e) =>
      e instanceof ApiError &&
      e.status === 0 &&
      e.code === "timeout" &&
      e.message === friendly({ status: 0 }),
  );
  assert.ok(
    got.signal && got.signal.aborted,
    "the request was aborted, not left running",
  );
});

test("a body that stalls after the headers is cut off by the same timeout", async () => {
  // Only what the api reads of an answer: its headers came, its body never does.
  const f = async (_url: string, init?: RequestInit) =>
    ({
      ok: true,
      status: 200,
      text: () =>
        new Promise<string>((_resolve, reject) =>
          signalOf(init).addEventListener("abort", () => reject(aborted())),
        ),
    }) as unknown as Response;
  await assert.rejects(
    createApi({ fetch: f }).boards({ timeoutMs: 20 }),
    (e) => e instanceof ApiError && e.code === "timeout",
  );
});

test("the caller's own abort stays an abort, not a timeout", async () => {
  const ctl = new AbortController();
  const p = createApi({ fetch: hang }).boardEvents(
    "e2e",
    { after: "1", wait: 1 },
    ctl.signal,
  );
  ctl.abort();
  await assert.rejects(
    p,
    (e: unknown) => e instanceof Error && e.name === "AbortError",
  );
});

test("every call carries an abort signal, so none can wait for ever", async () => {
  const seen: string[] = [];
  const f = async (_url: string, init?: RequestInit) => {
    seen.push(init && init.signal ? "signal" : "none");
    return new Response("{}", { status: 200 });
  };
  const api = createApi({ fetch: f });
  await api.whoami();
  await api.boardEvents("e2e", { after: "1", wait: 25 });
  await api.uploadFile("e2e", new Blob(["x"]), { name: "a.txt" });
  assert.deepEqual(seen, ["signal", "signal", "signal"]);
});
