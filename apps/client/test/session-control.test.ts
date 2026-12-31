// test/session-control.test.ts -- the session as the app lives it,
// against a fake who-am-I and a fake sign-out: the end of a session is learned when the
// person comes back to the tab (not at the next feed 401), it leaves the screen where it is,
// and signing out says so honestly when the cookie could not be cleared.

import test from "node:test";
import assert from "node:assert/strict";

import { createSession } from "../src/session/session-control.ts";
import { deferred } from "../../../packages/common/src/testing/index.ts";

const refusal = (status: number) =>
  Object.assign(new Error(`HTTP ${status}`), { status });
const ME = { login: "ada" };

function make(
  over: {
    whoami?: () => Promise<{ login: string }>;
    logout?: () => Promise<unknown>;
  } = {},
) {
  const calls = { whoami: 0, logout: 0 };
  let clock = 1_000_000;
  const answers = {
    whoami: async () => ME,
    logout: async (): Promise<unknown> => ({ ok: true }),
    ...over,
  };
  const s = createSession({
    whoami: () => {
      calls.whoami += 1;
      return answers.whoami();
    },
    logout: () => {
      calls.logout += 1;
      return answers.logout();
    },
    now: () => clock,
    logoutTimeoutMs: 30,
    recheckMs: 10_000,
    onChange: () => {},
  });
  return { s, calls, answers, advance: (ms: number) => (clock += ms) };
}

test("the first answer: signed in with who, signed out on a 401, failed on a server that is down or refuses", async () => {
  const a = make();
  assert.equal(a.s.snapshot().state, "unknown");
  await a.s.check();
  assert.deepEqual(
    { state: a.s.snapshot().state, me: a.s.snapshot().me },
    { state: "signed_in", me: ME },
  );

  const b = make({
    whoami: async () => {
      throw refusal(401);
    },
  });
  await b.s.check();
  assert.equal(b.s.snapshot().state, "signed_out");

  const c = make({
    whoami: async () => {
      throw refusal(503);
    },
  });
  await c.s.check();
  assert.equal(c.s.snapshot().state, "failed");
  assert.equal(c.s.snapshot().denied, false);

  const d = make({
    whoami: async () => {
      throw refusal(403);
    },
  });
  await d.s.check();
  assert.equal(d.s.snapshot().state, "failed");
  assert.equal(d.s.snapshot().denied, true);
});

test("a 401 on a live session is an expiry, not a wipe: the app stays, with who it was", async () => {
  const t = make();
  await t.s.check();
  t.s.unauthorized(); // the live feed (or any call) came back 401
  const snap = t.s.snapshot();
  assert.equal(snap.state, "expired");
  assert.deepEqual(snap.me, ME, "the screen still knows whose it is");
});

test("coming back to the tab re-checks, so an expiry is learned in seconds", async () => {
  const t = make();
  await t.s.check();
  t.advance(60_000);
  t.answers.whoami = async () => {
    throw refusal(401);
  };
  await t.s.check(); // the tab regained focus
  assert.equal(t.s.snapshot().state, "expired");
});

test("a re-check is not made again within its interval, nor twice at once", async () => {
  const t = make();
  await t.s.check();
  assert.equal(t.calls.whoami, 1);
  await t.s.check();
  assert.equal(t.calls.whoami, 1, "the answer is fresh");
  t.advance(11_000);
  const [x, y] = [t.s.check(), t.s.check()];
  await Promise.all([x, y]);
  assert.equal(t.calls.whoami, 2, "one in flight serves both");
  await t.s.check({ force: true });
  assert.equal(t.calls.whoami, 3, "forced, when it matters");
});

test("a re-check that cannot reach the server is no verdict: a live session stays live", async () => {
  const t = make();
  await t.s.check();
  t.advance(60_000);
  t.answers.whoami = async () => {
    throw Object.assign(new Error("offline"), { status: 0 });
  };
  await t.s.check();
  assert.equal(t.s.snapshot().state, "signed_in");
  t.answers.whoami = async () => {
    throw refusal(500);
  };
  t.advance(60_000);
  await t.s.check();
  assert.equal(t.s.snapshot().state, "signed_in");
});

test("an expired session that signed in again elsewhere is live again on the next check", async () => {
  const t = make();
  await t.s.check();
  t.s.unauthorized();
  t.advance(60_000);
  await t.s.check();
  assert.equal(t.s.snapshot().state, "signed_in");
});

test("before a long action: fresh enough is not asked again, stale is, and an ended session says no", async () => {
  const t = make();
  await t.s.check();
  assert.equal(await t.s.ensure({ maxAgeMs: 30_000 }), true);
  assert.equal(t.calls.whoami, 1);
  t.advance(31_000);
  assert.equal(await t.s.ensure({ maxAgeMs: 30_000 }), true);
  assert.equal(t.calls.whoami, 2);
  t.advance(31_000);
  t.answers.whoami = async () => {
    throw refusal(401);
  };
  assert.equal(await t.s.ensure({ maxAgeMs: 30_000 }), false);
  assert.equal(t.s.snapshot().state, "expired");
  t.answers.whoami = async () => {
    throw Object.assign(new Error("offline"), { status: 0 });
  };
  t.advance(31_000);
  const live = make({ whoami: async () => ME });
  await live.s.check();
  live.advance(31_000);
  live.answers.whoami = async () => {
    throw Object.assign(new Error("offline"), { status: 0 });
  };
  assert.equal(
    await live.s.ensure({ maxAgeMs: 30_000 }),
    true,
    "offline is not a reason to refuse",
  );
});

test("signing out waits for the cookie to be cleared, then the person goes to the sign-in screen", async () => {
  const t = make();
  await t.s.check();
  const done = t.s.signOut();
  assert.equal(t.s.snapshot().state, "signing_out");
  assert.equal(await done, "signed_out");
  assert.equal(t.s.snapshot().state, "signed_out");
  assert.equal(t.calls.logout, 1);
});

test("signing out offline says so and leaves the person signed in: it does not redirect on a swallowed error", async () => {
  const t = make({
    logout: async () => {
      throw Object.assign(new Error("offline"), { status: 0 });
    },
  });
  await t.s.check();
  assert.equal(await t.s.signOut(), "failed");
  const snap = t.s.snapshot();
  assert.equal(snap.state, "signed_in");
  assert.equal(snap.signOutError, "offline");
  // and they may try again
  t.answers.logout = async () => ({ ok: true });
  assert.equal(await t.s.signOut(), "signed_out");
  assert.equal(t.s.snapshot().signOutError, null);
});

test("a sign-out that hangs is given up on, with its own word, after the timeout", async () => {
  const t = make({ logout: () => new Promise(() => {}) });
  await t.s.check();
  assert.equal(await t.s.signOut(), "failed");
  assert.equal(t.s.snapshot().signOutError, "timeout");
  assert.equal(t.s.snapshot().state, "signed_in");
});

test("a sign-out that is answered 401 is done: the token was already gone", async () => {
  const t = make({
    logout: async () => {
      throw refusal(401);
    },
  });
  await t.s.check();
  assert.equal(await t.s.signOut(), "signed_out");
});

test("a second tap on Sign out is the same sign-out, not a second request", async () => {
  const gate = deferred<unknown>();
  const t = make({ logout: () => gate.promise });
  await t.s.check();
  const a = t.s.signOut();
  const b = t.s.signOut();
  assert.equal(t.calls.logout, 1);
  gate.resolve({ ok: true });
  assert.deepEqual(await Promise.all([a, b]), ["signed_out", "signed_out"]);
});

test("an expired session that cannot sign out stays expired", async () => {
  const t = make({
    logout: async () => {
      throw Object.assign(new Error("offline"), { status: 0 });
    },
  });
  await t.s.check();
  t.s.unauthorized();
  assert.equal(await t.s.signOut(), "failed");
  assert.equal(t.s.snapshot().state, "expired");
});

test("while signing out, a 401 of the very token being cleared changes nothing", async () => {
  const gate = deferred<unknown>();
  const t = make({ logout: () => gate.promise });
  await t.s.check();
  const out = t.s.signOut();
  t.s.unauthorized();
  assert.equal(t.s.snapshot().state, "signing_out");
  gate.resolve({ ok: true });
  assert.equal(await out, "signed_out");
});

test("retry from a failed first answer asks again", async () => {
  let up = false;
  const t = make({
    whoami: async () => {
      if (!up) throw refusal(503);
      return ME;
    },
  });
  await t.s.check();
  assert.equal(t.s.snapshot().state, "failed");
  up = true;
  await t.s.retry();
  assert.equal(t.s.snapshot().state, "signed_in");
});
