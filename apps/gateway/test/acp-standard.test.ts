// The chat runner (packages/coordinator/src/agent/runner.ts) as a client of the Agent Client Protocol,
// held to the official schema (tests/standards/acp/schema.json, the stable v1 schema of SDK 2.4.0,
// the one the pinned Claude Code adapter depends on).
//
// Every line the runner writes and every line the fake agent writes is checked against that schema
// (test/acp-wire.ts): the fake agent complains on stderr and into a file, and this file fails when
// the file is not empty. The fake agent answers as one of the three real adapters, from what each
// adapter's own code says (test/fake-acp.ts): its `initialize`, its `session/new` and
// `session/load` answers, its modes, its choices in a permission question.
//
// What is proved, by section:
//   1  the mode each coding agent is run in; a session in another mode is moved, and refused when it cannot be
//   2  permission answers as the specification says (cancelled only for a cancelled turn; each choice by name)
//   3  a client that checks what it hears (version, UTF-8, bad lines, a saved session, its own version)
//   4  every kind of session update accounted for; the stable usage update feeds the report
//   5  the board's tool server is handed to every session, and what each adapter does when its name is taken
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import { SESSION_UPDATES, modeState } from "@clankerlabs/coordinator/agent/acp";
import { answerOf } from "@clankerlabs/coordinator/agent/addressing";
import {
  chooseOption,
  optionList,
  rejectOption,
} from "@clankerlabs/coordinator/agent/permission";
import { agentCard } from "@clankerlabs/coordinator/agent/card";
import { gatewayServer } from "@clankerlabs/coordinator/agent/harnesses";
import { usageOf } from "@clankerlabs/coordinator/agent/run-report";
import { loginSpec } from "@clankerlabs/coordinator/agent/login";
import { standIn, sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import type { RunnerOptions } from "@clankerlabs/coordinator/agent/runner";
import type { HarnessName } from "@clankerlabs/coordinator/agent/harnesses";
import type { Client } from "@clankerlabs/coordinator/client/client";
import type { Json } from "@clankerlabs/common/testing";
import { fakeAcpEnv, projectRoot, watchAcpViolations } from "./helpers.ts";
import { FakeBoard } from "./fake-board.ts";
import { SESSION_UPDATE_KINDS, SCHEMA_FILE } from "./acp-wire.ts";

const FAKE = path.join(projectRoot, "test", "fake-acp.ts");
const FAKE_LOGIN = path.join(projectRoot, "test", "fake-login.ts");

// The environment the fake agent reads is process.env when a child is spawned: each rig sets what it needs.
const touched: [string, string | undefined][] = [];
function setEnv(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) {
    touched.push([k, process.env[k]]);
    process.env[k] = v;
  }
}
const rigs: { dispose: () => Promise<void> }[] = [];
const noViolations = watchAcpViolations();
after(async () => {
  for (const r of rigs) await r.dispose();
  while (touched.length) {
    const [k, v] = touched.pop()!;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  noViolations();
});
before(() => {
  assert.ok(
    SCHEMA_FILE.endsWith(path.join("tests", "standards", "acp", "schema.json")),
  );
});

/** A board, a runner of `harness` on it and the fake agent that answers as that harness's adapter. */
type Rig = ReturnType<typeof rig>;

function rig({
  harness = "claude",
  profile,
  env = {},
  harnessEnv,
  runner: extra = {},
  login,
}: {
  harness?: HarnessName;
  profile?: string;
  env?: Record<string, string>;
  harnessEnv?: Record<string, unknown>;
  runner?: Partial<RunnerOptions>;
  login?: RunnerOptions["login"];
} = {}) {
  const fake = new FakeBoard(profile ? { profile } : {});
  const dir = tempDir("acp-standard-");
  const log = path.join(dir, "prompts.jsonl");
  const record = path.join(dir, "record.jsonl");
  writeFileSync(log, "");
  writeFileSync(record, "");
  setEnv(
    fakeAcpEnv({
      FAKE_ACP_LOG: log,
      FAKE_ACP_RECORD: record,
      FAKE_ACP_HARNESS: harness,
      ...env,
    }),
  );
  const runner = new AgentRunner({
    client: standIn<Client>(fake.client()),
    harness,
    command: process.execPath,
    args: [FAKE],
    cwd: dir,
    stateDir: dir,
    pollWaitMs: 100,
    flushMs: 40,
    retryMs: 5,
    writeRetryMs: 5,
    authTries: 3,
    podFile: null,
    login,
    version: "9.8.7",
    log: (m) => process.env.AGENT_TEST_LOG && console.error("[runner]", m),
    ...extra,
  });
  if (harnessEnv) runner.harnessEnv = standIn(harnessEnv);
  const r = {
    fake,
    dir,
    runner,
    loopEnded: null as Promise<unknown> | null,
    prompts: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    /** Every message the fake agent read, in order, and what each of its processes was started with. */
    record: () =>
      readFileSync(record, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    sent: (method: string) => r.record().filter((x) => x.method === method),
    async start() {
      await runner.start();
      r.loopEnded = runner.loop().then(
        () => null,
        (e) => e,
      );
      // It first asks which models there are, in a session of its own: the record starts after that.
      await waitFor(() => !runner.asking, { what: "the models to be read" });
      writeFileSync(record, "");
      return r;
    },
    async dispose() {
      runner.stopped = true;
      await Promise.race([runner.stop().catch(() => {}), sleep(3000)]);
      await Promise.race([r.loopEnded, sleep(200)]);
    },
  };
  rigs.push(r);
  return r;
}

/** The coding agent's process is gone: the next turn opens a new one and loads the saved session. */
function dropConnections(r: Rig) {
  for (const t of r.runner.threads.values()) {
    t.session.conn?.child.kill("SIGKILL");
    t.session.conn = null;
  }
}
/** The coding agent's sessions this runner keeps for a restart. */
const savedSessions = (r: Rig) =>
  Object.values(
    JSON.parse(readFileSync(path.join(r.dir, "alice.pod.json"), "utf8"))
      .sessions,
  );
const endOf = (r: Rig, m: { id: unknown }, ms = 8000) =>
  waitFor(
    () =>
      r.fake.runs(m.id)[0] && r.fake.runs(m.id)[0].labels.run !== "running"
        ? r.fake.runs(m.id)[0]
        : null,
    { timeoutMs: ms * 3, what: "the run to end" },
  );
const ownerSays = (r: Rig, text: string, re: unknown) =>
  r.fake.say(text, { re });
/** The answer the runner gave to the fake agent's question: the response with that request id. */
const responseTo = (r: Rig, id: number) =>
  r
    .record()
    .find((x: { id: unknown; method: unknown }) => x.id === id && !x.method);

// ---- 1: the mode each coding agent is run in ------------------------------------------------------

test("1.2 Claude Code and the Antigravity CLI open in the mode that asks: no request moves them, and the turn asks", async () => {
  for (const harness of ["claude", "antigravity"] as const) {
    const r = rig({ harness });
    await r.start();
    const m = r.fake.say("go");
    const ask = await waitFor(() => r.fake.asks(m.id)[0], {
      timeoutMs: 18_000,
      what: `${harness}'s question`,
    });
    assert.match(ask.text, /Permission needed/);
    ownerSays(r, "allow", ask.id);
    assert.equal((await endOf(r, m)).labels.run, "done");
    assert.equal(
      r.sent("session/set_mode").length +
        r.sent("session/set_config_option").length,
      0,
      `${harness} was not moved`,
    );
    await r.dispose();
  }
});

test("1.3 Codex opens in `agent` (its automatic reviewer answers in the owner's place): the runner moves it to `workspace-write` with session/set_mode and the turn runs", async () => {
  // The adapter asked to open in the right mode (INITIAL_AGENT_MODE) is the first line of defence; with it gone, the move is the second.
  const r = rig({ harness: "codex", harnessEnv: {} });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "Codex's question",
  });
  const moves = r.sent("session/set_mode");
  assert.equal(moves.length, 1);
  assert.equal(moves[0].params.modeId, "workspace-write");
  assert.ok(
    !r.record()[0].started.INITIAL_AGENT_MODE,
    "the adapter was left to open in its own mode",
  );
  // the move came before the prompt, and the session's own option agrees with it
  const sent = r.record();
  assert.ok(
    sent.indexOf(moves[0]) <
      sent.findIndex((x) => x.method === "session/prompt"),
  );
  ownerSays(r, "allow", ask.id);
  assert.equal((await endOf(r, m)).labels.run, "done");
  assert.equal(r.prompts().length, 1);
});

test("1.3 Codex is asked to open in the right mode to begin with, and its adapter is asked to start the handed-over tool server", async () => {
  const r = rig({ harness: "codex" });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "Codex's question",
  });
  assert.equal(r.record()[0].started.INITIAL_AGENT_MODE, "workspace-write");
  assert.equal(
    r.record()[0].started.DISABLE_MCP_CONFIG_FILTERING,
    "true",
    "so a `gateway` entry in Codex's own config does not stand in for the one handed over",
  );
  assert.equal(
    r.sent("session/set_mode").length,
    0,
    "it opened in the mode: nothing to move",
  );
  ownerSays(r, "allow", ask.id);
  assert.equal((await endOf(r, m)).labels.run, "done");
});

test("1.4 a session that cannot be moved is not run, and the run says why", async () => {
  for (const [how, saying] of [
    ["refuse", /could not be moved/],
    ["ignore", /stayed in "agent"/],
  ] as const) {
    const r = rig({
      harness: "codex",
      harnessEnv: {},
      env: { FAKE_ACP_SET_MODE: how },
    });
    await r.start();
    const m = r.fake.say("go");
    const run = await endOf(r, m);
    assert.equal(run.labels.run, "failed", how);
    assert.match(run.text, saying, how);
    assert.match(run.text, /only "workspace-write" is run/);
    assert.equal(
      r.prompts().length,
      0,
      "nothing was sent into a session whose questions may not reach its owner",
    );
    await r.dispose();
  }
});

test("1.5 the mode is read from the session config option first, then from `modes`, and moved by the carrier it has", async () => {
  // the config option only: the agent has no set_mode, so the option moves it
  const a = rig({
    harness: "codex",
    harnessEnv: {},
    env: { FAKE_ACP_CARRIER: "config" },
  });
  await a.start();
  const m = a.fake.say("go");
  const ask = await waitFor(() => a.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  assert.equal(a.sent("session/set_mode").length, 0);
  assert.deepEqual(
    a
      .sent("session/set_config_option")
      .map((x) => [x.params.configId, x.params.value]),
    [["mode", "workspace-write"]],
  );
  ownerSays(a, "allow", ask.id);
  assert.equal((await endOf(a, m)).labels.run, "done");
  await a.dispose();
  // `modes` only: set_mode, and no option to ask
  const b = rig({
    harness: "codex",
    harnessEnv: {},
    env: { FAKE_ACP_CARRIER: "modes" },
  });
  await b.start();
  const n = b.fake.say("go");
  const ask2 = await waitFor(() => b.fake.asks(n.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  assert.equal(b.sent("session/set_mode").length, 1);
  assert.equal(b.sent("session/set_config_option").length, 0);
  ownerSays(b, "allow", ask2.id);
  assert.equal((await endOf(b, n)).labels.run, "done");
});

for (const between of ["", "at-once"])
  test(`1.5 an agent that reports its mode through its config option alone, and leaves it, is moved back with that option${between && " (told with the answer)"}`, async () => {
    const r = rig({
      env: {
        FAKE_ACP_MODE: "switch-config",
        FAKE_ACP_CARRIER: "config",
        FAKE_ACP_BETWEEN: between,
      },
    });
    await r.start();
    const m = r.fake.say("one");
    await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
      timeoutMs: 18_000,
    });
    await sleep(250); // the agent says, through its option, that the session moved to bypassPermissions
    r.fake.say("two", { re: m.id });
    const second = await waitFor(
      () =>
        r.fake.runs(m.id)[1] && r.fake.runs(m.id)[1].labels.run !== "running"
          ? r.fake.runs(m.id)[1]
          : null,
      { timeoutMs: 18_000, what: "the second run" },
    );
    assert.equal(second.labels.run, "done");
    assert.deepEqual(
      r.sent("session/set_config_option").map((x) => x.params.value),
      ["default"],
    );
  });

test("1.6 modeState reads both carriers: the config option first, then `modes`; an agent that names none has none", () => {
  const modes = {
    currentModeId: "agent",
    availableModes: [
      { id: "read-only", name: "a" },
      { id: "agent", name: "b" },
    ],
  };
  const grouped = {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "workspace-write",
    options: [
      {
        group: "g",
        name: "G",
        options: [
          { value: "workspace-write", name: "x" },
          { value: "agent", name: "y" },
        ],
      },
    ],
  };
  assert.deepEqual(modeState({ modes }), {
    id: "agent",
    via: "modes",
    configId: null,
    available: ["read-only", "agent"],
    legacy: ["read-only", "agent"],
  });
  assert.deepEqual(modeState({ modes, configOptions: [grouped] }), {
    id: "workspace-write",
    via: "config",
    configId: "mode",
    available: ["workspace-write", "agent"],
    legacy: ["read-only", "agent"],
  });
  assert.equal(
    modeState({ configOptions: [{ ...grouped, category: "model" }] }),
    null,
    "an option that is not the mode is not the mode",
  );
  assert.equal(
    modeState({ configOptions: [{ ...grouped, type: "boolean" }] }),
    null,
  );
  assert.equal(modeState({}), null);
  assert.equal(modeState(null), null);
});

test("1.7 a session that names no mode is not run: nothing shows that its questions reach its owner", async () => {
  for (const harness of ["claude", "codex", "antigravity"] as const) {
    const r = rig({ harness, env: { FAKE_ACP_CARRIER: "none" } });
    await r.start();
    const m = r.fake.say("go");
    const run = await endOf(r, m);
    assert.equal(run.labels.run, "failed", harness);
    assert.match(run.text, /names no mode/, harness);
    assert.equal(
      r.prompts().length,
      0,
      `${harness}: nothing was sent into the session`,
    );
    await r.dispose();
  }
});

test("1.8 the mode is read again just before the prompt goes out: a session that left it meanwhile is moved back first", async () => {
  const r = rig();
  await r.start();
  // while the files and the prompt are made, the open handler hears that the session moved
  const made = r.runner.promptFor.bind(r.runner);
  r.runner.promptFor = async (...args) => {
    for (const t of r.runner.threads.values())
      if (t.session.mode)
        t.session.mode = { ...t.session.mode, id: "bypassPermissions" };
    return made(...args);
  };
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  const sent = r.record();
  const move = sent.findIndex((x) => x.method === "session/set_mode");
  assert.ok(
    move >= 0 && move < sent.findIndex((x) => x.method === "session/prompt"),
    "the move came before the prompt",
  );
  assert.equal(sent[move].params.modeId, "default");
  ownerSays(r, "allow", ask.id);
  assert.equal((await endOf(r, m)).labels.run, "done");
});

// ---- 2: permission answers --------------------------------------------------------------------------

test("2.1 Stop while a question is open: the agent's request is answered `cancelled`, after the session was told to cancel", async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("go");
  const run = await waitFor(() => r.fake.runs(m.id)[0], { timeoutMs: 18_000 });
  await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  r.fake.say("stop", { re: run.id });
  assert.equal((await endOf(r, m)).labels.run, "canceled");
  const record = r.record();
  const answer = record.findIndex((x) => x.id === 1000 && !x.method);
  assert.deepEqual(record[answer].result, {
    outcome: { outcome: "cancelled" },
  });
  const cancel = record.findIndex((x) => x.method === "session/cancel");
  assert.ok(
    cancel >= 0 && cancel < answer,
    "the session was told to cancel first",
  );
});

test("2.1 Stop that arrives while the question is still being posted: the request is answered `cancelled` at once, not when the owner's time runs out", async () => {
  const r = rig();
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const post = r.runner.posts.post.bind(r.runner.posts);
  r.runner.posts.post = async (args) => {
    if (args.labels?.ask === "permission") await held;
    return post(args);
  };
  await r.start();
  const m = r.fake.say("go");
  const run = await waitFor(() => r.fake.runs(m.id)[0], { timeoutMs: 18_000 });
  await waitFor(() => r.runner.runs.get(run.id)?.state === "asking", {
    timeoutMs: 18_000,
    what: "the run to be asking",
  });
  r.fake.say("stop", { re: run.id });
  await waitFor(() => r.runner.runs.get(run.id)?.stopping, {
    timeoutMs: 18_000,
    what: "the stop",
  });
  release!();
  assert.equal((await endOf(r, m)).labels.run, "canceled");
  const record = r.record();
  const answer = record.findIndex((x) => x.id === 1000 && !x.method);
  assert.deepEqual(record[answer].result, {
    outcome: { outcome: "cancelled" },
  });
  assert.ok(record.findIndex((x) => x.method === "session/cancel") < answer);
});

test("2.2 `cancelled` is sent only for a cancelled turn: a no is the agent's own reject choice", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "real" } });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  ownerSays(r, "deny", ask.id);
  assert.equal((await endOf(r, m)).labels.run, "done");
  assert.deepEqual(responseTo(r, 1000).result, {
    outcome: { outcome: "selected", optionId: "reject" },
  });
});

test("2.3 a question with no way to say no: a deny stops the turn (the session is cancelled, then `cancelled` is the answer)", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "allow-only" } });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  ownerSays(r, "deny", ask.id);
  const run = await endOf(r, m);
  assert.equal(run.labels.run, "failed");
  assert.match(run.text, /no way to say no/);
  const record = r.record();
  const answer = record.findIndex((x) => x.id === 1000 && !x.method);
  assert.deepEqual(record[answer].result, {
    outcome: { outcome: "cancelled" },
  });
  const cancel = record.findIndex((x) => x.method === "session/cancel");
  assert.ok(
    cancel >= 0 && cancel < answer,
    "the session was told to cancel first",
  );
});

test("2.4 a runner that is stopped while a question waits closes it, and allows nothing", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "real" } });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  await r.runner.stop();
  assert.equal(r.fake.get(ask.id).labels.answer, "expired");
  assert.notEqual(r.fake.runs(m.id)[0].labels.run, "running");
  assert.ok(
    !/"optionId":"(allow|always)/.test(JSON.stringify(r.record())),
    "nothing was allowed",
  );
});

test("2.5 the card shows each choice by the agent's own name, numbered; a number picks that choice", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "many" } });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  for (const line of [
    "1. Allow this once",
    "2. Allow for this session",
    "3. Always allow npm commands",
    "4. Reject",
    "5. Reject and stop",
  ])
    assert.ok(ask.text.includes(line), line);
  ownerSays(r, "3", ask.id);
  assert.equal((await endOf(r, m)).labels.run, "done");
  assert.deepEqual(responseTo(r, 1000).result, {
    outcome: { outcome: "selected", optionId: "rule" },
  });
  assert.equal(r.fake.get(ask.id).labels["answer.option"], "3");
  assert.equal(r.fake.get(ask.id).labels.answer, "allow_session");
});

test("2.5 a word is taken only when ONE choice has its kind: `always` between two is refused, and the question stays open", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "many" } });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  ownerSays(r, "always", ask.id);
  const refusal = await waitFor(
    () =>
      r.fake
        .thread(m.id)
        .find(
          (x) =>
            x.by.profile === r.fake.profile &&
            /more than one choice of that kind/.test(x.text),
        ),
    { timeoutMs: 18_000, what: "the refusal" },
  );
  assert.ok(refusal);
  assert.equal(r.fake.get(ask.id).labels.answer, undefined, "still waiting");
  ownerSays(r, "#2", ask.id);
  assert.equal((await endOf(r, m)).labels.run, "done");
  assert.deepEqual(responseTo(r, 1000).result, {
    outcome: { outcome: "selected", optionId: "session" },
  });
});

test("2.5 the shortcuts stay for a question with one choice of each kind; a number outside the list answers nothing", () => {
  const options = [
    { optionId: "a", name: "Yes", kind: "allow_once" },
    { optionId: "b", name: "Yes, always", kind: "allow_always" },
    { optionId: "c", name: "No", kind: "reject_once" },
    { optionId: "d", name: "No, never", kind: "reject_always" },
  ];
  assert.equal(chooseOption(options, "allow").option!.optionId, "a");
  assert.equal(chooseOption(options, "allow_session").option!.optionId, "b");
  assert.equal(
    chooseOption(options, "deny").option!.optionId,
    "c",
    "reject_once before reject_always",
  );
  assert.equal(chooseOption(options.slice(0, 2), "deny").option, null);
  assert.equal(
    chooseOption(options.slice(0, 2), "deny").answer,
    "deny",
    "a no with no choice to say it is still a no",
  );
  assert.equal(chooseOption(options, "#7").answer, null);
  assert.equal(chooseOption(options, "#0").answer, null);
  assert.equal(
    chooseOption(
      options.filter((o) => o.kind !== "allow_always"),
      "allow_session",
    ).option!.optionId,
    "a",
    "no session choice: the one-time one",
  );
  assert.equal(rejectOption(options)!.optionId, "c");
  assert.deepEqual(
    optionList(options).map((o) => o.n),
    [1, 2, 3, 4],
  );
  assert.equal(answerOf({ text: "#3" }), "#3");
  assert.equal(answerOf({ text: "3" }), "#3");
  assert.equal(answerOf({ text: "ok" }), "allow");
  assert.equal(answerOf({ text: "100" }), null);
});

test("2.6 the card has no control, direction-changing or zero-width character in what the agent wrote", async () => {
  const r = rig({
    env: {
      FAKE_ACP_TITLE: "rm‮ -rf​ /\u0007\u001b[31m now",
      FAKE_ACP_COMMAND: "echo ‮hidden⁦ ​zero\u0007 \u001b]0;title\u0007 1tag",
    },
  });
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  assert.doesNotMatch(
    ask.text,
    /[[\p{Cc}--[\t\n]]​-‏‪-‮⁠-⁩﻿\u{e0000}-\u{e007f}]/v,
  );
  assert.match(ask.text, /rm -rf/);
  ownerSays(r, "allow", ask.id);
  await endOf(r, m);
});

test("2.7 a question about a session this client never opened is an error of ACP, not an answer; a question between turns is a no by the agent's own choice", async () => {
  const f = rig({ env: { FAKE_ACP_FOREIGN: "1" } });
  await f.start();
  const m = f.fake.say("go");
  const ask = await waitFor(() => f.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  assert.equal(
    f.fake.asks(m.id).length,
    1,
    "the foreign question was not put to the owner",
  );
  ownerSays(f, "allow", ask.id);
  await endOf(f, m);
  const foreign =
    f.record().find((x) => x.id === 1000 && !x.method) ??
    f.record().find((x) => x.error);
  assert.equal(foreign.error.code, -32602);
  assert.equal(foreign.result, undefined);
  await f.dispose();
  // no turn is under way: the choice that says no, and nothing was asked of the owner
  for (const between of ["", "at-once"]) {
    const idle = rig({
      env: {
        FAKE_ACP_MODE: "idle-ask",
        FAKE_ACP_OPTIONS: "real",
        FAKE_ACP_BETWEEN: between,
      },
    });
    await idle.start();
    const n = idle.fake.say("go");
    await endOf(idle, n);
    await waitFor(() => responseTo(idle, 1000), {
      timeoutMs: 18_000,
      what: "the answer to the late question",
    });
    assert.deepEqual(responseTo(idle, 1000).result, {
      outcome: { outcome: "selected", optionId: "reject" },
    });
    assert.equal(idle.fake.asks(n.id).length, 0);
    await idle.dispose();
  }
});

// ---- 3: a client that checks what it hears -----------------------------------------------------------

test("3.1 an agent that answers another version of the protocol is closed, and the run says so", async () => {
  const r = rig({ env: { FAKE_ACP_PROTOCOL: "2" } });
  await r.start();
  const m = r.fake.say("go");
  const run = await endOf(r, m);
  assert.equal(run.labels.run, "failed");
  assert.match(run.text, /version 2 of the Agent Client Protocol/);
  assert.equal(r.prompts().length, 0);
  assert.equal(r.sent("session/new").length, 0, "it was not driven");
});

test("3.2 the client sends its own version", async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  const init = r.sent("initialize")[0].params;
  assert.equal(init.clientInfo.version, "9.8.7");
  assert.equal(init.clientInfo.name, "gateway-agent");
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(
    init.clientCapabilities,
    {},
    "no capability is claimed that is not served",
  );
  ownerSays(r, "allow", ask.id);
  await endOf(r, m);
});

test("3.3 the output of an agent is one UTF-8 stream: a character split between two reads stays whole", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "split" } });
  await r.start();
  const m = r.fake.say("go");
  const run = await endOf(r, m);
  assert.equal(run.labels.run, "done");
  assert.equal(run.text, "héllo wörld ✓ 𝄞");
});

test("3.4 a line that is no message cannot take the runner down: null, text, an array, a string and a blank line are passed over", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "garbage" } });
  await r.start();
  const m = r.fake.say("go");
  const run = await endOf(r, m);
  assert.equal(run.labels.run, "done");
  assert.equal(run.text, "still here");
  // and it goes on: the next message is answered too
  r.fake.say("again", { re: m.id });
  await waitFor(() => r.fake.runs(m.id)[1]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the next run",
  });
});

test("3.5 a saved session is replaced only when the agent says it is gone (-32002); any other refusal keeps it", async () => {
  // gone: a fresh session, and the thread goes on
  const gone = rig({
    env: { FAKE_ACP_LOAD: "gone", FAKE_ACP_MODE: "garbage" },
  });
  await gone.start();
  const m = gone.fake.say("one");
  await endOf(gone, m);
  dropConnections(gone);
  gone.fake.say("two", { re: m.id });
  await waitFor(() => gone.fake.runs(m.id)[1]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the second run",
  });
  assert.equal(gone.sent("session/new").length, 2, "the session was replaced");
  assert.equal(gone.sent("session/load").length, 1);
  await gone.dispose();
  // any other refusal: the saved session stays, and the run fails with the reason
  const fail = rig({
    env: { FAKE_ACP_LOAD: "fail", FAKE_ACP_MODE: "garbage" },
  });
  await fail.start();
  const n = fail.fake.say("one");
  await endOf(fail, n);
  const saved = savedSessions(fail);
  assert.equal(saved.length, 1);
  dropConnections(fail);
  fail.fake.say("two", { re: n.id });
  const second = await waitFor(
    () =>
      fail.fake.runs(n.id)[1] &&
      fail.fake.runs(n.id)[1].labels.run !== "running"
        ? fail.fake.runs(n.id)[1]
        : null,
    { timeoutMs: 18_000, what: "the second run" },
  );
  assert.equal(second.labels.run, "failed");
  assert.match(second.text, /saved session could not be loaded/);
  assert.deepEqual(savedSessions(fail), saved, "the conversation is kept");
  assert.equal(fail.sent("session/new").length, 1);
});

test("3.5 signed out is not the session being gone: the same session is loaded again after the sign-in", async () => {
  const creds = path.join(tempDir("creds-"), "creds");
  writeFileSync(creds, "{}");
  const login = {
    ...loginSpec("claude"),
    status: { command: process.execPath, args: [FAKE_LOGIN, "status"] },
    login: { command: process.execPath, args: [FAKE_LOGIN, "login"] },
  };
  const r = rig({
    env: {
      FAKE_CREDS: creds,
      FAKE_LOGIN_CODE: "good#code",
      FAKE_ACP_OPTIONS: "real",
    },
    login,
  });
  await r.start();
  const m = r.fake.say("one");
  const first = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the first question",
  });
  ownerSays(r, "allow", first.id);
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the first run",
  });
  const saved = savedSessions(r)[0];
  assert.ok(saved);
  // the agent is signed out, and its process is gone: the next turn loads the saved session
  rmSync(creds);
  dropConnections(r);
  r.fake.onPost = (x: Json, fake: FakeBoard) => {
    if (x.labels.ask === "login") {
      fake.secrets.set(x.id, "good#code");
      fake.say("sent", { re: x.id, labels: { answer: "sent" } });
    }
  };
  r.fake.say("two", { re: m.id });
  const card = await waitFor(() => r.fake.asks(m.id, "login")[0], {
    timeoutMs: 24_000,
    what: "the sign-in card",
  });
  await waitFor(() => r.fake.get(card.id).labels.answer === "done", {
    timeoutMs: 24_000,
    what: "the sign-in",
  });
  const second = await waitFor(
    () => r.fake.asks(m.id).find((a) => a.id !== first.id),
    { timeoutMs: 24_000, what: "the second question" },
  );
  ownerSays(r, "allow", second.id);
  await waitFor(() => r.fake.runs(m.id)[1]?.labels.run === "done", {
    timeoutMs: 24_000,
    what: "the second run",
  });
  assert.deepEqual(
    [...new Set(r.prompts().map((x) => x.sessionId))],
    [saved],
    "one conversation in all",
  );
  const loads = r.sent("session/load").map((x) => x.params.sessionId);
  assert.ok(
    loads.length >= 2 && new Set(loads).size === 1 && loads[0] === saved,
    `the saved session was loaded again (${loads})`,
  );
  assert.equal(savedSessions(r)[0], saved);
});

// ---- 4: every kind of session update accounted for; usage --------------------------------------------

test("4.1 every kind of session update the schema has is handled or ignored on purpose, and the lists name nothing else", () => {
  const handled = SESSION_UPDATES.handled;
  const ignored = Object.keys(SESSION_UPDATES.ignored);
  assert.equal(
    new Set([...handled, ...ignored]).size,
    handled.length + ignored.length,
    "no kind is in both lists",
  );
  assert.deepEqual(
    [...handled, ...ignored].sort(),
    [...SESSION_UPDATE_KINDS].sort(),
  );
  for (const [kind, why] of Object.entries(SESSION_UPDATES.ignored))
    assert.ok(why.length > 20, `${kind} says why it is ignored`);
});

test("4.2 a run that sees every kind of update: one answer made of the agent's messages, the steps as they ended, tokens from the stable usage update, one line in the log for a kind it does not know", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "updates" } });
  await r.start();
  const m = r.fake.say("go");
  const run = await endOf(r, m);
  assert.equal(run.labels.run, "done");
  // a change of message id starts a new paragraph
  assert.equal(run.text, "first message, going on\n\nsecond message");
  const finished = await waitFor(
    () => r.fake.activities.find((a) => a.kind === "run.finished"),
    { timeoutMs: 18_000, what: "the feed's line" },
  );
  // a step's last title and status are kept; a call first heard of in an update is a step too
  assert.deepEqual(finished.steps, [
    { title: "Reading src/a.js", status: "done" },
    { title: "Run tests", status: "running" },
  ]);
  // `used` of the last usage update, as the input the report has always carried
  assert.deepEqual(finished.usage, { input: 2400, output: 0 });
  assert.equal(
    r.runner.lines.lines.filter(
      (l) =>
        /does not know/.test(l.line) && /a_kind_from_the_future/.test(l.line),
    ).length,
    1,
    "said once",
  );
});

test("4.3 a step that had not ended when the turn was cancelled is not left running", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "hang" } });
  await r.start();
  const m = r.fake.say("long job");
  const run = await waitFor(
    () =>
      r.fake.runs(m.id)[0]?.text.startsWith("working") && r.fake.runs(m.id)[0],
    { timeoutMs: 18_000, what: "the answer to start" },
  );
  await waitFor(() => r.runner.runs.get(run.id), {
    timeoutMs: 9_000,
    what: "the run",
  });
  await sleep(150);
  r.fake.say("stop", { re: run.id });
  assert.equal((await endOf(r, m)).labels.run, "canceled");
  const finished = await waitFor(
    () => r.fake.activities.find((a) => a.kind === "run.finished"),
    { timeoutMs: 18_000, what: "the feed's line" },
  );
  assert.deepEqual(finished.steps, [{ title: "A long job", status: "failed" }]);
});

test("4.4 usageOf keeps the report's shape; `_meta` is never read", () => {
  assert.deepEqual(usageOf({}, { used: 10 }), { input: 10, output: 0 });
  assert.equal(
    usageOf(standIn({ _meta: { usage: { inputTokens: 4 } } }), null),
    null,
  );
});

// ---- 5: the board's tool server ------------------------------------------------------------------------

test("5.1 every session the runner opens, new or loaded, is handed the board's tool server as the agent's own label", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "real" } });
  await r.start();
  const m = r.fake.say("one");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  ownerSays(r, "allow", ask.id);
  await endOf(r, m);
  // the runner's own process is gone: a later turn loads the saved session
  dropConnections(r);
  r.fake.say("two", { re: m.id });
  const ask2 = await waitFor(
    () => r.fake.asks(m.id).find((a) => a.id !== ask.id),
    { timeoutMs: 18_000, what: "the second question" },
  );
  ownerSays(r, "allow", ask2.id);
  await waitFor(() => r.fake.runs(m.id)[1]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the second run",
  });
  const opens = [...r.sent("session/new"), ...r.sent("session/load")];
  assert.equal(opens.length, 2);
  assert.equal(r.sent("session/load").length, 1);
  for (const open of opens) {
    assert.equal(open.params.mcpServers.length, 1);
    const [server] = open.params.mcpServers;
    assert.equal(server.name, "gateway");
    assert.deepEqual(
      server.env.find(
        (e: { name: string }) => e.name === "FACTORY_GATEWAY_LABEL",
      ),
      { name: "FACTORY_GATEWAY_LABEL", value: "pod" },
    );
    assert.deepEqual(
      server.env.find((e: { name: string }) => e.name === "GATEWAY_THREAD"),
      { name: "GATEWAY_THREAD", value: m.id },
      "the conversation a review it opens belongs to",
    );
    assert.ok(
      path.isAbsolute(server.command),
      "ACP: the absolute path of the executable",
    );
    assert.ok(
      server.args.includes("mcp") && server.args.includes("--workspace"),
    );
    assert.equal(server.type, undefined, "a stdio entry has no type");
    assert.ok(
      !JSON.stringify(server).match(/token|secret|bearer/i),
      "no credential is in the entry",
    );
  }
  // the coding agent's own process knows its label too, for a tool it starts from its own settings
  assert.equal(r.record()[0].started.FACTORY_GATEWAY_LABEL, "pod");
});

test("5.2 in a pod the entry is the pod's own wrapper, `factory-gateway mcp --workspace W`; elsewhere it is this package's `mcp`", () => {
  const bin = tempDir("pod-bin-");
  const wrapper = path.join(bin, "factory-gateway");
  writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  chmodSync(wrapper, 0o755);
  const inPod = gatewayServer({
    label: "claude",
    workspace: "acme",
    board: "design",
    env: { PATH: `/nonexistent:${bin}` },
  });
  assert.deepEqual(inPod, {
    name: "gateway",
    command: wrapper,
    args: ["mcp", "--workspace", "acme"],
    env: [
      { name: "FACTORY_GATEWAY_LABEL", value: "claude" },
      { name: "GATEWAY_BOARD", value: "design" },
    ],
  });
  const outside = gatewayServer({
    label: "claude",
    workspace: "acme",
    board: "design",
    server: "https://gateway.example",
    env: { PATH: "/nonexistent" },
  });
  assert.equal(outside.command, process.execPath);
  assert.match(outside.args[0]!, /coordinator\/bin\/coordinator\.mjs$/);
  assert.deepEqual(outside.args.slice(1), [
    "mcp",
    "--server",
    "https://gateway.example",
    "--workspace",
    "acme",
  ]);
  // the saved login outside a pod is a person's: the server is told to act as an agent or not at all
  assert.deepEqual(outside.env, [
    { name: "FACTORY_GATEWAY_LABEL", value: "claude" },
    { name: "GATEWAY_ROLE", value: "agent" },
    { name: "GATEWAY_BOARD", value: "design" },
  ]);
  // a directory of that name is not the wrapper
  mkdirSync(path.join(tempDir("pod-dir-"), "factory-gateway"));
});

/** The environment of the board\'s own MCP server, as a session of a thread is given it. */
const envOf = (r: Rig) =>
  (
    r.runner.mcpServers("team:m1") as {
      env: { name: string; value: string }[];
    }[]
  )[0]!.env;

// The label in the entry is the agent's own, not a name the board returned for another.
test("5.4 the label in the entry is the agent's own: two runners of one pod hand over two labels", async () => {
  const a = rig({ profile: "pod-claude" });
  await a.start();
  assert.equal(envOf(a)[0]!.value, "pod-claude");
  const b = rig({ harness: "codex", profile: "pod-codex" });
  await b.start();
  assert.equal(envOf(b)[0]!.value, "pod-codex");
  // a thread of a channel is not the agent's own conversation: no review is attached to it
  assert.ok(!envOf(b).some((e) => e.name === "GATEWAY_THREAD"));
});

test("5.5 the runner's A2A card claims no capability it does not serve: `capabilities` is empty", async () => {
  const r = rig();
  await r.start();
  assert.deepEqual(
    agentCard(r.runner.identity, {
      listen: "owner",
      cwd: "/",
      repositories: [],
      version: "1.0.0",
    }).capabilities,
    {},
  );
});

// ---- the model a message asks for ------------------------------------------------------------------

/** What the newest heartbeat says the agent offers. */
const offeredBy = (r: Rig) => r.fake.heartbeats.at(-1)?.info.models;
const answered = async (r: Rig, text: string, more = {}) => {
  const m = r.fake.say(text, more);
  await waitFor(
    () =>
      r.fake
        .runs(m.id)
        .some(
          ({ labels }) => labels["run.of"] === m.id && labels.run !== "running",
        ),
    { timeoutMs: 24_000, what: `the answer to "${text}"` },
  );
  return m;
};
const SAYS = { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "done" };
const askedOn = (r: Rig) =>
  r.prompts().map(({ model, effort }) => [model, effort]);

test("an agent says which models it offers and how hard each may think, before anybody writes to it; one that names none says so", async () => {
  const r = await rig({ harness: "codex" }).start();
  await waitFor(() => offeredBy(r), { what: "the models in the heartbeat" });
  const { current, offered } = offeredBy(r);
  assert.equal(current, "gpt-9-codex");
  assert.deepEqual(
    offered.map((m: Json) => [
      m.id,
      m.name,
      m.effort,
      m.efforts.map((e: Json) => e.id),
    ]),
    [
      ["gpt-9-codex", "9 Codex", "medium", ["medium", "low", "high"]],
      ["gpt-9-mini", "9 Mini", "medium", ["medium", "low"]],
    ],
  );
  assert.equal(r.prompts().length, 0, "the agent was asked nothing");
  assert.deepEqual(savedSessions(r), []);
  const none = await rig({ harness: "antigravity" }).start();
  assert.equal(offeredBy(none), null);
});

test("a message is answered by the model its labels name; the conversation stays on it, also when it is opened again; another conversation is not", async () => {
  const r = await rig({ env: SAYS }).start();
  const m = await answered(r, "one", {
    labels: { model: "sonnet[1m]", effort: "high" },
  });
  await answered(r, "two", { re: m.id });
  dropConnections(r);
  await answered(r, "three", { re: m.id });
  await answered(r, "four", { re: m.id, labels: { model: "haiku" } });
  await answered(r, "elsewhere");
  assert.deepEqual(askedOn(r), [
    ["sonnet[1m]", "high"],
    ["sonnet[1m]", "high"],
    ["sonnet[1m]", "high"],
    ["haiku", null],
    ["default", "default"],
  ]);
});

test("a model the agent does not offer is never replaced by another: the run fails and says which", async () => {
  const r = await rig({ env: SAYS }).start();
  const m = await answered(r, "go", { labels: { model: "gone-1" } });
  const run = r.fake.runs(m.id)[0];
  assert.equal(run.labels.run, "failed");
  assert.match(run.text, /Claude Code does not offer the model "gone-1"/);
  assert.equal(r.prompts().length, 0);
});
