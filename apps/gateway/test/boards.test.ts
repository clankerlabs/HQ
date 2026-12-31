// Boards (`/b`): the Worker's identity part and the board objects it serves them from, on real
// workerd. What the board itself does is the upstream package's and is checked by its
// own suite (board-conformance.test.ts); this file checks what is OURS: who a caller
// is to a board, who may make one, that boards are separate, that nothing but the
// Worker reaches an object, and that a restart loses nothing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { Json } from "@clankerlabs/common/testing";
import { sleep, waitFor } from "@clankerlabs/common/testing";
import { testServer, fakeGithub } from "./helpers.ts";
import { BOARD_NAME_RE } from "../src/board/registry.ts";
import { MEMBER_CAN } from "../src/board/object.ts";
import { readCaller, CALLER_HEADER } from "../src/board/caller.ts";
import { profileOf, splitAgent } from "../src/board/caller.ts";
import { objectFiles } from "./kit.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

async function call(
  url: string,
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
  const r = await fetch(url + p, {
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
const api = (p?: string, o?: object) => call(srv.url, p!, o);

test("a board is made by a person, once, and listed", async () => {
  assert.deepEqual((await api("/b", { as: "alice" })).data, { boards: [] });
  const made = await api("/b", {
    method: "POST",
    as: "alice",
    body: { name: "alpha" },
  });
  assert.equal(made.status, 201);
  assert.equal(made.data.created, true);
  assert.deepEqual(
    {
      name: made.data.board.name,
      url: made.data.board.url,
      creator: made.data.board.creator,
    },
    { name: "alpha", url: `${srv.url}/b/alpha`, creator: "alice" },
  );
  // The same name again, by anyone, makes nothing and changes nothing.
  const again = await api("/b", {
    method: "POST",
    as: "bob",
    body: { name: "alpha" },
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.created, false);
  assert.equal(again.data.board.creator, "alice");
  assert.deepEqual(
    (await api("/b", { as: "bob" })).data.boards.map(
      (b: { name: unknown }) => b.name,
    ),
    ["alpha"],
  );
});

test("who may make a board, and what it may be called", async () => {
  assert.equal((await api("/b")).status, 401);
  assert.equal(
    (await api("/b", { method: "POST", body: { name: "anon" } })).status,
    401,
  );
  const agent = await api("/b", {
    method: "POST",
    as: "alice.claude",
    body: { name: "by-agent" },
  });
  assert.equal(agent.status, 403);
  assert.equal(agent.data.error.code, "person_only");
  for (const name of [
    "Bad Name",
    "-lead",
    "",
    "a".repeat(64),
    "local",
    "x",
    "new",
  ]) {
    const r = await api("/b", { method: "POST", as: "alice", body: { name } });
    assert.equal(r.status, 400, name);
    assert.equal(r.data.error.code, "invalid_board_name");
  }
  assert.equal(
    (await api("/b", { method: "DELETE", as: "alice" })).status,
    405,
  );
  assert.ok(BOARD_NAME_RE.test("team-2") && !BOARD_NAME_RE.test("Team"));
});

test("a caller is their login; an agent is a profile of its owner, forced", async () => {
  const alice = (await api("/b/alpha/me", { as: "alice" })).data;
  assert.equal(alice.principal, "gateway:user:alice");
  assert.equal(alice.kind, "person");
  assert.equal(alice.handle, "alice");
  // The creator may do everything; everyone else gets the member set, and not `manage`.
  assert.ok(alice.can["*"].includes("manage"));
  const bob = (await api("/b/alpha/me", { as: "bob" })).data;
  assert.deepEqual(bob.can, { "*": [...MEMBER_CAN] });
  // A login's case never makes a second person.
  assert.equal(
    (await api("/b/alpha/me", { as: "ALICE" })).data.principal,
    "gateway:user:alice",
  );

  const agent = (await api("/b/alpha/me", { as: "alice.code_review" })).data;
  assert.equal(agent.principal, "gateway:user:alice");
  assert.equal(agent.profile, "code-review");
  assert.equal(agent.actor, "gateway:user:alice+code-review");
  assert.equal(agent.kind, "agent");
  // An agent's token cannot drop its profile or take another agent's.
  const lied = (
    await api("/b/alpha/me", {
      as: "alice.code_review",
      headers: { "x-board-profile": "other" },
    })
  ).data;
  assert.equal(lied.profile, "code-review");
  // A person may write as any profile of theirs, as the protocol has it.
  assert.equal(
    (
      await api("/b/alpha/me", {
        as: "alice",
        headers: { "x-board-profile": "fixer" },
      })
    ).data.profile,
    "fixer",
  );

  assert.equal(profileOf("code_review"), "code-review");
  assert.equal(profileOf("2nd"), "a2nd");
  assert.equal(profileOf("x".repeat(64)).length, 32);
  assert.deepEqual(splitAgent("alice.a.b"), { login: "alice", label: "a.b" });
});

test("no token, a bad name and a client's own identity headers get nowhere", async () => {
  const none = await api("/b/alpha/me");
  assert.equal(none.status, 401);
  // What takes no token still answers: the protocol's discovery and its route description.
  const discovery = await api("/b/alpha");
  assert.equal(discovery.status, 200);
  assert.equal(discovery.data.url, `${srv.url}/b/alpha`);
  assert.equal(discovery.data.audience, `${srv.url}/b/alpha`);
  assert.equal((await api("/b/alpha/openapi.json")).status, 200);
  // The Worker's own headers, sent by a client, are dropped before an object reads them.
  const forged = Buffer.from(JSON.stringify({ login: "alice" })).toString(
    "base64url",
  );
  assert.equal(
    (await api("/b/alpha/me", { headers: { [CALLER_HEADER]: forged } })).status,
    401,
  );
  assert.equal(
    (
      await api("/b/alpha/me", {
        headers: {
          [CALLER_HEADER]: forged,
          "x-gateway-board": "alpha",
          "x-gateway-origin": srv.url,
        },
      })
    ).status,
    401,
  );
  const missing = await api("/b/nope/me", { as: "alice" });
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error.code, "no_board");
  assert.equal((await api("/b/Alpha/me", { as: "alice" })).status, 404);
  // A name that is not a login is nobody.
  assert.equal((await api("/b/alpha/me", { as: "not a login" })).status, 401);
  assert.equal(readCaller(new Headers({ [CALLER_HEADER]: "not-json" })), null);
  assert.equal(
    readCaller(
      new Headers({
        [CALLER_HEADER]: Buffer.from('{"login":"../x"}').toString("base64url"),
      }),
    ),
    null,
  );
});

test("two boards hold separate messages, grants and people", async () => {
  await api("/b", { method: "POST", as: "bob", body: { name: "beta" } });
  const posted = await api("/b/alpha/messages", {
    method: "POST",
    as: "bob",
    body: { channel: "dev", text: "only on alpha" },
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.data.message.by.actor, "gateway:user:bob");
  const onAlpha = await api("/b/alpha/messages?channel=dev", { as: "alice" });
  assert.deepEqual(
    onAlpha.data.messages.map((m: { text: unknown }) => m.text),
    ["only on alpha"],
  );
  assert.deepEqual(
    (await api("/b/beta/channels", { as: "alice" })).data.channels,
    [],
  );
  // bob made beta, so he manages it; on alpha he is a member and cannot change who gets in.
  assert.ok(
    (await api("/b/beta/me", { as: "bob" })).data.can["*"].includes("manage"),
  );
  const lock = { principals: [{ kind: "everyone" }], can: { "*": [] } };
  assert.equal(
    (await api("/b/alpha/grants", { method: "POST", as: "bob", body: lock }))
      .status,
    403,
  );
  // An agent posts as itself, attributed to its owner.
  const byAgent = await api("/b/alpha/messages", {
    method: "POST",
    as: "alice.claude",
    body: { channel: "dev", text: "from an agent" },
  });
  assert.equal(byAgent.data.message.by.actor, "gateway:user:alice+claude");
  assert.equal(byAgent.data.message.by.principal, "gateway:user:alice");
});

test("a search text of any length the protocol takes finds its thread, in workerd's own SQL", async () => {
  // A Durable Object's SQL caps a LIKE pattern at 50 bytes; a search text may be 200 characters.
  await api("/b", { method: "POST", as: "alice", body: { name: "searching" } });
  const text = `Needle ${"a long sentence about the weather, with 50% chance of rain_and more ".repeat(2)}END`;
  assert.ok(text.length > 100 && text.length <= 200);
  assert.equal(
    (
      await api("/b/searching/messages", {
        method: "POST",
        as: "alice",
        body: { channel: "dev", text },
      })
    ).status,
    201,
  );
  const found = await api(
    `/b/searching/threads?text=${encodeURIComponent(text.toUpperCase())}`,
    { as: "alice" },
  );
  assert.equal(found.status, 200, found.text);
  assert.equal(found.data.threads.length, 1);
  const part = await api(
    `/b/searching/threads?text=${encodeURIComponent("50% chance of rain_and")}`,
    { as: "alice" },
  );
  assert.equal(part.data.threads.length, 1);
  // `%` and `_` are themselves, never wildcards.
  const wild = await api(
    `/b/searching/threads?text=${encodeURIComponent("50_ chance")}`,
    { as: "alice" },
  );
  assert.equal(wild.data.threads.length, 0);
});

test("the live feed reaches a reader through the Worker", async () => {
  const feed = await fetch(`${srv.url}/b/alpha/events?wait=10`, {
    headers: { authorization: "Bearer alice", accept: "text/event-stream" },
  });
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = feed.body!.getReader();
  let seen = "";
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      seen += new TextDecoder().decode(value);
      if (seen.includes("live from the feed")) return;
    }
  })();
  await sleep(200);
  await api("/b/alpha/messages", {
    method: "POST",
    as: "bob",
    body: { channel: "dev", text: "live from the feed" },
  });
  await Promise.race([reading, sleep(8000)]);
  await reader.cancel().catch(() => {});
  assert.match(seen, /live from the feed/);
});

test("only the Worker reaches the objects: no socket, no second credential, no way in through a board's URL", async () => {
  // The rendered config opens the Worker's own socket and nothing else for the boards: no service
  // outside workerd, no Unix socket, no key binding.
  const rendered = readFileSync(
    path.join(srv.dataDir, "workerd.capnp"),
    "utf8",
  );
  assert.deepEqual(
    [...rendered.matchAll(/\(name = "([^"]+)", address = /g)].map((m) => m[1]),
    ["http"],
  );
  assert.doesNotMatch(rendered, /unix:|external = |BOARD_KEY/);
  assert.match(
    rendered,
    /name = "BOARD", durableObjectNamespace = "BoardObject"/,
  );
  assert.match(
    rendered,
    /name = "BOARD_REGISTRY", durableObjectNamespace = "BoardRegistry"/,
  );
  // An object's own host routes are not routes of a board: asked for through a board's URL, or at
  // the root, they answer as any path the board does not have, and set nothing up.
  for (const [method, p] of [
    ["POST", "/b/alpha/_host/setup"],
    ["GET", "/b/alpha/_host/health"],
    ["POST", "/_host/setup"],
    ["GET", "/_host/health"],
    ["POST", "/boards"],
    ["GET", "/boards/alpha"],
  ]) {
    const r = await api(p, {
      method,
      as: "alice",
      body:
        method === "POST" ? { creator: "mallory", name: "sneaky" } : undefined,
    });
    assert.ok(
      r.status === 404 || r.status === 403,
      `${method} ${p} answered ${r.status}`,
    );
    assert.notEqual(r.data?.status, "ready", `${method} ${p}`);
  }
  assert.ok(
    !(await api("/b", { as: "alice" })).data.boards.some(
      (b: { name: string }) => b.name === "sneaky",
    ),
  );
  // Who is who on a board is the Worker's word: a client's own claim about the board or the
  // gateway's address changes neither which board answers nor the URL it gives.
  const lied = await api("/b/beta/me", {
    as: "bob",
    headers: {
      "x-gateway-board": "alpha",
      "x-gateway-origin": "https://evil.example",
    },
  });
  assert.equal(lied.data.principal, "gateway:user:bob");
  assert.ok(
    lied.data.can["*"].includes("manage"),
    "beta's creator, not alpha's member",
  );
  assert.equal(
    (
      await api("/b/alpha", {
        headers: {
          "x-gateway-origin": "https://evil.example",
          "x-gateway-origin-pinned": "1",
        },
      })
    ).data.url,
    `${srv.url}/b/alpha`,
  );
});

test("a board nobody made brings no object into being", async () => {
  const before = objectFiles(srv.dataDir, "clankbase-board").length;
  assert.ok(before >= 2, "alpha and beta have theirs");
  for (const name of ["ghost-1", "ghost-2", "ghost-3"]) {
    assert.equal((await api(`/b/${name}/me`, { as: "alice" })).status, 404);
    assert.equal(
      (
        await api(`/b/${name}/messages`, {
          method: "POST",
          as: "alice",
          body: { channel: "dev", text: "x" },
        })
      ).status,
      404,
    );
    assert.equal((await api(`/b/${name}`)).status, 404);
    assert.equal(
      (await api(`/b/${name}/x/frontends`, { as: "alice" })).status,
      404,
    );
  }
  assert.equal(objectFiles(srv.dataDir, "clankbase-board").length, before);
});

test("the list of boards is the registry object's, and a board's data is in its own object", async () => {
  assert.equal(objectFiles(srv.dataDir, "clankbase-board-registry").length, 1);
  const names = (await api("/b", { as: "alice" })).data.boards.map(
    (b: { name: unknown }) => b.name,
  );
  assert.ok(names.includes("alpha") && names.includes("beta"));
  // One database per board: the board's own, never shared with another.
  assert.equal(
    objectFiles(srv.dataDir, "clankbase-board").length,
    names.length,
  );
});

test("the board that exists from the first start belongs to nobody: everyone uses it, and only the named managers change who may", async () => {
  const s = await testServer({
    github: {
      GATEWAY_DEFAULT_WORKSPACE: "Team-Space",
      GATEWAY_DEFAULT_MANAGERS: "Dave",
    },
  });
  try {
    const listed = (await call(s.url, "/b", { as: "dave" })).data.boards;
    assert.deepEqual(
      listed.map((b: { name: unknown; creator: unknown; url: unknown }) => [
        b.name,
        b.creator,
        b.url,
      ]),
      [["team-space", null, `${s.url}/b/team-space`]],
    );
    assert.ok(
      (await call(s.url, "/b/team-space/me", { as: "dave" })).data.can[
        "*"
      ].includes("manage"),
      "the named manager manages it",
    );
    assert.deepEqual(
      (await call(s.url, "/b/team-space/me", { as: "erin" })).data.can["*"],
      [...MEMBER_CAN],
      "everyone else has the member set",
    );
    // A member cannot change the grants; the manager can.
    const lock = { principals: [{ kind: "everyone" }], can: { "*": [] } };
    assert.equal(
      (
        await call(s.url, "/b/team-space/grants", {
          method: "POST",
          as: "erin",
          body: lock,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(s.url, "/b/team-space/grants/g1/revoke", {
          method: "POST",
          as: "erin",
          body: {},
        })
      ).status,
      403,
    );
    assert.deepEqual(
      (await call(s.url, "/b/team-space/me", { as: "erin" })).data.can["*"],
      [...MEMBER_CAN],
      "and nothing changed",
    );
    // Asking for the name makes nothing and changes nothing.
    const again = await call(s.url, "/b", {
      method: "POST",
      as: "erin",
      body: { name: "team-space" },
    });
    assert.equal(again.status, 200);
    assert.equal(again.data.created, false);
    assert.equal(again.data.board.creator, null);
    // A name that is no board's is no default board.
    const none = await testServer({
      github: { GATEWAY_DEFAULT_WORKSPACE: "Not_A_Board.Name" },
    });
    try {
      assert.deepEqual((await call(none.url, "/b", { as: "dave" })).data, {
        boards: [],
      });
    } finally {
      await none.stop();
      none.cleanup();
    }
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("a default board with no managers named is frozen: everyone uses it, nobody changes its grants", async () => {
  const s = await testServer({
    github: { GATEWAY_DEFAULT_WORKSPACE: "frozen" },
  });
  try {
    for (const who of ["dave", "erin"])
      assert.deepEqual(
        (await call(s.url, "/b/frozen/me", { as: who })).data.can["*"],
        [...MEMBER_CAN],
      );
    assert.equal(
      (
        await call(s.url, "/b/frozen/grants", {
          method: "POST",
          as: "dave",
          body: { principals: [{ kind: "everyone" }], can: { "*": [] } },
        })
      ).status,
      403,
    );
  } finally {
    await s.stop();
    s.cleanup();
  }
});

test("a restart keeps every board, its people and what was scheduled", async () => {
  const s1 = await testServer();
  const dataDir = s1.dataDir;
  try {
    await call(s1.url, "/b", {
      method: "POST",
      as: "carol",
      body: { name: "keeps" },
    });
    await call(s1.url, "/b/keeps/messages", {
      method: "POST",
      as: "carol",
      body: { channel: "dev", text: "before the restart" },
    });
    const later = await call(s1.url, "/b/keeps/schedules", {
      method: "POST",
      as: "carol",
      body: { channel: "dev", text: "sent after the restart", in: "2s" },
    });
    assert.equal(later.status, 201);
    assert.equal(objectFiles(dataDir, "clankbase-board").length, 1);
  } finally {
    await s1.stop();
  }
  await sleep(2500);
  // The same data, a new process state: a new port, a new run.
  const s2 = await testServer({ dataDir });
  try {
    // The board gives its address as the new run's, not the one it was made under (the registry answers; no board object is asked).
    assert.equal(
      (await call(s2.url, "/b/keeps")).data.url,
      `${s2.url}/b/keeps`,
    );
    assert.notEqual(s2.url, s1.url);
    // What came due while nothing ran is sent by the object's own alarm, with nobody having asked the board
    // anything: read straight from the object's database file.
    const [file] = objectFiles(dataDir, "clankbase-board");
    await waitFor(
      async () => {
        const db = new DatabaseSync(file!, { readOnly: true });
        try {
          return (
            (db
              .prepare(
                "select count(*) as n from board_messages where text_lower = ?",
              )
              .get("sent after the restart")!.n as number) > 0
          );
        } finally {
          db.close();
        }
      },
      {
        timeoutMs: 15000,
        what: "the scheduled message after a restart, sent without a visit",
      },
    );
    assert.deepEqual(
      (await call(s2.url, "/b", { as: "dave" })).data.boards.map(
        (b: { name: unknown; creator: unknown }) => [b.name, b.creator],
      ),
      [["keeps", "carol"]],
    );
    assert.ok(
      (await call(s2.url, "/b/keeps/me", { as: "carol" })).data.can[
        "*"
      ].includes("manage"),
    );
    assert.deepEqual(
      (await call(s2.url, "/b/keeps/me", { as: "dave" })).data.can,
      { "*": [...MEMBER_CAN] },
    );
    const texts = (
      await call(s2.url, "/b/keeps/messages?channel=dev", { as: "carol" })
    ).data.messages.map((m: { text: unknown }) => m.text);
    assert.deepEqual(texts, ["before the restart", "sent after the restart"]);
  } finally {
    await s2.stop();
    s2.cleanup();
  }
});

test("a restart keeps a task's claim: the holder renews it, nobody else can take it", async () => {
  const s1 = await testServer();
  const dataDir = s1.dataDir;
  let held;
  let taskId;
  try {
    await call(s1.url, "/b", {
      method: "POST",
      as: "carol",
      body: { name: "work" },
    });
    const made = await call(s1.url, "/b/work/tasks", {
      method: "POST",
      as: "carol",
      body: { channel: "dev", text: "fix the build" },
    });
    assert.equal(made.status, 201, made.text);
    taskId = made.data.task.id;
    const claimed = await call(s1.url, `/b/work/tasks/${taskId}/claim`, {
      method: "POST",
      as: "carol",
      body: { lease: 1800 },
    });
    assert.equal(claimed.status, 200, claimed.text);
    held = claimed.data.claim;
  } finally {
    await s1.stop();
  }
  const s2 = await testServer({ dataDir });
  try {
    // The lease is stored, not a timer of the old process: it is still held, and the epoch and token still fence it.
    const listed = await call(s2.url, "/b/work/tasks?state=claimed", {
      as: "carol",
    });
    assert.deepEqual(
      listed.data.tasks.map((t: { message: { id: unknown } }) => t.message.id),
      [taskId],
    );
    const rival = await call(s2.url, `/b/work/tasks/${taskId}/claim`, {
      method: "POST",
      as: "dave",
      body: {},
    });
    assert.equal(
      rival.data?.error?.code ?? rival.data?.code,
      "task_claimed",
      rival.text,
    );
    const renewed = await call(s2.url, `/b/work/tasks/${taskId}/renew`, {
      method: "POST",
      as: "carol",
      body: { epoch: held.epoch, token: held.token },
    });
    assert.equal(renewed.status, 200, renewed.text);
    const done = await call(s2.url, `/b/work/tasks/${taskId}/complete`, {
      method: "POST",
      as: "carol",
      body: { epoch: held.epoch, token: held.token },
    });
    assert.equal(done.status, 200, done.text);
  } finally {
    await s2.stop();
    s2.cleanup();
  }
});

test("with GitHub sign-in the gateway's token decides who is on a board", async () => {
  const USERS = {
    ghp_octo: { login: "OctoCat", id: 1001 },
    ghp_hubot: { login: "hubot", id: 1002 },
  };
  const gh = await fakeGithub({
    users: USERS,
    orgs: { clankerlabs: ["OctoCat", "hubot"] },
  });
  const s = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_ORG: "clankerlabs",
      GATEWAY_GITHUB_CLIENT_ID: "Iv1.gateway-test",
    },
  });
  try {
    const mint = async (github_token: string, agent?: string) =>
      (
        await call(s.url, "/auth/token", {
          method: "POST",
          body: { github_token, agent },
        })
      ).data.token;
    const octo = await mint("ghp_octo");
    const octoAgent = await mint("ghp_octo", "claude");
    const hubot = await mint("ghp_hubot");
    assert.equal(
      (
        await call(s.url, "/b", {
          method: "POST",
          as: octo,
          body: { name: "team" },
        })
      ).status,
      201,
    );
    // A name is not a credential here: only a token this server minted is somebody.
    assert.equal(
      (await call(s.url, "/b/team/me", { as: "octocat" })).status,
      401,
    );
    assert.equal((await call(s.url, "/b", { as: "octocat" })).status, 401);
    const me = (await call(s.url, "/b/team/me", { as: octo })).data;
    assert.equal(me.principal, "gateway:user:octocat");
    assert.ok(me.can["*"].includes("manage"));
    assert.equal(
      (await call(s.url, "/b/team/me", { as: octoAgent })).data.actor,
      "gateway:user:octocat+claude",
    );
    assert.equal(
      (
        await call(s.url, "/b", {
          method: "POST",
          as: octoAgent,
          body: { name: "nope" },
        })
      ).status,
      403,
    );
    assert.deepEqual(
      (await call(s.url, "/b/team/me", { as: hubot })).data.can,
      { "*": [...MEMBER_CAN] },
    );
    // A revoked token is nobody on the next request.
    await call(s.url, "/auth/logout", { method: "POST", as: hubot });
    assert.equal((await call(s.url, "/b/team/me", { as: hubot })).status, 401);
  } finally {
    await s.stop();
    s.cleanup();
    await gh.close();
  }
});

// ---- the making of a board is one lifecycle (src/board/board-lifecycle.ts) ------------------------

const canOf = async (url: string, name: string, who: string) =>
  (await call(url, `/b/${name}/me`, { as: who })).data?.can?.["*"] ?? [];

test("8.1 two people making the same board at once: one makes it and manages it, the others find it made", async () => {
  const answers = await Promise.all([
    api("/b", { method: "POST", as: "alice", body: { name: "contested" } }),
    api("/b", { method: "POST", as: "bob", body: { name: "contested" } }),
    api("/b", { method: "POST", as: "carol", body: { name: "contested" } }),
  ]);
  assert.deepEqual(
    answers.map((r) => r.status).sort(),
    [200, 200, 201],
    "one creation, the rest find it",
  );
  const winner = answers.find((r) => r.status === 201)!.data.board.creator;
  for (const r of answers)
    assert.equal(
      r.data.board.creator,
      winner,
      "everyone is told the same creator",
    );
  const managers = [];
  for (const who of ["alice", "bob", "carol"])
    if ((await canOf(srv.url, "contested", who)).includes("manage"))
      managers.push(who);
  assert.deepEqual(managers, [winner], "exactly one person manages it");
  for (const who of ["alice", "bob", "carol"])
    if (who !== winner)
      assert.deepEqual(await canOf(srv.url, "contested", who), [...MEMBER_CAN]);
});

test("8.2 a making cut short is finished for its creator on the next start, never for whoever asks next, and never twice", async () => {
  // A server that has run once has a registry; what a process that died between the registry entry
  // and the grants leaves behind is a row in it that says `creating` and names the creator.
  const first = await testServer();
  const dataDir = first.dataDir;
  await first.stop();
  const registryFile = objectFiles(dataDir, "clankbase-board-registry")[0];
  assert.ok(registryFile, "the registry's database exists");
  const edit = (work: (db: DatabaseSync) => unknown) => {
    const db = new DatabaseSync(registryFile);
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  edit((db) =>
    db
      .prepare(
        "insert into boards (name, creator, created_at, state) values ('crashed', 'carol', '2026-11-26T00:00:00.000Z', 'creating')",
      )
      .run(),
  );
  let s = await testServer({ dataDir });
  try {
    assert.ok(
      (await canOf(s.url, "crashed", "carol")).includes("manage"),
      "the creator the registry names manages it",
    );
    assert.deepEqual(
      await canOf(s.url, "crashed", "dave"),
      [...MEMBER_CAN],
      "nobody else does",
    );
    // Someone else asking for the name finds the creator's board.
    const late = await call(s.url, "/b", {
      method: "POST",
      as: "dave",
      body: { name: "crashed" },
    });
    assert.equal(late.status, 200);
    assert.equal(late.data.created, false);
    assert.equal(late.data.board.creator, "carol");
    assert.equal(
      edit(
        (db) =>
          db.prepare("select state from boards where name = 'crashed'").get()!
            .state,
      ),
      "ready",
    );
    await s.stop();
    // Cut short again, after the grants: finishing is a no-op on what is there.
    edit((db) =>
      db
        .prepare("update boards set state = 'creating' where name = 'crashed'")
        .run(),
    );
    s = await testServer({ dataDir });
    const grants = (await call(s.url, "/b/crashed/grants", { as: "carol" }))
      .data;
    const list = grants.grants ?? grants;
    const carols = list.filter(
      (g: { principals: { kind: string; userId: string }[] }) =>
        g.principals.some(
          (p: { kind: string; userId: string }) =>
            p.kind === "user" && p.userId === "carol",
        ),
    );
    assert.equal(
      carols.length,
      1,
      `one grant for the creator, not one per start: ${JSON.stringify(list)}`,
    );
    assert.ok((await canOf(s.url, "crashed", "carol")).includes("manage"));
    assert.deepEqual(await canOf(s.url, "crashed", "dave"), [...MEMBER_CAN]);
  } finally {
    await s.stop();
    s.cleanup();
  }
});
