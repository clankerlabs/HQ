// src/push/news.ts: what is worth an alert on a phone, for whom, and in which words.
import test from "node:test";
import assert from "node:assert/strict";
import {
  LONG_RUN_MS,
  labelledNews,
  newsPath,
  postedNews,
} from "../src/push/news.ts";

const ada = {
  principal: "gateway:user:ada",
  actor: "gateway:user:ada",
  profile: null,
};
const pod = {
  principal: "gateway:user:ada",
  actor: "gateway:user:ada+pod",
  profile: "pod",
};
const page = {
  principal: "gateway:user:ada",
  actor: "gateway:user:ada+web-x",
  profile: "web-x",
};
const m = (over: Record<string, unknown>) => ({
  id: "9",
  root: "7",
  channel: "team",
  text: "hello",
  labels: {},
  by: ada,
  name: "ada",
  ...over,
});

test("an agent that asks tells its owner, in words that quote nothing", () => {
  const [n, ...rest] = postedNews(
    m({
      by: pod,
      labels: { ask: "permission" },
      text: "may I run rm -rf secrets?",
    }),
  );
  assert.equal(rest.length, 0);
  assert.deepEqual(
    { login: n!.login, kind: n!.kind, root: n!.root },
    { login: "ada", kind: "ask", root: "7" },
  );
  assert.ok(!`${n!.title} ${n!.body}`.includes("secrets"));
  assert.equal(
    postedNews(m({ by: pod, labels: { ask: "login" } }))[0]!.kind,
    "login",
  );
  assert.deepEqual(
    postedNews(m({ by: pod, labels: { ask: "permission", answer: "allow" } })),
    [],
    "answered already",
  );
  assert.deepEqual(
    postedNews(m({ by: ada, labels: { ask: "permission" } })),
    [],
    "a person's message is no agent's question",
  );
});

test("a run tells when it failed, and when it finished after a while; a short one was watched", () => {
  const run = (startedAt: number) => ({
    ...m({ by: pod, labels: { run: "running" } }),
    startedAt,
  });
  assert.equal(labelledNews(run(0), { run: "failed" }, 5)[0]!.kind, "failed");
  assert.equal(
    labelledNews(run(0), { run: "done" }, LONG_RUN_MS)[0]!.kind,
    "done",
  );
  assert.deepEqual(labelledNews(run(0), { run: "done" }, LONG_RUN_MS - 1), []);
  assert.deepEqual(
    labelledNews(run(0), { run: "canceled" }, LONG_RUN_MS),
    [],
    "stopped by a person",
  );
  assert.deepEqual(
    labelledNews(run(0), { "run.reason": "x" }, LONG_RUN_MS),
    [],
  );
  assert.deepEqual(
    labelledNews({ ...m({}), startedAt: 0 }, { run: "failed" }, 5),
    [],
    "not a run",
  );
  assert.deepEqual(
    postedNews(
      m({ by: pod, labels: { run: "running" }, text: "@bob working" }),
    ),
    [],
    "a run's own card names nobody",
  );
});

test("a mention tells each person once, never its own writer, and never an agent", () => {
  const to = (over: {
    text: string;
    by?: { principal: string; actor: string; profile: string };
  }) => postedNews(m(over)).map((n) => n.login);
  assert.deepEqual(to({ text: "@bob and @Bob and @[gateway:user:cy]: look" }), [
    "bob",
    "cy",
  ]);
  assert.deepEqual(to({ text: "@ada note to self" }), []);
  assert.deepEqual(to({ text: "@ada from my own page", by: page }), []);
  assert.deepEqual(
    to({ text: "@ada please review", by: pod }),
    ["ada"],
    "my agent writes to me",
  );
  assert.deepEqual(to({ text: "@bob/pod run it, `@cy` is code" }), []);
  const [n] = postedNews(
    m({ text: "\n@[gateway:user:bob] look\nsecond line", name: "ada" }),
  );
  assert.deepEqual([n!.title, n!.body], ["ada in #team", "@bob look"]);
});

test("news opens the thread it is about", () => {
  assert.equal(
    newsPath("e2e", { channel: "agents/ada/pod", root: "7" }),
    "/boards/e2e/c/agents/ada/pod?thread=7",
  );
});
