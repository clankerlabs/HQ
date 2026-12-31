// src/workspace/login-secrets.ts: the sign-in codes an owner hands their agents, on a clock the test moves.
import test from "node:test";
import assert from "node:assert/strict";
import {
  LOGIN_MAX_HELD,
  LOGIN_READ_WINDOW_MS,
  LOGIN_SECRET_TTL_MS,
  LoginSecrets,
} from "../src/workspace/login-secrets.ts";

const store = () => {
  const clock = { t: 1_000 };
  return { s: new LoginSecrets(() => clock.t), clock };
};

test("a code is for the agent it was handed to, and for no other agent of the owner", () => {
  const { s } = store();
  s.put("alice", "pod", "77", "good#code");
  assert.equal(s.read("alice", "other", "77"), null);
  assert.equal(s.read("bob", "pod", "77"), null);
  assert.equal(s.read("alice", "pod", "76"), null, "another ask");
  assert.equal(s.read("alice", "pod", "77"), "good#code");
});

test("a colon in a label or an ask never makes two agents one key", () => {
  const { s } = store();
  s.put("alice", "a:b", "c", "first");
  assert.equal(s.read("alice", "a", "b:c"), null);
  assert.equal(s.read("alice", "a:b", "c"), "first");
});

test("there is no code for an owner as a whole: every code is held for one agent, and a read names it", () => {
  const { s } = store();
  assert.throws(() => s.put("alice", "", "79", "c"), /one agent/);
  assert.throws(() => s.read("alice", "", "79"), /one agent/);
});

test("two agents of one owner mid sign-in at once: each code is read by its own agent only", () => {
  const { s } = store();
  s.put("alice", "pod-claude", "10", "claude#code");
  s.put("alice", "pod-codex", "11", "codex#code");
  assert.equal(
    s.read("alice", "pod-codex", "10"),
    null,
    "Codex does not read Claude's ask",
  );
  assert.equal(s.read("alice", "pod-claude", "11"), null, "nor Claude Codex's");
  assert.equal(s.read("alice", "pod-claude", "10"), "claude#code");
  assert.equal(s.read("alice", "pod-codex", "11"), "codex#code");
  assert.equal(s.consume("alice", "pod-claude", "10"), true);
  assert.equal(
    s.read("alice", "pod-codex", "11"),
    "codex#code",
    "one agent being done leaves the other's code",
  );
  // The same ask id handed twice under two agents (the app's path lists every agent of that profile) stays apart.
  s.put("alice", "pod-claude", "12", "one");
  s.put("alice", "pod-codex", "12", "two");
  assert.equal(s.read("alice", "pod-claude", "12"), "one");
  assert.equal(s.read("alice", "pod-codex", "12"), "two");
});

test("reading is not burning: it answers again inside the window, then it is gone", () => {
  const { s, clock } = store();
  s.put("alice", "pod", "1", "c");
  assert.equal(s.read("alice", "pod", "1"), "c");
  clock.t += LOGIN_READ_WINDOW_MS - 1;
  assert.equal(
    s.read("alice", "pod", "1"),
    "c",
    "the first answer may have been lost",
  );
  clock.t += 2;
  assert.equal(s.read("alice", "pod", "1"), null);
});

test("a code nobody reads is forgotten after its time, and the agent can say it is done with it", () => {
  const { s, clock } = store();
  s.put("alice", "pod", "2", "c");
  clock.t += LOGIN_SECRET_TTL_MS + 1;
  assert.equal(s.read("alice", "pod", "2"), null);
  s.put("alice", "pod", "3", "c");
  assert.equal(s.consume("alice", "pod", "3"), true);
  assert.equal(s.read("alice", "pod", "3"), null);
  assert.equal(
    s.consume("alice", "pod", "3"),
    false,
    "nothing left to consume",
  );
});

test("the store is bounded: past the cap the oldest code goes, never the newest", () => {
  const { s, clock } = store();
  for (let i = 0; i < LOGIN_MAX_HELD + 5; i++) {
    clock.t += 1;
    s.put("alice", `a${i}`, "ask", `secret-${i}`);
  }
  assert.equal(s.size, LOGIN_MAX_HELD);
  assert.equal(s.read("alice", "a0", "ask"), null, "the oldest was evicted");
  assert.equal(
    s.read("alice", `a${LOGIN_MAX_HELD + 4}`, "ask"),
    `secret-${LOGIN_MAX_HELD + 4}`,
    "the newest is kept",
  );
  // A code put again for the same agent and ask replaces itself and does not grow the store.
  s.put("alice", `a${LOGIN_MAX_HELD + 4}`, "ask", "again");
  assert.equal(s.size, LOGIN_MAX_HELD);
});
