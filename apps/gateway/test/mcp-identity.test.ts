// What the MCP server's identity does with its answers (packages/coordinator/src/mcp/identity-lifecycle.ts),
// in process: a failure to ask is asked again, a person's refusal is kept, and an answer that arrives after
// the client's input closed starts no heartbeat.
import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { PersonRefused } from "@clankerlabs/coordinator/client/identity";
import { runMcp } from "@clankerlabs/coordinator/mcp/server";
import type { Json } from "@clankerlabs/common/testing";
import { standIn } from "@clankerlabs/common/testing";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A client whose identity answers are the ones given, one per ask; `beats` counts heartbeats. */
function fakeClient(
  answers: (Promise<string> | (() => Promise<never>))[] | Promise<unknown>[],
) {
  const calls = { asked: 0, beats: 0 };
  const client = {
    requireAgent: () => {
      const answer = answers[Math.min(calls.asked++, answers.length - 1)];
      return typeof answer === "function" ? answer() : answer;
    },
    heartbeat: async () => (calls.beats++, { ok: true }),
    forBoard: () => client,
    board: async () => ({ channels: [] }),
  };
  return { client, calls };
}

/** Runs the server on streams; `ask` sends a tools/call and reads its line. */
function serve(client: object) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Json[] = [];
  output.on("data", (d) =>
    lines.push(
      ...String(d)
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    ),
  );
  const done = runMcp({
    client: standIn(client),
    version: "0",
    input,
    output,
    heartbeatMs: 10,
  });
  let n = 0;
  const call = async () => {
    const id = ++n;
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "board_channels", arguments: {} },
      }) + "\n",
    );
    for (let i = 0; i < 200 && !lines.some((l) => l.id === id); i++)
      await wait(5);
    return lines.find((l) => l.id === id);
  };
  return { call, end: () => input.end(), done };
}

test("a failure to ask is asked again at the next call, and presence starts once an agent answers", async () => {
  const agent = Promise.resolve("ada.pod");
  const { client, calls } = fakeClient([
    () => Promise.reject(new Error("the server is down")),
    agent,
  ]);
  const server = serve(client);
  await wait(30);
  assert.equal(calls.beats, 0, "no heartbeat before an agent is known");
  const reply = await server.call();
  assert.equal(reply.result.isError, undefined, "the second ask worked");
  assert.equal(calls.asked, 2);
  await wait(60);
  assert.ok(calls.beats >= 2, `presence beats (${calls.beats})`);
  server.end();
  await server.done;
  const stopped = calls.beats;
  await wait(60);
  assert.equal(calls.beats, stopped, "no heartbeat after the input closed");
});

test("a person's refusal is kept: asked once, no presence, every call says why", async () => {
  const { client, calls } = fakeClient([
    () => Promise.reject(new PersonRefused("ada")),
  ]);
  const server = serve(client);
  const first = await server.call();
  const second = await server.call();
  assert.equal(first.result.isError, true);
  assert.equal(second.result.isError, true);
  assert.equal(calls.asked, 1);
  await wait(40);
  assert.equal(calls.beats, 0);
  server.end();
  await server.done;
});

test("an answer that arrives after the input closed starts no heartbeat", async () => {
  let answer: (agent: string) => void;
  const late = new Promise<string>((resolve) => (answer = resolve));
  const { client, calls } = fakeClient([late]);
  const server = serve(client);
  await wait(20);
  server.end();
  await server.done;
  answer!("ada.pod");
  await wait(60);
  assert.equal(
    calls.beats,
    0,
    "presence is not started for a client that has gone",
  );
});
