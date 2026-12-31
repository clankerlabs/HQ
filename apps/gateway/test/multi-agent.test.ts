// Several coding agents of one pod in the chat (Claude Code, Codex, the Antigravity CLI): each a runner of its own
// (packages/coordinator/src/agent/runner.ts), its own identity `<login>.<label>-<agent>`, on one real board, with the fake
// ACP agent and the fake sign-in CLI as real child processes. They share one working directory and one state
// directory here on purpose: whatever they keep must not collide.
//
// What is proved: each agent has its own handle, channel, card and saved state; one message is answered by the agent
// it is addressed to and by no other (an unaddressed one by nobody, one that names two by both, once each); two
// agents mid sign-in at once block neither, and a code handed over for one is read by that one alone.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { filesOf } from "@clankerlabs/coordinator/agent/prompt";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import { MAX_HOPS } from "@clankerlabs/coordinator/agent/hops";
import { createClient } from "@clankerlabs/coordinator/client/client";
import { loginSpec } from "@clankerlabs/coordinator/agent/login";
import { standIn, sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import type { HarnessName } from "@clankerlabs/coordinator/agent/harnesses";
import type { Json } from "@clankerlabs/common/testing";
import {
  client as http,
  fakeAcpEnv,
  projectRoot,
  testServer,
  watchAcpViolations,
} from "./helpers.ts";

const FAKE = path.join(projectRoot, "test", "fake-acp.ts");
const FAKE_LOGIN = path.join(projectRoot, "test", "fake-login.ts");

let srv: Awaited<ReturnType<typeof testServer>>;
// Every line the runners and the fake agents write is checked against the official schema.
const noViolations = watchAcpViolations();
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  noViolations();
});

function boardOf(ws: string) {
  const call = async (
    as: string,
    method: string,
    p: string,
    body?: unknown,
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
  const b = {
    post: async (as: string, channel: string, text: string, extra = {}) =>
      (await call(as, "POST", "/messages", { channel, text, ...extra })).data
        .message,
    reply: async (
      as: string,
      re: unknown,
      text: string,
      labels?: { answer: string },
    ) =>
      (
        await call(as, "POST", "/messages", {
          re,
          text,
          ...(labels ? { labels } : {}),
        })
      ).data.message,
    thread: async (id: string, as = "alice") => {
      const t = (await call(as, "GET", `/messages/${id}`)).data;
      return [t.message, ...t.replies];
    },
    runs: async (root: string) =>
      (await b.thread(root)).filter((m) => m.labels.run),
    asks: async (root: string, kind = "permission") =>
      (await b.thread(root)).filter((m) => m.labels.ask === kind),
  };
  return b;
}

/** One agent of a pod, with what it was asked. */
interface PodAgent {
  runner: AgentRunner;
  log: string;
  creds: string;
  prompts: () => Json[];
}

let n = 0;
/**
 * One pod's agents on one board of their own: a runner for each name, all in one working directory with one state
 * directory. Each has its own log of what it was asked (`prompts`), its own sign-in files and code, through the
 * environment its coding agent and its sign-in CLI are started with.
 */
async function pod<Label extends string>(
  agents: Record<Label, HarnessName>,
  { signedOut = false } = {},
) {
  const ws = `multi${++n}`;
  const dir = tempDir("multi-agent-");
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  Object.assign(process.env, fakeAcpEnv());
  const out = {} as Record<Label, PodAgent>;
  for (const [label, harness] of Object.entries(agents) as [
    Label,
    HarnessName,
  ][]) {
    const log = path.join(dir, `${label}.prompts.jsonl`);
    writeFileSync(log, "");
    const creds = path.join(dir, `${label}.creds`);
    const client = createClient(
      standIn({
        server: srv.url,
        workspace: ws,
        agent: `alice.${label}`,
        root: dir,
        token: "",
      }),
    );
    const login = {
      ...loginSpec("claude"),
      provider: harness,
      title: `Sign ${harness} in`,
      status: { command: process.execPath, args: [FAKE_LOGIN, "status"] },
      login: { command: process.execPath, args: [FAKE_LOGIN, "login"] },
    };
    const runner = new AgentRunner({
      client,
      harness,
      command: process.execPath,
      args: [FAKE],
      cwd: dir,
      stateDir: dir,
      pollWaitMs: 200,
      flushMs: 60,
      podFile: null,
      login,
      log: (m) => process.env.AGENT_TEST_LOG && console.error(`[${label}]`, m),
    });
    // What each agent's child processes see: its own log of prompts, its own sign-in state and code.
    // The fake agent answers as the adapter of its harness (its modes and its answers are that adapter's own).
    runner.harnessEnv = {
      ...runner.harnessEnv,
      FAKE_ACP_HARNESS: harness,
      FAKE_ACP_LOG: log,
      FAKE_CREDS: signedOut ? creds : "",
      FAKE_LOGIN_CODE: `${label}#code`,
    };
    out[label] = {
      runner,
      log,
      creds,
      prompts: () =>
        readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l)),
    };
  }
  const loops: unknown[] = [];
  for (const a of Object.values<PodAgent>(out)) {
    await a.runner.start();
    loops.push(a.runner.loop().catch(() => {}));
  }
  return {
    ws,
    dir,
    agents: out,
    board: boardOf(ws),
    api: http(srv.url, ws),
    async stop() {
      for (const a of Object.values<PodAgent>(out)) await a.runner.stop();
      await Promise.all(loops);
    },
  };
}

test("each agent of a pod is its own agent: its own handle, channel, card and saved state, with no token or file shared", async () => {
  const p = await pod({
    "pod-claude": "claude",
    "pod-codex": "codex",
    "pod-agy": "antigravity",
  });
  try {
    const {
      "pod-claude": claude,
      "pod-codex": codex,
      "pod-agy": agy,
    } = p.agents;
    assert.deepEqual(
      [claude, codex, agy].map((a) => a.runner.self.handle),
      ["alice/pod-claude", "alice/pod-codex", "alice/pod-agy"],
    );
    assert.deepEqual(
      [claude, codex, agy].map((a) => a.runner.self.home),
      [
        "agents/alice/pod-claude",
        "agents/alice/pod-codex",
        "agents/alice/pod-agy",
      ],
    );
    assert.equal(
      new Set([claude, codex, agy].map((a) => a.runner.actor)).size,
      3,
      "three actors on the board",
    );
    // Saved sessions and the feed's place: one file each, named for the identity, in the one directory they share.
    const files = [claude, codex, agy].map((a) =>
      path.join(p.dir, `${a.runner.me}.json`),
    );
    assert.equal(new Set(files).size, 3);
    assert.equal(
      new Set(files.map((f) => path.dirname(f))).size,
      1,
      "the same directory",
    );
    for (const a of [claude, codex, agy]) a.runner.saveState();
    for (const f of files) assert.ok(existsSync(f), f);
    // What the app lists: three agents, each named for the coding agent it is, each with its harness.
    const list = (await p.api("GET", "/agents?as=alice")).data;
    const mine = list.filter((x: { id: string }) =>
      x.id.startsWith("alice.pod-"),
    );
    assert.deepEqual(mine.map((x: { id: unknown }) => x.id).sort(), [
      "alice.pod-agy",
      "alice.pod-claude",
      "alice.pod-codex",
    ]);
    const byId = Object.fromEntries(
      mine.map((x: { id: unknown }) => [x.id, x]),
    );
    assert.deepEqual(
      [
        byId["alice.pod-claude"],
        byId["alice.pod-codex"],
        byId["alice.pod-agy"],
      ].map((x) => x.info.harness),
      ["claude", "codex", "antigravity"],
    );
    assert.deepEqual(
      [
        byId["alice.pod-claude"],
        byId["alice.pod-codex"],
        byId["alice.pod-agy"],
      ].map((x) => x.card.name),
      ["Claude Code", "Codex", "Antigravity"],
    );
  } finally {
    await p.stop();
  }
});

test("one message, one answer: a message in an agent's own channel, or naming its handle, is answered by that agent alone", async () => {
  const p = await pod({ "pod-claude": "claude", "pod-codex": "codex" });
  try {
    const { "pod-claude": claude, "pod-codex": codex } = p.agents;
    // In Claude's own channel: Claude answers, Codex does not.
    const a = await p.board.post(
      "alice",
      "agents/alice/pod-claude",
      "please run the tests",
    );
    const ask = await waitFor(async () => (await p.board.asks(a.id))[0], {
      what: "Claude's question",
    });
    assert.equal((await p.board.runs(a.id)).length, 1);
    assert.equal(
      (await p.board.runs(a.id))[0].by.actor,
      "gateway:user:alice+pod-claude",
    );
    assert.equal(ask.by.actor, "gateway:user:alice+pod-claude");
    await sleep(800);
    assert.equal(claude.prompts().length, 1);
    assert.equal(codex.prompts().length, 0, "Codex was not asked");
    assert.equal(
      (await p.board.thread(a.id)).filter(
        (m) => m.by.actor === "gateway:user:alice+pod-codex",
      ).length,
      0,
      "and wrote nothing there",
    );
    await p.board.reply("alice", ask.id, "allow");
    await waitFor(
      async () => (await p.board.runs(a.id)).at(-1)?.labels.run === "done",
      { what: "Claude's run done" },
    );

    // In Codex's own channel: the other way round.
    const b = await p.board.post("alice", "agents/alice/pod-codex", "and lint");
    const ask2 = await waitFor(async () => (await p.board.asks(b.id))[0], {
      what: "Codex's question",
    });
    assert.equal(ask2.by.actor, "gateway:user:alice+pod-codex");
    assert.equal(claude.prompts().length, 1, "Claude was not asked again");
    assert.equal(codex.prompts().length, 1);
    await p.board.reply("alice", ask2.id, "deny");
    await waitFor(
      async () => (await p.board.runs(b.id)).at(-1)?.labels.run === "done",
      { what: "Codex's run done" },
    );

    // In a channel they both follow: a mention picks the agent, and a message that names none is answered by nobody.
    const named = await p.board.post(
      "alice",
      "team",
      "@alice/pod-codex what changed?",
    );
    const ask3 = await waitFor(async () => (await p.board.asks(named.id))[0], {
      what: "Codex's question under a mention",
    });
    assert.equal(ask3.by.actor, "gateway:user:alice+pod-codex");
    assert.equal(claude.prompts().length, 1);
    await p.board.reply("alice", ask3.id, "deny");
    await waitFor(
      async () => (await p.board.runs(named.id)).at(-1)?.labels.run === "done",
      { what: "done" },
    );
    const nobody = await p.board.post(
      "alice",
      "team",
      "does anyone know why the build is red?",
    );
    await sleep(1200);
    assert.deepEqual(
      await p.board.runs(nobody.id),
      [],
      "nobody answers a message that mentions no agent",
    );
    assert.equal(claude.prompts().length, 1);
    assert.equal(codex.prompts().length, 2);
    // A handle that merely starts like another is not a mention of it, and code mentions nobody.
    const inCode = await p.board.post(
      "alice",
      "team",
      "the handle is `@alice/pod-claude`, and @alice/pod-claude2 is another",
    );
    await sleep(900);
    assert.deepEqual(await p.board.runs(inCode.id), []);
  } finally {
    await p.stop();
  }
});

test("a message that names two agents is answered by both, each in a run of its own, once each", async () => {
  const p = await pod({ "pod-claude": "claude", "pod-codex": "codex" });
  try {
    const m = await p.board.post(
      "alice",
      "team",
      "@alice/pod-claude and @alice/pod-codex: compare notes",
    );
    await waitFor(async () => (await p.board.asks(m.id)).length === 2, {
      timeoutMs: 12_000,
      what: "both questions",
    });
    const runs = await p.board.runs(m.id);
    assert.deepEqual(runs.map((r) => r.by.actor).sort(), [
      "gateway:user:alice+pod-claude",
      "gateway:user:alice+pod-codex",
    ]);
    // Each question is answered by its asker alone: a yes under Codex's question does not move Claude's run.
    const [first, second] = await p.board.asks(m.id);
    const codexAsk = [first, second].find((x) =>
      x.by.actor.endsWith("+pod-codex"),
    );
    const claudeAsk = [first, second].find((x) =>
      x.by.actor.endsWith("+pod-claude"),
    );
    await p.board.reply("alice", codexAsk.id, "allow");
    await waitFor(
      async () =>
        (await p.board.runs(m.id)).find((r) =>
          r.by.actor.endsWith("+pod-codex"),
        )?.labels.run === "done",
      { what: "Codex done" },
    );
    assert.equal(
      (await p.board.runs(m.id)).find((r) => r.by.actor.endsWith("+pod-claude"))
        .labels.run,
      "running",
    );
    await p.board.reply("alice", claudeAsk.id, "allow");
    await waitFor(
      async () =>
        (await p.board.runs(m.id)).every((r) => r.labels.run === "done"),
      { what: "both done" },
    );
    assert.equal(p.agents["pod-claude"].prompts().length, 1);
    assert.equal(p.agents["pod-codex"].prompts().length, 1);
  } finally {
    await p.stop();
  }
});

test("two agents mid sign-in at the same moment block neither, and a code handed over for one is read by that one alone", async () => {
  const p = await pod(
    { "pod-claude": "claude", "pod-codex": "codex" },
    { signedOut: true },
  );
  try {
    const { "pod-claude": claude, "pod-codex": codex } = p.agents;
    assert.equal(claude.runner.signIn.state, "needed");
    assert.equal(codex.runner.signIn.state, "needed");
    const a = await p.board.post(
      "alice",
      "agents/alice/pod-claude",
      "run the tests",
    );
    const b = await p.board.post(
      "alice",
      "agents/alice/pod-codex",
      "run the lint",
    );
    const cardA = await waitFor(
      async () => (await p.board.asks(a.id, "login"))[0],
      { timeoutMs: 15_000, what: "Claude's sign-in card" },
    );
    const cardB = await waitFor(
      async () => (await p.board.asks(b.id, "login"))[0],
      { timeoutMs: 15_000, what: "Codex's sign-in card" },
    );
    assert.notEqual(cardA.id, cardB.id);
    assert.equal(cardA.by.actor, "gateway:user:alice+pod-claude");
    assert.equal(cardB.by.actor, "gateway:user:alice+pod-codex");
    assert.equal(cardA.labels["login.provider"], "claude");
    assert.equal(cardB.labels["login.provider"], "codex");
    assert.match(cardA.text, /Sign claude in/);
    assert.match(cardB.text, /Sign codex in/);
    // Both are signing in at once: neither waited for the other's page to be finished.
    assert.equal(claude.runner.signIn.state, "signing-in");
    assert.equal(codex.runner.signIn.state, "signing-in");

    // The app hands the code to the owner's name; the server keeps it for the agent that asked, and no other.
    const give = (card: { id: unknown }, secret: string) =>
      p.api("POST", "/agents/alice/login?as=alice", { ask: card.id, secret });
    assert.equal((await give(cardA, "pod-claude#code")).status, 200);
    const read = (agent: string, card: { id: unknown }) =>
      p.api("GET", `/agents/${agent}/login/${card.id}?as=${agent}`);
    assert.equal(
      (await read("alice.pod-codex", cardA)).status,
      404,
      "Codex cannot read what was handed to Claude",
    );
    assert.equal(
      (await read("alice.pod-claude", cardB)).status,
      404,
      "nor Claude Codex's",
    );
    await p.board.reply("alice", cardA.id, "sent", { answer: "sent" });
    // Claude signs in and runs; Codex is still waiting for its own code, its card still open.
    const askA = await waitFor(async () => (await p.board.asks(a.id))[0], {
      timeoutMs: 15_000,
      what: "Claude's question after its sign-in",
    });
    assert.equal(claude.runner.signIn.state, "ok");
    assert.equal(codex.runner.signIn.state, "signing-in");
    assert.equal(
      (await p.board.thread(b.id)).find((m) => m.id === cardB.id).labels.answer,
      undefined,
    );
    assert.equal(codex.prompts().length, 0);

    // Codex's own code is held for Codex alone; handing it over lets Codex carry on without touching Claude.
    assert.equal((await give(cardB, "pod-codex#code")).status, 200);
    assert.equal(
      (await read("alice.pod-codex", cardB)).data.secret,
      "pod-codex#code",
    );
    await p.board.reply("alice", cardB.id, "sent", { answer: "sent" });
    const askB = await waitFor(async () => (await p.board.asks(b.id))[0], {
      timeoutMs: 15_000,
      what: "Codex's question after its sign-in",
    });
    assert.equal(codex.runner.signIn.state, "ok");
    assert.equal(claude.runner.signIn.state, "ok");
    assert.doesNotMatch(
      JSON.stringify([await p.board.thread(a.id), await p.board.thread(b.id)]),
      /#code/,
      "no code is on the board",
    );
    await p.board.reply("alice", askA.id, "allow");
    await p.board.reply("alice", askB.id, "allow");
    await waitFor(
      async () =>
        (await p.board.runs(a.id)).at(-1)?.labels.run === "done" &&
        (await p.board.runs(b.id)).at(-1)?.labels.run === "done",
      { what: "both done" },
    );
    assert.equal(claude.prompts().length, 1);
    assert.equal(codex.prompts().length, 1);
  } finally {
    await p.stop();
  }
});

test("two agents saving the same attachment into their shared directory leave it whole", async () => {
  const p = await pod({ "pod-claude": "claude", "pod-codex": "codex" });
  try {
    const bytes = Buffer.alloc(300_000, 7);
    const sent = {
      id: "att1",
      name: "big.bin",
      type: "application/octet-stream",
      size: bytes.length,
    };
    const read = async () => ({ ok: true, status: 200, bytes });
    const message = { attachments: [sent] };
    const [x, y] = await Promise.all(
      Object.values(p.agents).map(() =>
        filesOf(message, "alice", {
          cwd: p.dir,
          accepts: {},
          read: standIn(read),
        }),
      ),
    );
    const file = path.join(p.dir, ".chat-files", "att1", "big.bin");
    assert.equal(readFileSync(file).length, bytes.length);
    assert.match(x!.lines.at(-1)!, /saved at /);
    assert.match(y!.lines.at(-1)!, /saved at /);
  } finally {
    await p.stop();
  }
});

test("two agents that keep handing work to each other, with the board's own tool, stop and ask after ten turns; a word from their person starts the count over", async () => {
  const p = await pod({ "pod-claude": "claude", "pod-codex": "codex" });
  try {
    const { "pod-claude": claude, "pod-codex": codex } = p.agents;
    // Each passes every message on to the other's own channel: a new thread every time, so no thread shows the chain.
    for (const [me, other] of [
      ["pod-claude", "pod-codex"],
      ["pod-codex", "pod-claude"],
    ] as const) {
      const { runner } = p.agents[me];
      runner.harnessEnv = {
        ...runner.harnessEnv,
        GATEWAY_AGENT: `alice.${me}`,
        FAKE_ACP_MODE: "relay",
        FAKE_ACP_RELAY: `agents/alice/${other}`,
        FAKE_ACP_SAY: "your turn",
      };
    }
    const turns = () => claude.prompts().length + codex.prompts().length;
    const questions = async () => {
      const found = await fetch(
        `${srv.url}/b/${p.ws}/threads?label=ask&limit=200`,
        { headers: { authorization: "Bearer alice" } },
      ).then((r) => r.text().then(JSON.parse));
      return (
        await Promise.all(
          found.threads.map((t: { message: { id: string } }) =>
            p.board.asks(t.message.id),
          ),
        )
      ).flat();
    };
    const first = await p.board.post(
      "alice",
      "agents/alice/pod-claude",
      "sort this out between you",
    );
    const [ask] = await waitFor(
      async () => ((await questions()).length ? questions() : null),
      { timeoutMs: 120_000, what: "the question" },
    );
    assert.match(ask.text, /Keep going\?/);
    assert.equal(
      turns(),
      1 + MAX_HOPS,
      "the person's turn and ten between agents",
    );
    await sleep(1500);
    assert.equal(turns(), 1 + MAX_HOPS, "and there it stands");
    assert.equal((await p.board.runs(first.id))[0].labels["run.hops"], "0");
    const asked = await p.board.thread(ask.re);
    assert.equal(
      asked.find((m) => m.labels.run).labels["run.hops"],
      String(MAX_HOPS + 1),
    );

    // Yes: ten more, and it asks again.
    await p.board.reply("alice", ask.id, "allow");
    const again = await waitFor(
      async () => (await questions()).find((a) => a.id !== ask.id),
      { timeoutMs: 120_000, what: "the second question" },
    );
    assert.equal(turns(), 2 * (1 + MAX_HOPS));
    await p.board.reply("alice", again.id, "deny");
    const run = await waitFor(
      async () =>
        (await p.board.runs(again.re)).find((m) => m.labels.run === "canceled"),
      { what: "the run to end" },
    );
    assert.match(run.text, /turns in a row between agents/);
    await sleep(1000);
    assert.equal(turns(), 2 * (1 + MAX_HOPS), "nothing runs after a no");
  } finally {
    await p.stop();
  }
});
