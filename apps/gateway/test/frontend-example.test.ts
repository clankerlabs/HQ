// The reference frontend (`examples/board-frontend`) EXECUTED: its small server, against a
// real gateway. The whole sign-in, as a frontend's server sees it (the app's part, the page
// where the person agrees, is held by the web app's own worker test), and the boundary it must hold:
// the token never reaches the page, a sign-in belongs to the browser that started it, and a
// write comes from the page itself.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tempDir } from "@clankerlabs/common/testing";
import { testServer } from "./helpers.ts";

const ORIGIN = "https://board.example.org";
const APP = "https://app.example.com";
let srv: Awaited<ReturnType<typeof testServer>>,
  worker: { fetch: (request: Request, env: unknown) => Promise<Response> },
  env: {
    BOARD: string;
    GATEWAY_ORIGIN: string;
    APP_ORIGIN: string;
    ASSETS: { fetch: () => Promise<Response> };
  },
  dir: string;

before(async () => {
  srv = await testServer();
  // The example is a `.js` module outside any package: load a copy Node reads as a module.
  dir = tempDir("gw-frontend-");
  const source = fileURLToPath(
    new URL(
      "../../../examples/board-frontend/site/_worker.js",
      import.meta.url,
    ),
  );
  copyFileSync(source, path.join(dir, "worker.mjs"));
  worker = (await import(pathToFileURL(path.join(dir, "worker.mjs")).href))
    .default;
  env = {
    BOARD: "ops",
    GATEWAY_ORIGIN: srv.url,
    APP_ORIGIN: APP,
    ASSETS: {
      fetch: async () =>
        new Response("the page", { headers: { "content-type": "text/html" } }),
    },
  };
  const gw = (
    p: string,
    body: { name: string } | { origin: string },
    as = "alice",
  ) =>
    fetch(srv.url + p, {
      method: "POST",
      headers: {
        authorization: `Bearer ${as}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await gw("/b", { name: "ops" })).status, 201);
  assert.equal(
    (await gw("/b/ops/x/frontends", { origin: ORIGIN })).status,
    201,
  );
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const ask = (p: string, init = {}) =>
  worker.fetch(new Request(ORIGIN + p, { redirect: "manual", ...init }), env);
const cookieOf = (res: Response, name: string) => {
  for (const line of res.headers.getSetCookie())
    if (line.startsWith(`${name}=`)) return line;
  return "";
};
const valueOf = (line: string) =>
  line.split(";")[0]!.split("=").slice(1).join("=");

/** What the app does once the person agreed: has the gateway mint a ticket for this origin. */
async function ticketFor(who: string) {
  const r = await fetch(`${srv.url}/b/ops/x/frontends/ticket`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${who}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ origin: ORIGIN }),
  });
  assert.equal(r.status, 201);
  return (await r.text().then(JSON.parse)).ticket;
}

/** Starts a sign-in in "this browser": the state cookie and the path the app would hand back. */
async function startLogin(next = "/") {
  const res = await ask(`/auth/login?next=${encodeURIComponent(next)}`);
  assert.equal(res.status, 302);
  const to = new URL(res.headers.get("location")!);
  const state = cookieOf(res, "__Host-board_state");
  return { to, stateCookie: `__Host-board_state=${valueOf(state)}`, state };
}

test("signed out: the page is served, the board is not, and sign-in goes to the app", async () => {
  assert.equal(await (await ask("/")).text(), "the page");
  const me = await ask("/api/me");
  assert.equal(me.status, 401);
  const { to, state } = await startLogin("/c/dev?x=1");
  assert.equal(to.origin + to.pathname, `${APP}/auth/board`);
  assert.equal(to.searchParams.get("board"), "ops");
  assert.equal(to.searchParams.get("origin"), ORIGIN);
  assert.match(to.searchParams.get("next")!, /^\/~[a-f0-9]{32}\/c\/dev\?x=1$/);
  assert.match(state, /; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  // Where to land is a path of this page, never another site.
  const evil = await startLogin("https://evil.example/x");
  assert.match(evil.to.searchParams.get("next")!, /^\/~[a-f0-9]{32}\/$/);
  // Nor an address a browser reads as another one: `//host`, `/\host`, a tab or newline it drops.
  for (const bad of [
    "//evil.example/x",
    "///evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
  ]) {
    const r = await startLogin(bad);
    assert.match(
      r.to.searchParams.get("next")!,
      /^\/~[a-f0-9]{32}\/$/,
      JSON.stringify(bad),
    );
  }
  // And the callback lands on a path of this page even when the app hands back a crafted one.
  const crafted = await startLogin("/");
  const craftedState = crafted.to.searchParams.get("next")!.slice(2, 34);
  for (const bad of ["//evil.example/x", "/\\evil.example"]) {
    const back = await ask(
      `/auth/callback?ticket=cft_${"A".repeat(30)}&board=ops&next=${encodeURIComponent(`/~${craftedState}${bad}`)}`,
      { headers: { cookie: crafted.stateCookie } },
    );
    assert.ok(
      !/evil/.test(back.headers.get("location") ?? ""),
      JSON.stringify(bad),
    );
  }
});

test("the callback spends the ticket once, keeps the token where no script reads it, and lands on the path", async () => {
  const { to, stateCookie } = await startLogin("/c/dev");
  const next = to.searchParams.get("next");
  const ticket = await ticketFor("bob");
  const back = await ask(
    `/auth/callback?ticket=${ticket}&board=ops&next=${encodeURIComponent(next!)}`,
    { headers: { cookie: stateCookie } },
  );
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/c/dev");
  const session = cookieOf(back, "__Host-board_session");
  assert.match(
    session,
    /^__Host-board_session=cbf_[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/,
  );
  assert.ok(!back.headers.get("location")!.includes("cbf_"));
  const cookie = `__Host-board_session=${valueOf(session)}`;

  // The board, through the page's own address: bob, as a profile of his.
  const me = await ask("/api/me", { headers: { cookie } });
  assert.equal(me.status, 200);
  const body = await me.text();
  assert.match(body, /gateway:user:bob/);
  assert.ok(!body.includes("cbf_"));
  // A write the page makes itself.
  const posted = await ask("/api/messages", {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ channel: "general", text: "from my own page" }),
  });
  assert.equal(posted.status, 201, await posted.clone().text());
  const data = await posted.text().then(JSON.parse);
  assert.equal((data.message ?? data).by.profile, "web-board-example-org");
  // A write another site makes in this browser, or one that states no origin: refused here.
  for (const origin of ["https://evil.example", null]) {
    const r = await ask("/api/messages", {
      method: "POST",
      headers: {
        cookie,
        ...(origin ? { origin } : {}),
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel: "general", text: "no" }),
    });
    assert.equal(r.status, 403);
  }
  // What the browser sends that could name a caller or a credential never crosses.
  const forged = await ask("/api/messages", {
    method: "POST",
    headers: {
      cookie,
      origin: ORIGIN,
      "content-type": "application/json",
      authorization: "Bearer alice",
      "x-board-profile": "claude",
      "x-board-can": "*=all",
    },
    body: JSON.stringify({ channel: "general", text: "still bob" }),
  });
  const who = await forged.text().then(JSON.parse);
  assert.equal((who.message ?? who).by.principal, "gateway:user:bob");
  assert.equal((who.message ?? who).by.profile, "web-board-example-org");

  // The same ticket again is refused, and nothing is set.
  const again = await ask(
    `/auth/callback?ticket=${ticket}&board=ops&next=${encodeURIComponent(next!)}`,
    { headers: { cookie: stateCookie } },
  );
  assert.equal(again.status, 401);
  assert.equal(cookieOf(again, "__Host-board_session"), "");

  // Sign-out: from this page only, and the token is dead at the gateway too.
  assert.equal(
    (
      await ask("/auth/logout", {
        method: "POST",
        headers: { cookie, origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  const out = await ask("/auth/logout", {
    method: "POST",
    headers: { cookie, origin: ORIGIN },
  });
  assert.equal(out.status, 204);
  assert.match(cookieOf(out, "__Host-board_session"), /Max-Age=0/);
  const dead = await ask("/api/me", { headers: { cookie } });
  assert.equal(dead.status, 401);
  assert.match(cookieOf(dead, "__Host-board_session"), /Max-Age=0/);
});

test("a sign-in belongs to the browser that started it", async () => {
  const mine = await startLogin("/");
  const next = mine.to.searchParams.get("next");
  // Someone else's ticket, handed to a browser that started no sign-in, or another one.
  const ticket = await ticketFor("mallory");
  const other = await startLogin("/");
  for (const headers of [{}, { cookie: other.stateCookie }]) {
    const r = await ask(
      `/auth/callback?ticket=${ticket}&board=ops&next=${encodeURIComponent(next!)}`,
      { headers },
    );
    assert.equal(r.status, 400);
    assert.equal((await r.text().then(JSON.parse)).error.code, "bad_state");
    assert.equal(cookieOf(r, "__Host-board_session"), "");
  }
  // The ticket was never shown to the gateway by those refusals: it still works where it belongs.
  const ok = await ask(
    `/auth/callback?ticket=${ticket}&board=ops&next=${encodeURIComponent(next!)}`,
    { headers: { cookie: mine.stateCookie } },
  );
  assert.equal(ok.status, 302);
  // A callback for another board, or with something that is not a ticket, asks the gateway nothing.
  const fresh = await startLogin("/");
  const n2 = encodeURIComponent(fresh.to.searchParams.get("next")!);
  assert.equal(
    (
      await ask(
        `/auth/callback?ticket=${await ticketFor("bob")}&board=other&next=${n2}`,
        { headers: { cookie: fresh.stateCookie } },
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await ask(`/auth/callback?ticket=cbt_notaticket&board=ops&next=${n2}`, {
        headers: { cookie: fresh.stateCookie },
      })
    ).status,
    400,
  );
});

test("no other /auth path exists here, and a cookie that is not a token asks the gateway nothing", async () => {
  assert.equal((await ask("/auth/session")).status, 404);
  assert.equal(
    (
      await ask("/api/me", {
        headers: { cookie: "__Host-board_session=alice" },
      })
    ).status,
    401,
  );
});
