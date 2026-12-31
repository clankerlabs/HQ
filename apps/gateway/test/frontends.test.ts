// Frontends (`/b/<board>/x/frontends`): a board's page on its owner's own address, signing
// people in through the app. On real workerd, with the boards in it. What is
// checked is the boundary: who may register one, where it may live, that a ticket is spent
// once, and that the token a frontend holds is its board's and nothing else's, under its
// ceiling, never the person in person.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Json } from "@clankerlabs/common/testing";
import { testServer } from "./helpers.ts";
import { Refused } from "../src/shared/http.ts";
import {
  FRONTEND_DEFAULT_CAN,
  frontendCan,
  frontendOrigin,
} from "../src/board/frontends.ts";
import { FRONTENDS_PER_BOARD } from "../src/board/frontend-store.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
  await api("/b", { method: "POST", as: "alice", body: { name: "alpha" } });
  await api("/b", { method: "POST", as: "alice", body: { name: "beta" } });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

async function api(
  p: string,
  {
    method = "GET",
    as,
    body,
    headers = {},
  }: {
    method?: string;
    as?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
) {
  const r = await fetch(srv.url + p, {
    method,
    headers: {
      ...(as ? { authorization: `Bearer ${as}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: Json = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, data, text };
}

const ORIGIN = "https://board.example.org";

/** Registers `origin` on `board` as alice and signs `who` in through it: the session token. */
async function signIn(
  board: string,
  origin: string,
  who: string,
  can?: string,
) {
  const made = await api(`/b/${board}/x/frontends`, {
    method: "POST",
    as: "alice",
    body: { origin, ...(can ? { can } : {}) },
  });
  assert.ok(made.status === 201 || made.status === 200, made.text);
  const t = await api(`/b/${board}/x/frontends/ticket`, {
    method: "POST",
    as: who,
    body: { origin },
  });
  assert.equal(t.status, 201, t.text);
  const s = await api(`/b/${board}/x/frontends/session`, {
    method: "POST",
    body: { ticket: t.data.ticket },
  });
  assert.equal(s.status, 201, s.text);
  return { ...s.data, ticket: t.data.ticket };
}

test("an origin is an https address of its owner's, and a ceiling is the protocol's form", () => {
  const env = {
    GATEWAY_POD_ZONE: "example.net",
    GATEWAY_PUBLIC_ORIGIN: "https://api.example.net",
  };
  assert.deepEqual(
    frontendOrigin(env, "https://board.example.org"),
    "https://board.example.org",
  );
  assert.deepEqual(
    frontendOrigin(env, "https://board.example.org:8443"),
    "https://board.example.org:8443",
  );
  assert.deepEqual(
    frontendOrigin(env, "http://localhost:5173"),
    "http://localhost:5173",
  );
  for (const bad of [
    "",
    "board.example.org",
    "https://board.example.org/",
    "https://board.example.org/path",
    "https://user@board.example.org",
    "http://board.example.org",
    "javascript:alert(1)",
    // Nothing but the app lives under this server's own zone.
    "https://example.net",
    "https://boards.example.net",
    "https://dev-alice.example.net",
    "https://app.example.net",
    // A fully qualified name, and a zone written in capitals, are the same server.
    "https://boards.example.net.",
    "https://EXAMPLE.net",
  ])
    assert.throws(() => frontendOrigin(env, bad), Refused, bad);

  assert.deepEqual(frontendCan(undefined), FRONTEND_DEFAULT_CAN);
  assert.deepEqual(
    frontendCan("dev/=read,post; ci/=read"),
    "dev/=read,post;ci/=read",
  );
  assert.deepEqual(frontendCan("*=all"), "*=all");
  for (const bad of [
    "read",
    "=read",
    "dev/=write",
    "dev/=all,read",
    "dev/=read;dev/=post",
    "Dev/=read",
    ";",
    "x".repeat(2000),
  ])
    assert.throws(() => frontendCan(bad), Refused, bad);
});

test("who may register a frontend, and what the list shows", async () => {
  assert.equal((await api("/b/alpha/x/frontends")).status, 401);
  // bob is on the board (a member) but does not manage it; an agent's token is not a person.
  for (const as of ["bob", "alice.claude"]) {
    const r = await api("/b/alpha/x/frontends", {
      method: "POST",
      as,
      body: { origin: ORIGIN },
    });
    assert.equal(r.status, 403, `${as}: ${r.text}`);
  }
  assert.equal((await api("/b/alpha/x/frontends", { as: "bob" })).status, 403);
  assert.equal((await api("/b/nope/x/frontends", { as: "alice" })).status, 404);

  assert.equal(
    (
      await api("/b/alpha/x/frontends", {
        method: "POST",
        as: "alice",
        body: { origin: "https://board.example.org/x" },
      })
    ).data.error.code,
    "bad_origin",
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends", {
        method: "POST",
        as: "alice",
        body: { origin: ORIGIN, can: "dev/=write" },
      })
    ).data.error.code,
    "bad_can",
  );

  const made = await api("/b/alpha/x/frontends", {
    method: "POST",
    as: "alice",
    body: { origin: ORIGIN },
  });
  assert.equal(made.status, 201, made.text);
  assert.equal(made.data.created, true);
  assert.deepEqual(
    {
      board: made.data.frontend.board,
      origin: made.data.frontend.origin,
      can: made.data.frontend.can,
      createdBy: made.data.frontend.createdBy,
    },
    {
      board: "alpha",
      origin: ORIGIN,
      can: FRONTEND_DEFAULT_CAN,
      createdBy: "alice",
    },
  );
  const again = await api("/b/alpha/x/frontends", {
    method: "POST",
    as: "alice",
    body: { origin: ORIGIN },
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.created, false);
  assert.equal(again.data.frontend.id, made.data.frontend.id);

  const list = await api("/b/alpha/x/frontends", { as: "alice" });
  assert.deepEqual(
    list.data.frontends.map((f: { origin: unknown }) => f.origin),
    [ORIGIN],
  );
  // A board's frontends are its own.
  assert.deepEqual(
    (await api("/b/beta/x/frontends", { as: "alice" })).data.frontends,
    [],
  );
  // Any signed-in person on the board may ask about ONE origin (the app does, before consent).
  const one = await api(
    `/b/alpha/x/frontends?origin=${encodeURIComponent(ORIGIN)}`,
    { as: "bob" },
  );
  assert.equal(one.status, 200, one.text);
  assert.equal(one.data.frontend.can, FRONTEND_DEFAULT_CAN);
  assert.equal(
    (
      await api(
        `/b/alpha/x/frontends?origin=${encodeURIComponent("https://other.example.org")}`,
        { as: "bob" },
      )
    ).status,
    404,
  );
});

test("a ticket is a person's, for a registered origin, and is spent once", async () => {
  await api("/b/alpha/x/frontends", {
    method: "POST",
    as: "alice",
    body: { origin: ORIGIN },
  });
  assert.equal(
    (
      await api("/b/alpha/x/frontends/ticket", {
        method: "POST",
        body: { origin: ORIGIN },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends/ticket", {
        method: "POST",
        as: "bob.claude",
        body: { origin: ORIGIN },
      })
    ).data.error.code,
    "person_only",
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends/ticket", {
        method: "POST",
        as: "bob",
        body: { origin: "https://other.example.org" },
      })
    ).data.error.code,
    "no_frontend",
  );
  // Registered on alpha is not registered on beta.
  assert.equal(
    (
      await api("/b/beta/x/frontends/ticket", {
        method: "POST",
        as: "bob",
        body: { origin: ORIGIN },
      })
    ).data.error.code,
    "no_frontend",
  );

  const t = await api("/b/alpha/x/frontends/ticket", {
    method: "POST",
    as: "bob",
    body: { origin: ORIGIN },
  });
  assert.equal(t.status, 201, t.text);
  assert.match(t.data.ticket, /^cft_/);
  // Shown to another board: refused, and spent.
  assert.equal(
    (
      await api("/b/beta/x/frontends/session", {
        method: "POST",
        body: { ticket: t.data.ticket },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends/session", {
        method: "POST",
        body: { ticket: t.data.ticket },
      })
    ).status,
    401,
  );

  const t2 = await api("/b/alpha/x/frontends/ticket", {
    method: "POST",
    as: "bob",
    body: { origin: ORIGIN },
  });
  const s = await api("/b/alpha/x/frontends/session", {
    method: "POST",
    body: { ticket: t2.data.ticket },
  });
  assert.equal(s.status, 201, s.text);
  assert.match(s.data.token, /^cbf_/);
  assert.deepEqual(
    {
      board: s.data.board,
      login: s.data.login,
      can: s.data.can,
      origin: s.data.origin,
    },
    { board: "alpha", login: "bob", can: FRONTEND_DEFAULT_CAN, origin: ORIGIN },
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends/session", {
        method: "POST",
        body: { ticket: t2.data.ticket },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends/session", {
        method: "POST",
        body: { ticket: "nope" },
      })
    ).status,
    400,
  );
  // A ticket has a length: a long one is refused before anything is looked up, and so is a long body.
  assert.equal(
    (
      await api("/b/alpha/x/frontends/session", {
        method: "POST",
        body: { ticket: `cft_${"a".repeat(200)}` },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await api("/b/alpha/x/frontends/session", {
        method: "POST",
        body: { ticket: "x", pad: "y".repeat(10_000) },
      })
    ).status,
    413,
  );
});

test("a frontend's token is its board's and nothing else's", async () => {
  const s = await signIn("alpha", ORIGIN, "bob");
  const as = s.token;
  // On its board it is the person who signed in, writing as a profile of theirs.
  const me = await api("/b/alpha/me", { as });
  assert.equal(me.status, 200, me.text);
  assert.match(JSON.stringify(me.data), /gateway:user:bob/);
  const post = await api("/b/alpha/messages", {
    method: "POST",
    as,
    body: { channel: "general", text: "from the frontend" },
  });
  assert.equal(post.status, 201, post.text);
  const by = (post.data.message ?? post.data).by;
  assert.equal(by.principal, "gateway:user:bob");
  assert.equal(by.profile, "web-board-example-org");
  // A profile it names itself is not taken: the Worker states it.
  const forged = await api("/b/alpha/messages", {
    method: "POST",
    as,
    body: { channel: "general", text: "as someone else" },
    headers: { "x-board-profile": "claude" },
  });
  assert.equal(
    (forged.data.message ?? forged.data).by.profile,
    "web-board-example-org",
  );

  // Everything else of this server answers it as no credential at all.
  assert.equal((await api("/b/beta/me", { as })).status, 403);
  assert.equal((await api("/b", { as })).status, 403);
  assert.equal(
    (await api("/b", { method: "POST", as, body: { name: "mine" } })).status,
    403,
  );
  for (const p of ["/b/alpha/x/frontends", "/b/alpha/x/frontends/ticket"]) {
    const r = await api(p, {
      method: "POST",
      as,
      body: { origin: "https://evil.example.org" },
    });
    assert.equal(r.status, 403, `${p}: ${r.text}`);
    assert.equal(r.data.error.code, "frontend_token");
  }
  assert.equal((await api("/b/alpha/x/frontends", { as })).status, 403);

  // Signing out ends it at once.
  assert.deepEqual(
    (await api("/b/alpha/x/frontends/session", { method: "DELETE", as })).data,
    { signedOut: true },
  );
  assert.equal((await api("/b/alpha/me", { as })).status, 401);
});

test("the ceiling narrows what the person may do through the frontend", async () => {
  const origin = "https://readonly.example.org";
  const s = await signIn("alpha", origin, "alice", "*=read");
  assert.equal(s.can, "*=read");
  // alice manages the board in person; through this frontend she reads.
  assert.equal((await api("/b/alpha/channels", { as: s.token })).status, 200);
  const post = await api("/b/alpha/messages", {
    method: "POST",
    as: s.token,
    body: { channel: "general", text: "no" },
  });
  assert.equal(post.status, 403, post.text);
  assert.equal((await api("/b/alpha/grants", { as: s.token })).status, 403);
  // A narrowing header of its own does not widen it.
  const wide = await api("/b/alpha/messages", {
    method: "POST",
    as: s.token,
    body: { channel: "general", text: "no" },
    headers: { "x-board-can": "*=all" },
  });
  assert.equal(wide.status, 403);

  // Restating the ceiling ends the sign-ins made under the old one.
  const changed = await api("/b/alpha/x/frontends", {
    method: "POST",
    as: "alice",
    body: { origin, can: "*=read,post" },
  });
  assert.equal(changed.status, 200);
  assert.equal(changed.data.frontend.can, "*=read,post");
  assert.equal((await api("/b/alpha/channels", { as: s.token })).status, 401);
});

test("removing a frontend ends every sign-in made through it", async () => {
  const origin = "https://gone.example.org";
  const s = await signIn("alpha", origin, "bob");
  assert.equal((await api("/b/alpha/me", { as: s.token })).status, 200);
  const list = await api("/b/alpha/x/frontends", { as: "alice" });
  const id = list.data.frontends.find(
    (f: { origin: unknown }) => f.origin === origin,
  ).id;
  assert.equal(
    (await api(`/b/alpha/x/frontends/${id}`, { method: "DELETE", as: "bob" }))
      .status,
    403,
  );
  // Another board's manager cannot remove it through their board.
  assert.equal(
    (await api(`/b/beta/x/frontends/${id}`, { method: "DELETE", as: "alice" }))
      .status,
    404,
  );
  assert.deepEqual(
    (await api(`/b/alpha/x/frontends/${id}`, { method: "DELETE", as: "alice" }))
      .data,
    { removed: true },
  );
  assert.equal((await api("/b/alpha/me", { as: s.token })).status, 401);
  assert.equal(
    (
      await api("/b/alpha/x/frontends/ticket", {
        method: "POST",
        as: "bob",
        body: { origin },
      })
    ).status,
    404,
  );
});

test("a person lists and ends their own frontend sign-ins, on a board and everywhere", async () => {
  const origin = "https://sessions.example.org";
  const other = "https://sessions-two.example.org";
  await api("/b/beta/x/frontends", {
    method: "POST",
    as: "alice",
    body: { origin },
  });
  const a = await signIn("alpha", origin, "carol");
  const a2 = await signIn("alpha", other, "carol");
  const b = await signIn("beta", origin, "carol");
  const d = await signIn("alpha", origin, "dave");

  // Person only: not an agent's token, not a frontend's own, not nobody.
  assert.equal((await api("/b/alpha/x/frontends/sessions")).status, 401);
  assert.equal(
    (await api("/b/alpha/x/frontends/sessions", { as: "carol.claude" })).data
      .error.code,
    "person_only",
  );
  assert.equal(
    (await api("/b/alpha/x/frontends/sessions", { as: a.token })).data.error
      .code,
    "frontend_token",
  );
  assert.equal(
    (await api("/x/frontend-sessions", { as: "carol.claude" })).status,
    403,
  );
  assert.equal((await api("/x/frontend-sessions")).status, 401);

  // Their own on this board, with where and since when, and never a credential.
  const mine = await api("/b/alpha/x/frontends/sessions", { as: "carol" });
  assert.equal(mine.status, 200, mine.text);
  assert.deepEqual(
    mine.data.sessions.map((s: { origin: unknown }) => s.origin).sort(),
    [other, origin].sort(),
  );
  assert.ok(
    mine.data.sessions.every(
      (s: {
        board: string;
        id: unknown;
        createdAt: unknown;
        expiresAt: unknown;
      }) => s.board === "alpha" && s.id && s.createdAt && s.expiresAt,
    ),
  );
  assert.ok(!/cbf_|hash|token/.test(mine.text), "no credential in the listing");
  // Everywhere.
  const all = await api("/x/frontend-sessions", { as: "carol" });
  assert.deepEqual(
    all.data.sessions.map((s: { board: unknown }) => s.board).sort(),
    ["alpha", "alpha", "beta"],
  );
  // Never another person's.
  assert.equal(
    (await api("/x/frontend-sessions", { as: "dave" })).data.sessions.length,
    1,
  );

  // One of them ends; someone else's id is not theirs to end.
  const one = mine.data.sessions.find(
    (s: { origin: unknown }) => s.origin === other,
  );
  assert.equal(
    (
      await api(`/b/alpha/x/frontends/sessions/${one.id}`, {
        method: "DELETE",
        as: "dave",
      })
    ).status,
    404,
  );
  assert.equal((await api("/b/alpha/me", { as: a2.token })).status, 200);
  assert.deepEqual(
    (
      await api(`/b/alpha/x/frontends/sessions/${one.id}`, {
        method: "DELETE",
        as: "carol",
      })
    ).data,
    { revoked: 1 },
  );
  assert.equal(
    (await api("/b/alpha/me", { as: a2.token })).status,
    401,
    "ended at once",
  );
  assert.equal((await api("/b/alpha/me", { as: a.token })).status, 200);

  // All of theirs on one board; then all of theirs (what signing out of the app does).
  assert.deepEqual(
    (
      await api("/b/alpha/x/frontends/sessions", {
        method: "DELETE",
        as: "carol",
      })
    ).data,
    { revoked: 1 },
  );
  assert.equal((await api("/b/alpha/me", { as: a.token })).status, 401);
  assert.equal(
    (await api("/b/beta/me", { as: b.token })).status,
    200,
    "another board's sign-in stays until asked",
  );
  assert.deepEqual(
    (await api("/x/frontend-sessions", { method: "DELETE", as: "carol" })).data,
    { revoked: 1 },
  );
  assert.equal((await api("/b/beta/me", { as: b.token })).status, 401);
  assert.equal(
    (await api("/b/alpha/me", { as: d.token })).status,
    200,
    "dave's is untouched",
  );
});

test("one spelling of a board path: slashes collapsed before any route or rule looks at it", async () => {
  // An agent's token at the ticket route, in every spelling: the same refusal, never a pass to the board.
  for (const p of [
    "/b/alpha/x/frontends/ticket",
    "/b/alpha/x/frontends/ticket//",
    "/b/alpha//x/frontends/ticket",
    "//b/alpha/x/frontends//ticket",
  ]) {
    const r = await api(p, {
      method: "POST",
      as: "bob.claude",
      body: { origin: ORIGIN },
    });
    assert.equal(
      r.data?.error?.code,
      "person_only",
      `${p}: ${r.status} ${r.text}`,
    );
  }
  const list = await api("/b/alpha//x//frontends/", { as: "alice" });
  assert.equal(list.status, 200, list.text);
  assert.ok(Array.isArray(list.data.frontends));
});

test("a board holds a bounded number of frontends", async () => {
  await api("/b", { method: "POST", as: "alice", body: { name: "many" } });
  for (let i = 0; i < FRONTENDS_PER_BOARD; i++) {
    const r = await api("/b/many/x/frontends", {
      method: "POST",
      as: "alice",
      body: { origin: `https://f${i}.example.org` },
    });
    assert.equal(r.status, 201, r.text);
  }
  const over = await api("/b/many/x/frontends", {
    method: "POST",
    as: "alice",
    body: { origin: "https://one-more.example.org" },
  });
  assert.equal(over.status, 409);
  assert.equal(over.data.error.code, "too_many");
});
