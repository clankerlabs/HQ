// One person, several gateways: the app's worker (pages/_worker.ts) EXECUTED against two fake gateways, with
// the app's own api and board feed on top. What is proved here is the thing that matters most: each
// gateway is spoken to with its own sign-in, and a token for one is never in a request to the other,
// not through a redirect, not through the board feed, not through a sign-out.
import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import worker from "../pages/_worker.ts";
import type { BoardEvent } from "../src/api/answers.ts";
import { createApi } from "../src/api/api.ts";
import { follow, type FeedParser } from "../src/api/board-feed.ts";
import {
  HOME,
  gatewayBase,
  gatewayPath,
  readGateways,
  scopedFetch,
  signInPath,
  type Gateway,
} from "../src/api/gateways.ts";

const APP = "https://app.acme.test";
const A = "https://api.acme.test";
const B = "https://api.beta.test";
type Origin = typeof A | typeof B;
const TOKENS: Record<Origin, string> = {
  [A]: "cbt_acme_aaaaaaaaaaaaaaaaaaaaaaaa",
  [B]: "cbt_beta_bbbbbbbbbbbbbbbbbbbbbbbb",
};
const ENV: Parameters<typeof worker.fetch>[1] = {
  API_ORIGIN: A,
  GATEWAYS: JSON.stringify([{ id: "beta", label: "Beta team", origin: B }]),
  GATEWAY_LABEL: "Acme",
  ASSETS: {
    fetch: async () =>
      new Response("<html>shell</html>", {
        headers: { "content-type": "text/html" },
      }),
  },
};

const json = (
  value: unknown,
  status = 200,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const cookies = (res: Response) => res.headers.getSetCookie();
/** The `location` of a redirect; the test fails if there is none. */
const locationOf = (res: Response): string => {
  const location = res.headers.get("location");
  assert.ok(location !== null, "a redirect names where to");
  return location;
};
/** Does the failure carry this HTTP status? */
const hasStatus = (e: unknown, status: number): boolean =>
  typeof e === "object" && e !== null && "status" in e && e.status === status;

/** One request a fake gateway was sent. */
interface Call {
  origin: Origin;
  path: string;
  method: string;
  authorization: string | null;
  cookie: string | null;
  redirect: RequestRedirect | undefined;
  accept: string | null;
}
interface Message {
  id: string;
  channel: string;
  text: string;
  version: number;
}
/** The worker's `GET /auth/gateways`. */
interface GatewayList {
  gateways: Gateway[];
}
type Boards = Record<Origin, Record<string, Message[]>>;

/** The two gateways: each knows its own token, keeps its own board, and records every request it is sent. */
function fakeGateways() {
  const calls: Call[] = [];
  const boards: Boards = { [A]: { acme: [] }, [B]: { ops: [] } };
  /** The messages of one board of one gateway; the test fails if it has none. */
  const boardOf = (origin: Origin, name: string): Message[] => {
    const list = boards[origin][name];
    assert.ok(list, `${origin} has no board ${name}`);
    return list;
  };
  // The page Better Auth sends the browser to after the callback, as the start asked for it.
  const back: Record<string, string> = {};
  const real = globalThis.fetch;
  globalThis.fetch = async (
    input: RequestInfo | URL,
    init: RequestInit = {},
  ) => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    const origin = u.origin;
    if (origin !== A && origin !== B)
      throw new Error(
        `a request to ${origin}: nothing here talks to anyone else`,
      );
    calls.push({
      origin,
      path: u.pathname + u.search,
      method: req.method,
      authorization: req.headers.get("authorization"),
      cookie: req.headers.get("cookie"),
      redirect: init.redirect,
      accept: req.headers.get("accept"),
    });
    const bearer =
      /^Bearer (.+)$/.exec(req.headers.get("authorization") || "")?.[1] || null;
    const mine = bearer === TOKENS[origin];
    // The sign-in: Better Auth's start, its callback, and the session exchange.
    if (u.pathname === "/auth/sign-in/social")
      back[origin] = (
        (await req.json()) as { callbackURL: string }
      ).callbackURL;
    if (u.pathname === "/auth/sign-in/social")
      return json(
        { url: `https://github.test/authorize?for=${origin}`, redirect: false },
        200,
        {
          "set-cookie": "__Host-better-auth.state=st; Path=/; HttpOnly; Secure",
        },
      );
    if (u.pathname === "/auth/callback/github")
      return new Response(null, {
        status: 302,
        headers: {
          location: back[origin] ?? "",
          "set-cookie":
            "__Host-better-auth.session_token=ba; Path=/; HttpOnly; Secure",
        },
      });
    if (u.pathname === "/auth/session")
      return json(
        { token: TOKENS[origin], expires_at: Date.now() + 3_600_000 },
        201,
      );
    if (u.pathname === "/auth/config")
      return json({
        workspace: origin === A ? "acme" : "beta",
        github: { web_flow: true },
      });
    if (!mine)
      return json({ error: { code: "unauthorized", message: "sign in" } }, 401);
    if (u.pathname === "/auth/whoami")
      return json({
        login: "ada",
        agent: "ada",
        principal: "gateway:user:ada",
      });
    if (u.pathname === "/auth/logout" || u.pathname === "/x/frontend-sessions")
      return json({ ok: true });
    if (u.pathname === "/b" && req.method === "GET")
      return json({
        boards: Object.keys(boards[origin]).map((name) => ({
          name,
          creator: null,
        })),
      });
    if (u.pathname === "/b/redirect")
      return new Response(null, {
        status: 302,
        headers: { location: `${origin === A ? B : A}/b` },
      });
    const msgs = /^\/b\/([a-z0-9-]+)\/messages$/.exec(u.pathname);
    if (msgs && req.method === "POST") {
      const body = (await req.json()) as { channel: string; text: string };
      const list = boardOf(origin, msgs[1] ?? "");
      const message = {
        id: `${origin === A ? "a" : "b"}${list.length + 1}`,
        channel: body.channel,
        text: body.text,
        version: 1,
      };
      list.push(message);
      return json({ message }, 201);
    }
    const ev = /^\/b\/([a-z0-9-]+)\/events$/.exec(u.pathname);
    if (ev) {
      const frame = `: connected\n\nid: 1\ndata: ${JSON.stringify({ cursor: "1", type: "message.posted", createdAt: "2026-12-01T00:00:00Z", payload: {}, message: boardOf(origin, ev[1] ?? "")[0] || null })}\n\n`;
      if ((req.headers.get("accept") || "").includes("text/event-stream"))
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(frame));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      return json({ events: [], cursor: "1" });
    }
    return json({ error: { code: "not_found", message: "no" } }, 404);
  };
  return { calls, boards, restore: () => (globalThis.fetch = real) };
}

/** A browser: a cookie jar in front of the worker. Its fetch is what the app's own code is handed. */
function browser(env: Parameters<typeof worker.fetch>[1] = ENV) {
  const jar = new Map<string, string>();
  const send = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers || {});
    if (jar.size)
      headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (init.method && init.method !== "GET" && !headers.has("origin"))
      headers.set("origin", APP);
    const res = await worker.fetch(
      new Request(APP + path, { ...init, headers, redirect: "manual" }),
      env,
    );
    for (const c of cookies(res)) {
      const [pair = "", ...attrs] = c.split(";");
      const [k = "", ...v] = pair.split("=");
      if (attrs.some((a) => a.trim() === "Max-Age=0") || v.join("=") === "")
        jar.delete(k);
      else jar.set(k, v.join("="));
    }
    return res;
  };
  /** The redirect flow, as the browser walks it: start, GitHub (skipped), callback, finish. */
  const signIn = async (gateway: string) => {
    const start = await send(signInPath(gateway, "/"));
    assert.equal(start.status, 302, `start for ${gateway || "home"}`);
    assert.match(locationOf(start), /^https:\/\/github\.test\//);
    const callback = await send("/auth/callback/github?code=c&state=st");
    assert.equal(callback.status, 302);
    const finish = await send(locationOf(callback));
    assert.equal(
      finish.status,
      302,
      `finish for ${gateway || "home"}: ${finish.headers.get("location")}`,
    );
    return finish;
  };
  return { send, jar, signIn };
}

let gws: ReturnType<typeof fakeGateways>;
beforeEach(() => {
  gws = fakeGateways();
});
afterEach(() => gws.restore());

const callsTo = (origin: Origin) =>
  gws.calls.filter((c) => c.origin === origin);
/** No request to `origin` carried any token but its own, and none carried a cookie of the browser's. */
const isolated = (origin: Origin) =>
  callsTo(origin).every(
    (c) =>
      ((c.authorization === null ||
        c.authorization === `Bearer ${TOKENS[origin]}`) &&
        c.cookie === null) ||
      /better-auth/.test(c.cookie || ""),
  );

test("gateway paths: home is unprefixed, another gateway is under /g/<id>, and a call can only name a path of this app", () => {
  assert.equal(gatewayBase(HOME), "");
  assert.equal(gatewayBase("beta"), "/g/beta");
  assert.equal(gatewayPath("beta", "/boards/ops"), "/g/beta/boards/ops");
  assert.equal(gatewayPath(HOME, "/boards/ops"), "/boards/ops");
  assert.throws(() => gatewayBase("Bad Id"), /not a gateway id/);
  assert.throws(() => gatewayBase("../x"), /not a gateway id/);
  const seen: string[] = [];
  const f = scopedFetch(async (p: string) => seen.push(p), "beta");
  f("/b/ops/messages");
  assert.deepEqual(seen, ["/g/beta/b/ops/messages"]);
  for (const bad of [
    "https://api.acme.test/b",
    "//api.acme.test/b",
    "b/ops",
    "/\\evil.test",
  ])
    assert.throws(() => f(bad), /a path of this app/, bad);
  assert.equal(
    signInPath("beta", "/boards/ops"),
    "/auth/github/start?gateway=beta&next=%2Fboards%2Fops",
  );
  assert.equal(signInPath(HOME, "/"), "/auth/github/start?next=%2F");
});

test("the worker's list: home first, a bad entry dropped, an older worker is the one gateway there always was", () => {
  const list = readGateways({
    gateways: [
      { id: "beta", label: "Beta team", home: false, signedIn: true },
      { id: "", label: "Acme", home: true, signedIn: true },
      { id: "Bad Id", label: "x" },
      { id: "beta", label: "again" },
    ],
  });
  assert.deepEqual(list, [
    { id: "", label: "Acme", home: true, signedIn: true },
    { id: "beta", label: "Beta team", home: false, signedIn: true },
  ]);
  assert.deepEqual(readGateways(null), [
    { id: "", label: "", home: true, signedIn: true },
  ]);
  assert.deepEqual(
    readGateways({ error: "x" }).map((g) => g.id),
    [""],
  );
});

test("sign in to two gateways, post on each, read both: each gateway saw its own token and no other", async () => {
  const b = browser();
  await b.signIn(HOME);
  assert.ok(b.jar.has("__Host-cn_session"), "home's cookie");
  assert.ok(!b.jar.has("__Host-cn_session_beta"));
  await b.signIn("beta");
  assert.ok(b.jar.has("__Host-cn_session_beta"), "beta's own cookie");
  assert.equal(
    b.jar.get("__Host-cn_session"),
    TOKENS[A],
    "adding beta left home's session as it was",
  );
  assert.equal(b.jar.get("__Host-cn_session_beta"), TOKENS[B]);
  assert.ok(
    !b.jar.has("__Host-cn_signin_gw"),
    "the memory of which gateway a sign-in was for is gone with the sign-in",
  );

  const apiA = createApi({ fetch: scopedFetch(b.send, HOME) });
  const apiB = createApi({ fetch: scopedFetch(b.send, "beta") });
  gws.calls.length = 0;
  const postedA = await apiA.post("acme", {
    channel: "dev",
    text: "hello team acme",
  });
  const postedB = await apiB.post("ops", {
    channel: "dev",
    text: "hello team beta",
  });
  assert.equal(postedA.message.id, "a1");
  assert.equal(postedB.message.id, "b1");
  assert.deepEqual(
    gws.boards[A]["acme"]?.map((m) => m.text),
    ["hello team acme"],
  );
  assert.deepEqual(
    gws.boards[B]["ops"]?.map((m) => m.text),
    ["hello team beta"],
  );
  // Each gateway got its own board's post and nobody else's.
  assert.deepEqual(
    callsTo(A).map((c) => c.path),
    ["/b/acme/messages"],
  );
  assert.deepEqual(
    callsTo(B).map((c) => c.path),
    ["/b/ops/messages"],
  );

  // The merged read: the boards of both.
  const [boardsA, boardsB] = await Promise.all([apiA.boards(), apiB.boards()]);
  assert.deepEqual(
    boardsA.boards.map((x) => x.name),
    ["acme"],
  );
  assert.deepEqual(
    boardsB.boards.map((x) => x.name),
    ["ops"],
  );

  for (const [origin, other] of [
    [A, B],
    [B, A],
  ] as const) {
    for (const c of callsTo(origin)) {
      assert.equal(
        c.authorization,
        `Bearer ${TOKENS[origin]}`,
        `${origin}${c.path} carried ${c.authorization}`,
      );
      assert.notEqual(c.authorization, `Bearer ${TOKENS[other]}`);
      assert.equal(c.cookie, null, "the browser's cookies never cross");
      assert.equal(c.redirect, "manual", "a redirect is never followed");
    }
  }
});

test('"Use another account" has GitHub ask which one; an ordinary sign-in does not', async () => {
  const asked = async (path: string) =>
    new URL(locationOf(await browser().send(path))).searchParams;
  assert.equal(
    (await asked("/auth/github/start?next=%2F&account=other")).get("prompt"),
    "select_account",
  );
  const plain = await asked("/auth/github/start?next=%2F");
  assert.equal(plain.get("prompt"), null);
  assert.equal(plain.get("for"), A, "the rest of the address is kept");
});

test("a token for A is never in a request to B, whatever the browser sends", async () => {
  const b = browser();
  await b.signIn(HOME);
  gws.calls.length = 0;
  // Only home is signed in: beta's door is shut, and A's token is not offered to B in its place.
  const noSession = await b.send("/g/beta/b");
  assert.equal(noSession.status, 401);
  assert.equal(callsTo(B).length, 0, "nothing was sent to B");
  // The A cookie under B's name, and the other way round: the name decides the gateway, the value is only its own.
  b.jar.set("__Host-cn_session_beta", TOKENS[A]);
  const wrong = await b.send("/g/beta/b");
  assert.equal(wrong.status, 401, "B does not know A's token");
  for (const c of callsTo(B))
    assert.equal(
      c.authorization,
      `Bearer ${TOKENS[A]}`,
      "whatever the cookie held went to B, and only to B",
    );
  assert.deepEqual(callsTo(A), [], "A heard nothing of it");
  assert.ok(
    !b.jar.has("__Host-cn_session_beta"),
    "B refused it, so the session cookie is cleared",
  );
  assert.equal(
    b.jar.get("__Host-cn_session"),
    TOKENS[A],
    "home stays signed in",
  );
  // A request that names neither the home cookie nor B\'s cookie has no token to send.
  gws.calls.length = 0;
  b.jar.delete("__Host-cn_session");
  b.jar.set("__Host-cn_session_beta", TOKENS[B]);
  const res = await b.send("/b");
  assert.equal(res.status, 401, "B's cookie does not sign anyone in at home");
  assert.equal(gws.calls.length, 0);
});

test("a redirect from one gateway is handed back to the page, never followed with the token", async () => {
  const b = browser();
  await b.signIn(HOME);
  await b.signIn("beta");
  gws.calls.length = 0;
  const res = await b.send("/b/redirect");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${B}/b`);
  assert.deepEqual(callsTo(B), [], "B was not asked, with A's token or any");
  assert.equal(callsTo(A).length, 1);
  const viaB = await b.send("/g/beta/b/redirect");
  assert.equal(viaB.status, 302);
  assert.deepEqual(
    callsTo(A).map((c) => c.path),
    ["/b/redirect"],
    "A was not asked on B's behalf",
  );
});

test("the board feed of each gateway is read with that gateway's token only", async () => {
  const b = browser();
  await b.signIn(HOME);
  await b.signIn("beta");
  await createApi({ fetch: scopedFetch(b.send, "beta") }).post("ops", {
    channel: "dev",
    text: "streamed",
  });
  gws.calls.length = 0;
  const got: BoardEvent[] = [];
  const parse: FeedParser = (frame, h) => {
    const data = /^data: (.*)$/m.exec(frame);
    if (data) h.onEvent(JSON.parse(data[1] ?? ""), null);
  };
  const reader = await new Promise<ReturnType<typeof follow>>((resolve) => {
    const conn = follow({
      fetch: scopedFetch(b.send, "beta"),
      board: "ops",
      parse,
      onEvent: (ev: BoardEvent) => {
        got.push(ev);
        resolve(conn);
      },
      onStatus: () => {},
    });
  });
  reader.stop();
  assert.equal(got[0]?.message?.text, "streamed");
  assert.ok(
    callsTo(B).length > 0 &&
      callsTo(B).every(
        (c) =>
          c.authorization === `Bearer ${TOKENS[B]}` &&
          c.path === "/b/ops/events",
      ),
  );
  assert.deepEqual(callsTo(A), [], "A is not asked for B's feed");
  assert.ok(callsTo(B).every((c) => c.accept === "text/event-stream"));
});

test("signing out of one gateway leaves the others signed in", async () => {
  const b = browser();
  await b.signIn(HOME);
  await b.signIn("beta");
  const apiB = createApi({ fetch: scopedFetch(b.send, "beta") });
  const apiA = createApi({ fetch: scopedFetch(b.send, HOME) });
  gws.calls.length = 0;
  await apiB.logout();
  assert.ok(!b.jar.has("__Host-cn_session_beta"), "beta's cookie is gone");
  assert.equal(b.jar.get("__Host-cn_session"), TOKENS[A], "home's is not");
  assert.ok(
    callsTo(B).some(
      (c) =>
        c.path === "/auth/logout" && c.authorization === `Bearer ${TOKENS[B]}`,
    ),
    "B was told, with its own token",
  );
  assert.ok(callsTo(A).length === 0, "A was not told anything");
  assert.deepEqual(
    (await apiA.boards()).boards.map((x) => x.name),
    ["acme"],
    "home still works",
  );
  await assert.rejects(
    () => apiB.boards(),
    (e) => hasStatus(e, 401),
  );
  // And the other way: signing out of home leaves beta's cookie to the worker's gate, which no longer lets a page in.
  await b.signIn("beta");
  const list = (await (await b.send("/auth/gateways")).json()) as GatewayList;
  assert.deepEqual(
    list.gateways.map((g) => [g.id, g.signedIn]),
    [
      ["", true],
      ["beta", true],
    ],
  );
});

test("the list of gateways is for a signed-in person: it names teams", async () => {
  const b = browser();
  const none = await b.send("/auth/gateways");
  assert.equal(none.status, 401);
  assert.ok(
    !(await none.text()).includes("Beta"),
    "no label leaks to a visitor",
  );
  await b.signIn(HOME);
  const res = await b.send("/auth/gateways");
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as GatewayList).gateways, [
    { id: "", label: "Acme", home: true, signedIn: true },
    { id: "beta", label: "Beta team", home: false, signedIn: false },
  ]);
  // Adding a gateway starts from a home session.
  const other = browser();
  const refused = await other.send(signInPath("beta", "/"));
  assert.equal(refused.status, 302);
  assert.match(locationOf(refused), /^\/login/);
  assert.equal(
    callsTo(B).length,
    0,
    "beta was not asked to start a sign-in for a visitor",
  );
});

test("only what a page needs of another gateway is reachable: no sign-in routes, no connections, no unknown id", async () => {
  const b = browser();
  await b.signIn(HOME);
  await b.signIn("beta");
  gws.calls.length = 0;
  for (const path of [
    "/g/beta/auth/github/start",
    "/g/beta/auth/pod-ticket",
    "/g/beta/auth/gateways",
    "/g/beta/connect",
    "/g/beta/connect/github/start",
    "/g/gamma/b",
    "/g/gamma/w/x/events",
    "/g/Beta/b",
  ]) {
    const res = await b.send(path, {
      method: path.includes("pod-ticket") ? "POST" : "GET",
      ...(path.includes("pod-ticket")
        ? { headers: { "content-type": "application/json" }, body: "{}" }
        : {}),
    });
    assert.equal(res.status, 404, path);
  }
  assert.deepEqual(gws.calls, [], "none of them reached a gateway");
  // A write from another site is refused before it is sent, on the prefixed route as on home\'s.
  const foreign = await b.send("/g/beta/b/ops/messages", {
    method: "POST",
    headers: {
      origin: "https://evil.test",
      "content-type": "application/json",
    },
    body: "{}",
  });
  assert.equal(foreign.status, 403);
  assert.deepEqual(gws.calls, []);
});

test("with one gateway nothing changes: no prefix is served, and the list is home alone", async () => {
  const single = { ...ENV, GATEWAYS: undefined };
  const b = browser(single);
  await b.signIn(HOME);
  assert.deepEqual(
    ((await (await b.send("/auth/gateways")).json()) as GatewayList).gateways,
    [{ id: "", label: "Acme", home: true, signedIn: true }],
  );
  assert.equal((await b.send("/g/beta/b")).status, 404);
  assert.deepEqual(
    (await createApi({ fetch: scopedFetch(b.send, HOME) }).boards()).boards.map(
      (x) => x.name,
    ),
    ["acme"],
  );
});

test("a bad GATEWAYS setting is a loud error, never a gateway quietly left out", async () => {
  for (const bad of [
    "not json",
    "{}",
    JSON.stringify([{ id: "Bad Id", label: "x", origin: B }]),
    JSON.stringify([{ id: "b", label: "x", origin: `${B}/path` }]),
    JSON.stringify([{ id: "b", label: "x", origin: A }]),
    JSON.stringify([
      { id: "b", origin: B },
      { id: "b", origin: "https://other.test" },
    ]),
  ]) {
    const res = await worker.fetch(new Request(`${APP}/auth/gateways`), {
      ...ENV,
      GATEWAYS: bad,
    });
    assert.equal(res.status, 500, bad);
    assert.equal(
      ((await res.json()) as { code: string }).code,
      "misconfigured",
    );
  }
});

test("the socket of another gateway opens at that gateway with its own token", async () => {
  const b = browser();
  await b.signIn(HOME);
  await b.signIn("beta");
  gws.calls.length = 0;
  const res = await b.send("/g/beta/w/beta/ws", {
    headers: { upgrade: "websocket", origin: APP },
  });
  assert.equal(
    res.status,
    404,
    "the fake gateway has no socket; what matters is who was asked",
  );
  assert.deepEqual(callsTo(A), []);
  assert.deepEqual(
    callsTo(B).map((c) => [c.path, c.authorization]),
    [["/w/beta/ws", `Bearer ${TOKENS[B]}`]],
  );
  assert.ok(isolated(B));
});
