// Who may hand over a sign-in code (src/workspace/agent-login.ts submitAgentLogin): only for an ask that one of
// the caller's OWN agents raised, still open. The ask is a message on the workspace's board, so
// the server reads it there: a profile of mine that is not one of my pod's agents (a board
// frontend's `web-...`, a stray `site`) cannot make the server keep a secret, and an ask that
// is not mine reads exactly like one that does not exist.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { client as http, testServer } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

let n = 0;
/** A workspace (and its board) of its own, with the helpers a case needs. */
async function room() {
  const ws = `loginask${++n}`;
  const api = http(srv.url, ws);
  const made = await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  assert.equal(made.status, 201);
  const board = async (
    as: string,
    method: string,
    p: string,
    body: unknown,
  ) => {
    const r = await fetch(`${srv.url}/b/${ws}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${as}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return {
      status: r.status,
      data: await r
        .text()
        .then(JSON.parse)
        .catch(() => null),
    };
  };
  // An agent of mine, as the pod registers it.
  const register = async (id: string) =>
    assert.equal(
      (await api("POST", `/agents/${id}/heartbeat?as=${id}`, {})).status,
      200,
    );
  // A sign-in question, raised on the board by `as` (a profile of its principal).
  // `under` makes it a reply (the agent's card under a run, which is how the runner raises it).
  const ask = async (
    as: string,
    labels: Record<string, string> = {
      ask: "login",
      "login.secret": "wanted",
    },
    under: string | null = null,
  ) => {
    const [owner] = as.split(".");
    const r = await board(as, "POST", "/messages", {
      ...(under
        ? { re: under }
        : { channel: `agents/${owner}/${as.split(".")[1] ?? "x"}` }),
      text: "sign me in",
      labels,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    return r.data.message.id;
  };
  const give = (id: string, ask: string, as = "alice") =>
    api("POST", `/agents/${id}/login?as=${as}`, { ask, secret: "good#code" });
  const read = (id: string, ask: unknown) =>
    api("GET", `/agents/${id}/login/${ask}?as=${id}`);
  return { ws, api, board, register, ask, give, read };
}

test("an ask my own agent raised and left open takes the code, for that agent alone (per owner or per agent)", async () => {
  const r = await room();
  await r.register("alice.pod");
  await r.register("alice.other");
  const a = await r.ask("alice.pod");
  assert.equal(
    (await r.give("alice", a)).status,
    200,
    "the app hands it to the owner's name",
  );
  assert.equal(
    (await r.read("alice.other", a)).status,
    404,
    "a sibling agent reads nothing",
  );
  assert.equal((await r.read("alice.pod", a)).data.secret, "good#code");
  const b = await r.ask("alice.pod");
  assert.equal(
    (await r.give("alice.pod", b)).status,
    200,
    "the CLI hands it to the agent that asked",
  );
  assert.equal((await r.read("alice.pod", b)).status, 200);
  const c = await r.ask("alice.pod");
  assert.equal(
    (await r.give("alice.other", c)).status,
    404,
    "naming another of my agents is not the one that asked",
  );
  assert.equal((await r.read("alice.other", c)).status, 404);
  assert.equal((await r.read("alice.pod", c)).status, 404);
});

test("a card under a run is judged by its own writer, not by the message it sits under", async () => {
  const r = await room();
  await r.register("alice.pod");
  await r.register("alice.other");
  const root = await r.ask("alice.other", {});
  const card = await r.ask(
    "alice.pod",
    { ask: "login", "login.secret": "wanted" },
    root,
  );
  assert.equal(
    (await r.give("alice.other", card)).status,
    404,
    "alice.other wrote the thread's first message, not the card",
  );
  assert.equal((await r.give("alice", card)).status, 200);
  assert.equal((await r.read("alice.pod", card)).data.secret, "good#code");
  assert.equal((await r.read("alice.other", card)).status, 404);
  const stray = await r.ask("alice.site", { ask: "login" }, root);
  assert.equal(
    (await r.give("alice", stray)).status,
    404,
    "a stray profile's card under my agent's thread is still not my agent's",
  );
});

test("a profile of mine that is not one of my agents cannot make the server keep a code", async () => {
  const r = await room();
  await r.register("alice.pod");
  // `ada.site` style: a board frontend's profile, or any stray one; never registered as an agent.
  const forged = await r.ask("alice.site");
  const refused = await r.give("alice", forged);
  assert.equal(refused.status, 404, JSON.stringify(refused.data));
  assert.ok(refused.data.code && refused.data.detail, "a friendly envelope");
  for (const id of ["alice.site", "alice.pod"])
    assert.equal(
      (await r.read(id, forged)).status,
      404,
      `nothing was stored for ${id}`,
    );
  assert.equal(
    (await r.give("alice.site", forged)).status,
    404,
    "naming the stray profile changes nothing",
  );
  assert.equal((await r.read("alice.site", forged)).status, 404);
  // The owner in person (no profile) is not an agent either.
  const person = await r.ask("alice");
  assert.equal((await r.give("alice", person)).status, 404);
  assert.equal((await r.read("alice.pod", person)).status, 404);
});

test("an ask that is missing, not a sign-in, or another owner's answers the same: no secret, no leak", async () => {
  const r = await room();
  await r.register("alice.pod");
  await r.register("bob.pod");
  const theirs = await r.ask("bob.pod");
  const permission = await r.ask("alice.pod", { ask: "permission" });
  const plain = await r.ask("alice.pod", {});
  const missing = await r.give("alice", "no-such-message");
  assert.equal(missing.status, 404);
  for (const ask of [theirs, permission, plain]) {
    const x = await r.give("alice", ask);
    assert.equal(x.status, missing.status, ask);
    assert.deepEqual(
      x.data,
      missing.data,
      "the same words as an ask that does not exist",
    );
    assert.equal((await r.read("alice.pod", ask)).status, 404);
    assert.equal(
      (await r.read("bob.pod", ask)).status,
      404,
      "nor for the agent that did raise it",
    );
  }
  // bob's own is his to answer.
  assert.equal((await r.give("bob", theirs, "bob")).status, 200);
});

test("a closed ask (answered, failed, expired) takes no code", async () => {
  const r = await room();
  await r.register("alice.pod");
  for (const answer of ["done", "failed", "expired", "cancelled"]) {
    const a = await r.ask("alice.pod");
    assert.equal(
      (
        await r.board("alice.pod", "POST", `/messages/${a}/labels`, {
          set: { answer },
        })
      ).status,
      200,
    );
    const x = await r.give("alice", a);
    assert.equal(x.status, 409, `${answer}: ${JSON.stringify(x.data)}`);
    assert.equal(x.data.code, "closed");
    assert.equal(
      (await r.read("alice.pod", a)).status,
      404,
      `${answer}: nothing kept`,
    );
  }
});

test("a server with no board to read the ask on refuses rather than keeps a code (guard)", async () => {
  const r = await room();
  await r.register("alice.pod");
  // The workspace has no board of its own name: a name no board was made for.
  const orphan = http(srv.url, "no-such-board");
  assert.equal(
    (await orphan("POST", "/agents/alice.pod/heartbeat?as=alice.pod", {}))
      .status,
    200,
  );
  const x = await orphan("POST", "/agents/alice/login?as=alice", {
    ask: "77",
    secret: "good#code",
  });
  assert.ok(x.status >= 400 && x.status < 500, String(x.status));
  assert.equal(
    (await orphan("GET", "/agents/alice.pod/login/77?as=alice.pod")).status,
    404,
  );
});
