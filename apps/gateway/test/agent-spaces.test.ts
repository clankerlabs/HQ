// One agent in several spaces (packages/coordinator/src/agent/spaces.ts): a runner for each board its owner may use, in one
// process, on a real gateway with the fake ACP agent.
//
// What is proved: a space made while the agent runs is answered from its first message, in that space; the tools of a
// session act on the space of its conversation; turns of every space share the agent's places; and the workspace hears
// that the agent works, never on what.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import { Spaces } from "@clankerlabs/coordinator/agent/spaces";
import { createClient } from "@clankerlabs/coordinator/client/client";
import { standIn, tempDir, waitFor } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { fakeAcpEnv, projectRoot, testServer } from "./helpers.ts";

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

const call = async (
  as: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<Json> => {
  const r = await fetch(`${srv.url}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${as}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return r.json();
};
const say = async (board: string, text: string): Promise<string> =>
  (
    await call("alice", "POST", `/b/${board}/messages`, {
      channel: "team",
      text,
    })
  ).message.id;
/** The run that answers a message, once it is in `state`. */
const run = (board: string, id: string, state: string) =>
  waitFor(
    async () =>
      (await call("alice", "GET", `/b/${board}/messages/${id}`)).replies?.find(
        (m: Json) => m.labels.run === state,
      ),
    { what: `a run that is ${state} in ${board}`, timeoutMs: 20_000 },
  );

test("an agent answers in every space its owner is in, with the places of one agent", async () => {
  const dir = tempDir("agent-spaces-");
  const log = path.join(dir, "prompts.jsonl");
  writeFileSync(log, "");
  await call("alice", "POST", "/b", { name: "home" });
  Object.assign(process.env, fakeAcpEnv());
  const options = {
    client: createClient(
      standIn({
        server: srv.url,
        workspace: "home",
        agent: "alice.pod",
        root: dir,
        token: "",
      }),
    ),
    command: process.execPath,
    args: [path.join(projectRoot, "test", "fake-acp.ts")],
    cwd: dir,
    stateDir: dir,
    maxThreads: 1,
    pollWaitMs: 200,
    flushMs: 60,
    podFile: null,
  };
  const lead = new AgentRunner(options);
  lead.harnessEnv = {
    ...lead.harnessEnv,
    FAKE_ACP_MODE: "ask",
    FAKE_ACP_LOG: log,
  };
  await lead.start();
  const loop = lead.loop();
  const spaces = new Spaces(lead, options);
  await spaces.start();
  try {
    assert.equal(lead.others.size, 0, "one board, one runner");

    // The space is made, and the agent asked there, before the agent has heard of it.
    await call("alice", "POST", "/b", { name: "design" });
    const there = await say("design", "@alice/pod draw it");
    await spaces.refresh();
    assert.deepEqual([...lead.others.keys()], ["design"]);
    await run("design", there, "running");

    const env = (
      lead.others.get("design")!.mcpServers("team:m1") as {
        env: { name: string; value: string }[];
      }[]
    )[0]!.env;
    assert.equal(
      env.find((e) => e.name === "GATEWAY_BOARD")?.value,
      "design",
      "its tools act in the same space",
    );

    // It works there and waits for no answer yet: what the workspace is told names nothing of it.
    const agents = (await call("alice", "GET", "/w/home?as=alice")).agents;
    const me = agents.find((a: Json) => a.id === "alice.pod");
    assert.equal(me.info.working, true);
    assert.equal(me.info.task, "answering on the board");

    const ask: Json = await waitFor(
      async () =>
        (
          await call("alice", "GET", `/b/design/messages/${there}`)
        ).replies.find((m: Json) => m.labels.ask === "permission"),
      { what: "the question, in the space", timeoutMs: 20_000 },
    );
    await call("alice", "POST", "/b/design/messages", {
      re: ask.id,
      text: "allow",
    });
    await run("design", there, "done");

    const here = await say("home", "@alice/pod and here");
    const question: Json = await waitFor(
      async () =>
        (await call("alice", "GET", `/b/home/messages/${here}`)).replies.find(
          (m: Json) => m.labels.ask === "permission",
        ),
      { what: "the question, at home", timeoutMs: 20_000 },
    );
    await call("alice", "POST", "/b/home/messages", {
      re: question.id,
      text: "allow",
    });
    await run("home", here, "done");
    assert.ok(
      !existsSync(path.join(dir, "alice.pod~home.json")) &&
        existsSync(path.join(dir, "alice.pod.json")) &&
        existsSync(path.join(dir, "alice.pod~design.json")),
      "what it keeps, apart for each space",
    );
    assert.equal(
      readFileSync(log, "utf8").trim().split("\n").length,
      2,
      "each asked once",
    );
  } finally {
    await lead.stop();
    await loop;
  }
  assert.ok([...lead.others.values()].every((r) => r.stopped));
});
