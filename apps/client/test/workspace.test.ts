import test from "node:test";
import assert from "node:assert/strict";

import * as V from "../src/team/workspace.ts";

const NOW = 1_700_000_000_000;
const STATE = {
  repos: [
    {
      name: "ce",
      url: "https://github.com/o/ce",
      branch: "develop",
      head: "aaaaaaaa11",
      head_by: "ada.pod",
      head_at: NOW - 120_000,
    },
    { name: "cn", url: "https://github.com/o/cn", branch: "main", head: null },
  ],
  agents: [
    {
      id: "bob.pod",
      online: false,
      last_seen: NOW - 3_600_000,
      info: {},
      repos: { ce: { head: "aaaaaaaa11", dirty: false, status: "idle" } },
    },
    {
      id: "ada.pod",
      online: true,
      last_seen: NOW,
      info: { task: "fix login", host: "dev-ada" },
      repos: {
        ce: {
          head: "bbbbbbbb22",
          dirty: true,
          status: "editing",
          branch: "develop",
        },
      },
    },
    { id: "ada", online: false, last_seen: NOW - 60_000, info: {}, repos: {} },
  ],
};

test("logins and labels come from the agent id", () => {
  assert.equal(V.loginOf("ada.pod-ce"), "ada");
  assert.equal(V.labelOf("ada.pod-ce"), "pod-ce");
  assert.equal(V.labelOf("ada"), null);
});

test("times read as people say them", () => {
  assert.equal(V.ago(NOW, NOW - 10_000), "just now");
  assert.equal(V.ago(NOW, NOW - 120_000), "2m ago");
  assert.equal(V.ago(NOW, NOW - 7_200_000), "2h ago");
  assert.equal(V.ago(NOW, null), "");
  assert.equal(V.until(NOW, NOW + 600_000), "in 10m");
  assert.equal(V.until(NOW, NOW - 1), "now");
});

test("a repository carries its head and its agents, online first, behind and dirty marked", () => {
  const [ce, cn] = V.reposOf(STATE);
  assert.ok(ce && cn, "both repositories are listed");
  assert.equal(ce.headShort, "aaaaaaa");
  assert.equal(ce.headBy, "ada.pod");
  assert.equal(Reflect.get(ce, "claims"), undefined, "path claims are gone");
  assert.deepEqual(
    ce.agents.map((a) => [a.id, a.online, a.behind, a.dirty]),
    [
      ["ada.pod", true, true, true],
      ["bob.pod", false, false, false],
    ],
  );
  assert.deepEqual(cn.agents, []);
  assert.equal(cn.head, null);
  assert.deepEqual(V.reposOf(null), []);
});

test("boardPath: the one spelling of a board, a channel, a thread, the inbox and search; never the API prefix", () => {
  assert.equal(V.boardPath("e2e"), "/boards/e2e");
  assert.equal(V.boardPath("e2e", { channel: "team" }), "/boards/e2e/c/team");
  assert.equal(
    V.boardPath("e2e", { channel: "agents/ada/pod", thread: "12" }),
    "/boards/e2e/c/agents/ada/pod?thread=12",
  );
  assert.equal(
    V.boardPath("e2e", { channel: "team", thread: "m/2" }),
    "/boards/e2e/c/team?thread=m%2F2",
  );
  assert.equal(V.boardPath("e2e", { page: "inbox" }), "/boards/e2e/inbox");
  assert.equal(
    V.boardPath("e2e", { page: "search", q: "run the tests" }),
    "/boards/e2e/search?q=run%20the%20tests",
  );
  assert.equal(V.boardPath("e2e", { page: "tasks" }), "/boards/e2e/tasks");
  assert.equal(
    V.boardPath("e2e", { page: "access", of: "ops/deploys" }),
    "/boards/e2e/access?of=ops%2Fdeploys",
  );
  assert.deepEqual(V.parseBoardPath("/boards/e2e/access"), {
    board: "e2e",
    channel: null,
    page: "access",
  });
  assert.deepEqual(V.parseBoardPath("/boards/e2e/tasks"), {
    board: "e2e",
    channel: null,
    page: "tasks",
  });
  for (const p of [
    V.boardPath("b"),
    V.boardPath("b", { channel: "b/x" }),
    V.boardPath("b", { page: "inbox" }),
  ])
    assert.ok(!p.startsWith("/b/"), p);
});

test("parseBoardPath reads an address back; anything else is not a board's page", () => {
  assert.deepEqual(V.parseBoardPath("/boards/e2e"), {
    board: "e2e",
    channel: null,
    page: null,
  });
  assert.deepEqual(V.parseBoardPath("/boards/e2e/"), {
    board: "e2e",
    channel: null,
    page: null,
  });
  assert.deepEqual(V.parseBoardPath("/boards/e2e/c/agents/ada/pod"), {
    board: "e2e",
    channel: "agents/ada/pod",
    page: null,
  });
  assert.deepEqual(V.parseBoardPath("/boards/e2e/inbox"), {
    board: "e2e",
    channel: null,
    page: "inbox",
  });
  assert.deepEqual(V.parseBoardPath("/boards/e2e/search"), {
    board: "e2e",
    channel: null,
    page: "search",
  });
  assert.equal(V.parseBoardPath("/pod"), null);
  assert.equal(V.parseBoardPath("/b/e2e/messages"), null);
  assert.equal(V.parseBoardPath("/boards/%E0%A4%A"), null);
});

test("names as people type them: a channel path, a board name", () => {
  assert.equal(V.channelPathOf("#Team"), "team");
  assert.equal(V.channelPathOf("ops/deploys"), "ops/deploys");
  assert.equal(V.channelPathOf("release notes"), "release-notes");
  assert.equal(V.channelPathOf("bad..name"), null);
  assert.equal(V.channelPathOf(""), null);
  assert.equal(V.boardNameOf("Design Lab"), "design-lab");
  assert.equal(V.boardNameOf("under_score"), null);
  assert.equal(V.boardNameOf(""), null);
});

test("ms: a message's ISO time or a number", () => {
  assert.equal(
    V.ms("2026-11-25T10:00:00.000Z"),
    Date.parse("2026-11-25T10:00:00.000Z"),
  );
  assert.equal(V.ms(5), 5);
  assert.equal(V.ms(null), 0);
  assert.equal(V.ms("nonsense"), 0);
});
