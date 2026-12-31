// The agent runner (packages/coordinator/src/agent/runner.ts) through the combinations nobody named: a runner killed and started
// again, a write that fails or whose answer is lost, Stop at every point of a run, an owner's answer to
// a question that is gone, a token that expired, a sign-in card that is answered early or wrongly.
// Each case is a scenario of the lifecycle that the happy paths
// (test/agent.test.ts) do not reach.
//
// The board is in memory (test/fake-board.ts) because a real one cannot be made to lose a
// response or die between two writes; the coding agent is the fake ACP agent (test/fake-acp.ts)
// and the sign-in CLI the fake one (test/fake-login.ts), real child processes both.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { contextText } from "@clankerlabs/coordinator/agent/prompt";
import { SavedState } from "@clankerlabs/coordinator/agent/saved-state";
import { AgentRunner } from "@clankerlabs/coordinator/agent/runner";
import { MAX_HOPS } from "@clankerlabs/coordinator/agent/hops";
import { WORKING } from "@clankerlabs/coordinator/agent/text";
import { chooseOption } from "@clankerlabs/coordinator/agent/permission";
import { createClient } from "@clankerlabs/coordinator/client/client";
import { loginSpec, runLogin } from "@clankerlabs/coordinator/agent/login";
import { standIn, sleep, tempDir, waitFor } from "@clankerlabs/common/testing";
import type { RunnerOptions } from "@clankerlabs/coordinator/agent/runner";
import type { Json } from "@clankerlabs/common/testing";
import {
  client as http,
  fakeAcpEnv,
  projectRoot,
  testServer,
  watchAcpViolations,
} from "./helpers.ts";
import { FakeBoard } from "./fake-board.ts";
import type { CardPrompt } from "../../../packages/coordinator/src/agent/login.ts";

const FAKE = path.join(projectRoot, "test", "fake-acp.ts");
const FAKE_LOGIN = path.join(projectRoot, "test", "fake-login.ts");

// The environment the fake agent and the fake sign-in CLI read is process.env at the time a child is
// spawned: each rig sets what it needs and restores it.
const touched: [string, string | undefined][] = [];
function setEnv(
  env:
    | Record<string, string>
    | { FAKE_ACP_LOG: string; FAKE_ACP_MODE: string; FAKE_CREDS: string }
    | { FAKE_STATUS_DELAY_MS: string },
) {
  for (const [k, v] of Object.entries(env)) {
    touched.push([k, process.env[k]]);
    process.env[k] = v;
  }
}
function restoreEnv() {
  while (touched.length) {
    const [k, v] = touched.pop()!;
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
const rigs: { dispose: () => Promise<void> }[] = [];
// Every line the runner and the fake agent write is checked against the official schema.
const noViolations = watchAcpViolations();
after(async () => {
  for (const r of rigs) await r.dispose();
  restoreEnv();
  noViolations();
});

/**
 * A board, a runner on it and the fake agent. `shared` (from an earlier rig) is a restart: the same
 * board and the same state directory, a new runner.
 */
type Rig = ReturnType<typeof rig>;

function rig({
  env = {},
  runner: extra = {},
  shared,
  login,
}: {
  env?: Record<string, string>;
  runner?: Partial<RunnerOptions>;
  shared?: { fake: FakeBoard; dir: string; log: string };
  login?: RunnerOptions["login"];
} = {}) {
  const fake = shared?.fake ?? new FakeBoard();
  const dir = shared?.dir ?? tempDir("runner-");
  const log = shared?.log ?? path.join(dir, "prompts.jsonl");
  if (!shared) writeFileSync(log, "");
  setEnv(fakeAcpEnv({ FAKE_ACP_LOG: log, ...env }));
  const client = fake.client();
  const runner = new AgentRunner({
    client: standIn(client),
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
    log: (m) => process.env.AGENT_TEST_LOG && console.error("[runner]", m),
    ...extra,
  });
  const r = {
    fake,
    dir,
    log,
    runner,
    loop: null as Promise<void> | null,
    loopEnded: null as Promise<unknown> | null,
    prompts: () =>
      readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    async start() {
      await runner.start();
      r.loop = runner.loop();
      r.loopEnded = r.loop!.then(
        () => null,
        (e: unknown) => e,
      );
      return r;
    },
    /** A process that is gone: nothing more is written, its agent is killed. */
    crash() {
      fake.crash(client);
      runner.stopped = true;
      for (const t of runner.threads.values())
        t.session.conn?.child.kill("SIGKILL");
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
const restart = (r: Rig, opts = {}) => rig({ ...opts, shared: r });

const closedReplies = (fake: FakeBoard, root: string) =>
  fake
    .thread(root)
    .filter(
      (m: { by: { profile: unknown }; text: string }) =>
        m.by.profile === fake.profile &&
        /that question is closed/i.test(m.text),
    );
const stateFile = (r: Rig) => path.join(r.dir, "alice.pod.json");
const contextOf = (runner: AgentRunner) =>
  contextText(runner.identity, runner.workspace, runner.ownPlace);
const logged = (runner: AgentRunner, re: RegExp) =>
  runner.lines.lines.some((l) => re.test(l.line));

// ---- 3: a run's life --------------------------------------------------------------------------------

test("3.1 a runner that died mid-run: the next start ends its run `interrupted`, closes its question, and says so on the feed", async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("please run the tests");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  r.crash();

  const r2 = restart(r);
  await r2.start();
  const run = r.fake.runs(m.id)[0];
  assert.equal(
    run.labels.run,
    "failed",
    "no run is left `running` for a runner that is gone",
  );
  assert.equal(run.labels["run.reason"], "interrupted");
  assert.match(run.text, /interrupted: the agent restarted/);
  assert.equal(
    r.fake.get(ask.id).labels.answer,
    "expired",
    "its question is closed, with the label an expired one has",
  );
  const finished = r.fake.activities.find(
    (a: { kind: string; run: unknown }) =>
      a.kind === "run.finished" && a.run === run.id,
  );
  assert.ok(finished, "the feed hears how it ended");
  assert.equal(finished.state, "failed");
  assert.match(finished.error, /interrupted/);

  // The message is not run a second time (its run is on the board, ended), and a late `allow` to the
  // question that is gone is answered as closed: it never starts a run.
  await sleep(300);
  assert.equal(r.fake.runs(m.id).length, 1);
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => closedReplies(r.fake, m.id)[0], {
    timeoutMs: 18_000,
    what: "the closed-question reply",
  });
  assert.equal(r.prompts().length, 1, "nothing asked the agent again");
  assert.equal(r.fake.runs(m.id).length, 1);
});

test("3.1 a run that was not asking is reaped too (no question under it)", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "hang" } });
  await r.start();
  const m = r.fake.say("long job");
  await waitFor(() => r.fake.runs(m.id)[0]?.text.startsWith("working"), {
    timeoutMs: 18_000,
    what: "the answer to start",
  });
  r.crash();
  const r2 = restart(r, { env: { FAKE_ACP_MODE: "ask" } });
  await r2.start();
  assert.equal(r.fake.runs(m.id)[0].labels.run, "failed");
  assert.equal(r.fake.runs(m.id)[0].labels["run.reason"], "interrupted");
  assert.match(
    r.fake.runs(m.id)[0].text,
    /^working/,
    "what it had written stays",
  );
});

test("3.1 a thread that cannot be read at the start does not keep its run `running`: the reap is tried again", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "hang" } });
  await r.start();
  const m = r.fake.say("long job");
  await waitFor(() => r.fake.runs(m.id)[0]?.text.startsWith("working"), {
    timeoutMs: 18_000,
    what: "the answer to start",
  });
  r.crash();
  r.fake.failing(
    { method: "GET", path: new RegExp(`^/messages/${m.id}$`) },
    { status: 503, times: 1 },
  );
  await restart(r).start();
  assert.equal(
    r.fake.runs(m.id)[0].labels.run,
    "failed",
    "no run is left `running` for a runner that is gone",
  );
});

test("3.1 more runs left open than one page of threads are all ended", async () => {
  const r = rig();
  const left = r.fake.leaveRunning(230);
  await r.start();
  const still = left.filter(
    (m: { id: unknown }) => r.fake.runs(m.id)[0]?.labels.run === "running",
  );
  assert.equal(
    still.length,
    0,
    "every run a dead runner left is ended, not just the newest 200",
  );
});

test("a graceful stop leaves no run `running`", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "hang" } });
  await r.start();
  const m = r.fake.say("long job");
  await waitFor(() => r.fake.runs(m.id)[0]?.text.startsWith("working"), {
    timeoutMs: 18_000,
    what: "the answer to start",
  });
  await r.runner.stop();
  assert.notEqual(
    r.fake.runs(m.id)[0].labels.run,
    "running",
    "the end of the run is written before stop() returns",
  );
});

test("3.2 a message queued behind a long run survives the runner's death: it is answered after the restart, and the run that was under way is not run again", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "hang" }, runner: { maxThreads: 1 } });
  await r.start();
  const first = r.fake.say("long job");
  await waitFor(() => r.fake.runs(first.id)[0]?.text.startsWith("working"), {
    timeoutMs: 18_000,
    what: "the first run",
  });
  const second = r.fake.say("and this next");
  await sleep(400); // the runner has read it from the feed and queued it
  assert.equal(r.fake.runs(second.id).length, 0, "it waits for the one thread");
  r.crash();

  const r2 = restart(r, { env: { FAKE_ACP_MODE: "ask" } });
  await r2.start();
  const ask = await waitFor(() => r.fake.asks(second.id)[0], {
    timeoutMs: 18_000,
    what: "the queued message to be answered",
  });
  assert.ok(ask);
  assert.match(r.prompts().at(-1).text, /and this next/);
  assert.equal(
    r.fake.runs(first.id).length,
    1,
    "the first message has its one run, ended as interrupted",
  );
  assert.equal(r.fake.runs(first.id)[0].labels["run.reason"], "interrupted");
});

test('3.2 a read of the run that fails is not "no run": the message is not run a second time after a restart', async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("please run the tests");
  await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  r.crash();

  // The restarted runner meets the message again while the board refuses every read of its run.
  r.fake.failing(
    { method: "GET", path: /^\/posts\// },
    { status: 503, times: 99 },
  );
  const r2 = restart(r);
  await r2.start();
  await waitFor(
    () =>
      r.fake.calls.some(
        (c: { method: string; path: string }) =>
          c.method === "GET" && /^\/posts\//.test(c.path),
      ),
    { timeoutMs: 18_000, what: "the read of the run" },
  );
  await sleep(600);
  assert.equal(
    r.prompts().length,
    1,
    "a failed read is a retry, never a second prompt",
  );
  assert.equal(r.fake.runs(m.id).length, 1);
});

test("3.2 a message whose turn failed on a refused read is tried again by the same runner, with no restart", async () => {
  const r = rig();
  r.fake.failing(
    { method: "GET", path: /^\/posts\// },
    { status: 503, times: 1 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the message to be answered after the refused read",
  });
  assert.ok(ask);
  assert.equal(r.prompts().length, 1);
  assert.equal(r.fake.runs(m.id).length, 1);
});

test("3.2 the run's first post is idempotent: a write that landed but whose answer was lost does not make a second run", async () => {
  const r = rig();
  r.fake.failing(
    {
      method: "POST",
      path: /^\/messages$/,
      when: (b: { labels: { run: string } | null }) =>
        b.labels?.run === "running",
    },
    { status: 503, after: true, times: 1 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the run to carry on",
  });
  assert.ok(ask);
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the run to end",
  });
  assert.equal(r.fake.runs(m.id).length, 1, "one run, not an orphan beside it");
  assert.equal(r.prompts().length, 1);
});

test("3.2 a message the board refuses for good (a 4xx starting its run) is parked: the saved place moves past it, and no restart reads it again", async () => {
  const r = rig();
  const starts = () =>
    r.fake.calls.filter(
      (c: {
        method: string;
        path: string;
        body: { labels: { run: string } | null } | null;
      }) =>
        c.method === "POST" &&
        c.path === "/messages" &&
        c.body?.labels?.run === "running",
    ).length;
  r.fake.failing(
    {
      method: "POST",
      path: /^\/messages$/,
      when: (b: { labels: { run: string } | null }) =>
        b.labels?.run === "running",
    },
    { status: 404, times: 99 },
  );
  await r.start();
  const m = r.fake.say("go");
  await waitFor(() => starts() >= 1, {
    timeoutMs: 18_000,
    what: "the run's start to be refused",
  });
  r.fake.say("not for the agent", { channel: "elsewhere" }); // moves the feed on
  const saved = () =>
    Number(JSON.parse(readFileSync(stateFile(r), "utf8")).cursor);
  await waitFor(() => saved() >= Number(m.id), {
    timeoutMs: 18_000,
    what: "the saved place to pass the parked message",
  });
  await sleep(200);
  assert.equal(starts(), 1, "a refusal for good is not tried again");
  assert.ok(
    logged(r.runner, new RegExp(`event ${m.id} parked`)),
    "its outcome is recorded once",
  );
  r.crash();
  await restart(r).start();
  await sleep(400);
  assert.equal(starts(), 1, "the restart does not read it again");
});

test("3.3 a message too old to be answered gets a visible reply saying so, not silence", async () => {
  const r = rig();
  await r.start();
  const old = r.fake.say("hello?", { at: Date.now() - 11 * 60_000 });
  const reply = await waitFor(() => r.fake.runs(old.id)[0], {
    timeoutMs: 18_000,
    what: "a reply to the old message",
  });
  assert.match(reply.text, /skipped/i);
  assert.equal(reply.labels.run, "failed");
  assert.equal(reply.labels["run.reason"], "skipped");
  assert.equal(r.prompts().length, 0, "the agent was not asked");
});

test("3.4 the end of a run is retried, not swallowed: a label that fails twice is set the third time", async () => {
  const r = rig();
  r.fake.failing(
    {
      method: "POST",
      path: /\/labels$/,
      when: (b: { set: { run: string } | null }) => b.set?.run === "done",
    },
    { status: 503, times: 2 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the run to be labelled done",
  });
});

test("3.4 an end that cannot be written is recorded in the runner's log", async () => {
  const r = rig();
  r.fake.failing(
    {
      method: "POST",
      path: /\/labels$/,
      when: (b: { set: { run: string } | null }) => b.set?.run === "done",
    },
    { status: 503, times: 99 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => logged(r.runner, /could not (set|write).*(label|end)/i), {
    timeoutMs: 18_000,
    what: "the failure in the log",
  });
});

test("3.4 a run whose end label the board refuses stays the runner's (unsettled), and the label is tried again on the heartbeat tick until it lands", async () => {
  const r = rig({ runner: { beatMs: 50 } });
  const rule = r.fake.failing(
    {
      method: "POST",
      path: /\/labels$/,
      when: (b: { set: { run: string } | null }) => b.set?.run === "done",
    },
    { status: 503, times: 99 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  const runId = r.fake.runs(m.id)[0].id;
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.runner.runs.get(runId)?.state === "unsettled", {
    timeoutMs: 18_000,
    what: "the run to be held unsettled",
  });
  assert.equal(
    r.fake.runs(m.id)[0].labels.run,
    "running",
    "the board has not taken the end yet",
  );
  assert.equal(
    r.fake.activities.filter(
      (a: { kind: string; run: unknown }) =>
        a.kind === "run.finished" && a.run === runId,
    ).length,
    0,
    "the feed hears of the end once it is on the board",
  );
  rule.left = 0; // the board takes writes again
  await waitFor(() => r.fake.runs(m.id)[0].labels.run === "done", {
    timeoutMs: 18_000,
    what: "the label to land on a later tick",
  });
  await waitFor(() => !r.runner.runs.has(runId), {
    timeoutMs: 18_000,
    what: "the run to be let go",
  });
  const finished = await waitFor(
    () =>
      r.fake.activities.filter(
        (a: { kind: string; run: unknown }) =>
          a.kind === "run.finished" && a.run === runId,
      ),
    { timeoutMs: 18_000, what: "the feed's line" },
  );
  assert.equal(finished.length, 1);
  assert.equal(finished[0].state, "done");
});

test("3.4 a runner that dies with a run's end label unsettled: the next start ends it, and the feed hears of that run once", async () => {
  const r = rig();
  const rule = r.fake.failing(
    {
      method: "POST",
      path: /\/labels$/,
      when: (b: { set: { run: string } | null }) => b.set?.run === "done",
    },
    { status: 503, times: 99 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  const runId = r.fake.runs(m.id)[0].id;
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => logged(r.runner, /could not set the label of run/), {
    timeoutMs: 18_000,
    what: "the end label to fail",
  });
  await sleep(300);
  r.crash();
  rule.left = 0;
  await restart(r).start();
  assert.equal(r.fake.runs(m.id)[0].labels.run, "failed");
  assert.equal(r.fake.runs(m.id)[0].labels["run.reason"], "interrupted");
  assert.equal(
    r.fake.activities.filter(
      (a: { kind: string; run: unknown }) =>
        a.kind === "run.finished" && a.run === runId,
    ).length,
    1,
    "one run.finished, not one per runner",
  );
});

test("3.4 an answered question whose label the board refuses is labelled on a later heartbeat tick, never left for the next start to call `expired`", async () => {
  const r = rig({ runner: { beatMs: 50 } });
  const rule = r.fake.failing(
    {
      method: "POST",
      path: /\/labels$/,
      when: (b: { set: { answer: unknown } | null }) =>
        b.set?.answer !== undefined,
    },
    { status: 503, times: 99 },
  );
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the run to end",
  });
  assert.equal(r.fake.get(ask.id).labels.answer, undefined);
  rule.left = 0;
  await waitFor(() => r.fake.get(ask.id).labels.answer === "allow", {
    timeoutMs: 18_000,
    what: "the question's label to land",
  });
});

test("3.5 an answer whose later part could not be posted ends `failed: truncated`, never `done`", async () => {
  const r = rig();
  r.fake.failing(
    {
      method: "POST",
      path: /^\/messages$/,
      when: (b: { labels: { "run.part": unknown } }) =>
        b.labels?.["run.part"] !== undefined,
    },
    { status: 500, times: 99 },
  );
  await r.start();
  const m = r.fake.say("x".repeat(9500));
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("allow", { re: ask.id });
  const run = await waitFor(
    () =>
      r.fake.runs(m.id)[0]?.labels.run === "running"
        ? null
        : r.fake.runs(m.id)[0],
    { timeoutMs: 24_000, what: "the run to end" },
  );
  assert.equal(run.labels.run, "failed");
  assert.equal(run.labels["run.reason"], "truncated");
});

test("3.7 an answer to a question that is gone is answered `that question is closed` and never starts a run", async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
  });
  assert.equal(r.prompts().length, 1);
  r.fake.say("allow", { re: ask.id }); // too late: the question was answered
  await waitFor(() => closedReplies(r.fake, m.id)[0], {
    timeoutMs: 18_000,
    what: "the closed-question reply",
  });
  await sleep(300);
  assert.equal(r.prompts().length, 1, "the agent was not asked again");
  assert.equal(r.fake.runs(m.id).length, 1, "and there is no second run");
});

test("3.7 a reply to a question that is only now being registered is kept for it, not called closed", async () => {
  const r = rig({ login: loginSpec("claude") });
  await r.start();
  // The owner answers the permission question the moment it appears, before the runner's post answers.
  r.fake.onPost = (m: Json, fake: FakeBoard) => {
    if (m.labels.ask === "permission") fake.say("allow", { re: m.id });
  };
  r.fake.postDelayMs = (b: { labels: { ask: string } | null }) =>
    b.labels?.ask === "permission" ? 120 : 0;
  const m = r.fake.say("go");
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the run to be allowed and end",
  });
  assert.equal(closedReplies(r.fake, m.id).length, 0);
  assert.equal(r.prompts().length, 1);
});

test("3.7 a `yes` under the agent's answer is the conversation going on, not a closed question (guard)", async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("allow", { re: ask.id });
  const run = await waitFor(
    () =>
      r.fake.runs(m.id)[0]?.labels.run === "done" ? r.fake.runs(m.id)[0] : null,
    { timeoutMs: 18_000 },
  );
  r.fake.say("yes", { re: run.id }); // a reply to the answer itself
  await waitFor(() => r.prompts().length === 2, {
    timeoutMs: 18_000,
    what: "the reply to be run",
  });
  assert.equal(closedReplies(r.fake, m.id).length, 0);
});

test("3.1 the reaper's own questions to the real board: its runs and questions are found by label and author", async () => {
  const ws = "reap1";
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  const dir = tempDir("real-reap-");
  const log = path.join(dir, "prompts.jsonl");
  writeFileSync(log, "");
  setEnv({ FAKE_ACP_LOG: log, FAKE_ACP_MODE: "ask", FAKE_CREDS: "" });
  const board = async (
    as: string,
    method: string,
    p: string,
    body?: { channel: string; text: string },
  ) => {
    const res = await fetch(`${srv.url}/b/${ws}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${as}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.text().then(JSON.parse);
  };
  const mk = () => {
    const client = createClient(
      standIn({
        server: srv.url,
        workspace: ws,
        agent: "alice.pod",
        root: dir,
        token: "",
      }),
    );
    const runner = new AgentRunner({
      client,
      command: process.execPath,
      args: [FAKE],
      cwd: dir,
      stateDir: dir,
      pollWaitMs: 300,
      flushMs: 80,
      podFile: null,
    });
    rigs.push({ dispose: () => runner.stop().catch(() => {}) });
    return { client, runner };
  };
  const a = mk();
  await a.runner.start();
  const loop = a.runner.loop();
  const asked = (
    await board("alice", "POST", "/messages", {
      channel: "agents/alice/pod",
      text: "please run the tests",
    })
  ).message;
  const ask = await waitFor(
    async () =>
      (await board("alice", "GET", `/messages/${asked.id}`)).replies.find(
        (x: { labels: { ask: string } }) => x.labels.ask === "permission",
      ),
    { timeoutMs: 24_000, what: "the question" },
  );
  // the process dies: nothing more reaches the board, its agent is gone
  a.runner.stopped = true;
  a.client.board = () => Promise.reject(new Error("fetch failed"));
  a.client.api = () => Promise.reject(new Error("fetch failed"));
  for (const t of a.runner.threads.values())
    t.session.conn?.child.kill("SIGKILL");
  await loop.catch(() => {});

  const b = mk();
  await b.runner.start();
  const thread = (await board("alice", "GET", `/messages/${asked.id}`)).replies;
  const run = thread.find(
    (x: { labels: { run: unknown } }) => x.labels.run !== undefined,
  );
  assert.equal(run.labels.run, "failed");
  assert.equal(run.labels["run.reason"], "interrupted");
  assert.match(run.text, /interrupted: the agent restarted/);
  assert.equal(
    thread.find((x: { id: unknown }) => x.id === ask.id).labels.answer,
    "expired",
  );
  // and the message is not answered a second time by the new runner
  const loop2 = b.runner.loop();
  await sleep(500);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  b.runner.stopped = true;
  await loop2.catch(() => {});
});

// ---- 4: stopping and the agent's mode ---------------------------------------------------------------

test("4.1 Stop while the session is still opening is honoured: the prompt is never sent", async () => {
  const r = rig({ env: { FAKE_ACP_NEW_DELAY_MS: "700" } });
  await r.start();
  const m = r.fake.say("go");
  const run = await waitFor(() => r.fake.runs(m.id)[0], {
    timeoutMs: 18_000,
    what: "the run",
  });
  r.fake.say("stop", { re: run.id });
  const ended = await waitFor(
    () =>
      r.fake.runs(m.id)[0].labels.run === "running"
        ? null
        : r.fake.runs(m.id)[0],
    { timeoutMs: 18_000, what: "the run to end" },
  );
  assert.equal(ended.labels.run, "canceled");
  assert.equal(r.prompts().length, 0, "the agent was never asked");
});

test("4.1 Stop while a question waits answers it no and ends the run canceled (guard)", async () => {
  const r = rig();
  await r.start();
  const m = r.fake.say("go");
  const run = await waitFor(() => r.fake.runs(m.id)[0], { timeoutMs: 18_000 });
  const ask = await waitFor(() => r.fake.asks(m.id)[0], { timeoutMs: 18_000 });
  r.fake.say("stop", { re: run.id });
  const ended = await waitFor(
    () =>
      r.fake.runs(m.id)[0].labels.run === "running"
        ? null
        : r.fake.runs(m.id)[0],
    { timeoutMs: 18_000, what: "the run to end" },
  );
  assert.equal(ended.labels.run, "canceled");
  assert.equal(r.fake.get(ask.id).labels.answer, "cancel");
});

test("4.2 a turn the runner ends itself (a question with no way to say no) reads `ending` when the session is told to stop, not `running`", async () => {
  const r = rig({ env: { FAKE_ACP_OPTIONS: "allow-only" } });
  await r.start();
  const told: string[] = [];
  const kill = r.runner.killIfIgnored.bind(r.runner);
  r.runner.killIfIgnored = (run) => {
    told.push(run.state);
    return kill(run);
  };
  const m = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  r.fake.say("deny", { re: ask.id });
  const ended = await waitFor(
    () =>
      r.fake.runs(m.id)[0].labels.run === "running"
        ? null
        : r.fake.runs(m.id)[0],
    { timeoutMs: 18_000, what: "the run to end" },
  );
  assert.equal(ended.labels.run, "failed");
  assert.match(ended.text, /no way to say no/);
  assert.deepEqual(told, ["ending"], "the abort is a move of the run");
});

test("4.5 Stop that arrives while the sign-in is being checked stops the run: no prompt on the retry", async () => {
  const creds = path.join(tempDir("creds-"), "creds");
  const login = {
    ...loginSpec("claude"),
    ready: "code",
    status: { command: process.execPath, args: [FAKE_LOGIN, "status"] },
    login: { command: process.execPath, args: [FAKE_LOGIN, "device"] },
  };
  const r = rig({
    env: {
      FAKE_CREDS: creds,
      FAKE_DEVICE_MS: "150",
      FAKE_STATUS_DELAY_MS: "0",
    },
    login,
  });
  await r.start();
  setEnv({ FAKE_STATUS_DELAY_MS: "900" }); // from here the status check after the sign-in is slow
  const m = r.fake.say("go");
  const run = await waitFor(() => r.fake.runs(m.id)[0], { timeoutMs: 18_000 });
  await waitFor(() => r.fake.asks(m.id, "login")[0], {
    timeoutMs: 18_000,
    what: "the sign-in card",
  });
  await sleep(450); // the CLI has finished; the runner is checking that it is signed in
  r.fake.say("stop", { re: run.id });
  const ended = await waitFor(
    () =>
      r.fake.runs(m.id)[0].labels.run === "running"
        ? null
        : r.fake.runs(m.id)[0],
    { timeoutMs: 24_000, what: "the run to end" },
  );
  assert.equal(ended.labels.run, "canceled");
  assert.equal(r.prompts().length, 0, "the turn did not run after Stop");
});

// `at-once`: the move is read together with the answer it follows, as on a busy computer. The turn is over all the same.
for (const between of ["", "at-once"])
  test(`4.6 a session that moved to another mode between turns is moved back, and the turn runs in the mode the runner works in${between && " (told with the answer)"}`, async () => {
    const record = path.join(tempDir("acp-record-"), "record.jsonl");
    const r = rig({
      env: {
        FAKE_ACP_MODE: "switch",
        FAKE_ACP_RECORD: record,
        FAKE_ACP_BETWEEN: between,
      },
    });
    await r.start();
    const m = r.fake.say("one");
    await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
      timeoutMs: 18_000,
    });
    await sleep(250); // the adapter says, between turns, that it moved to bypassPermissions
    r.fake.say("two", { re: m.id });
    await waitFor(() => r.fake.runs(m.id)[1], {
      timeoutMs: 18_000,
      what: "the second run",
    });
    const second = await waitFor(
      () =>
        r.fake.runs(m.id)[1].labels.run === "running"
          ? null
          : r.fake.runs(m.id)[1],
      { timeoutMs: 18_000, what: "the second run to end" },
    );
    assert.equal(second.labels.run, "done");
    assert.equal(r.prompts().length, 2);
    const sent = readFileSync(record, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const moves = sent.filter((x) => x.method === "session/set_mode");
    assert.equal(moves.length, 1, "one request moved it back");
    assert.equal(moves[0].params.modeId, "default");
    // the move came before the second prompt
    assert.ok(
      sent.indexOf(moves[0]) <
        sent.findLastIndex((x) => x.method === "session/prompt"),
    );
  });

test("4.6 a session that moved to another mode between turns and cannot be moved back is not run again", async () => {
  const r = rig({
    env: { FAKE_ACP_MODE: "switch", FAKE_ACP_SET_MODE: "refuse" },
  });
  await r.start();
  const m = r.fake.say("one");
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
  });
  await sleep(250);
  r.fake.say("two", { re: m.id });
  await waitFor(() => r.fake.runs(m.id)[1], {
    timeoutMs: 18_000,
    what: "the second run",
  });
  const failed = await waitFor(
    () =>
      r.fake.runs(m.id)[1].labels.run === "running"
        ? null
        : r.fake.runs(m.id)[1],
    { timeoutMs: 18_000, what: "the second run to end" },
  );
  assert.equal(failed.labels.run, "failed");
  assert.match(failed.text, /bypassPermissions/);
  assert.match(failed.text, /could not be moved/);
  assert.equal(
    r.prompts().length,
    1,
    "the second prompt was not sent into a session that may not ask",
  );
});

test("4.3 `always` is session-scoped (guard, not reproduced): the runner keeps no allowance of its own, and a /new session asks again", () => {
  const opts = [
    { optionId: "o", name: "Yes", kind: "allow_once" },
    { optionId: "a", name: "Yes, and do not ask again", kind: "allow_always" },
  ];
  // What `always` means is the adapter's: the card shows each choice's own name, and this runner stores no allowance.
  assert.equal(chooseOption(opts, "allow_session").option!.optionId, "a");
  assert.equal(chooseOption(opts, "allow").option!.optionId, "o");
  const r = rig();
  const state = new SavedState("alice.pod", r.dir);
  state.keepSession("k", "s1");
  state.save("1", () => false);
  const saved = JSON.parse(readFileSync(stateFile(r), "utf8"));
  assert.deepEqual(
    Object.keys(saved).sort(),
    ["cursor", "sessions", "sessionsAt"],
    "no permission is persisted: the feed cursor, the sessions and when each was last used",
  );
});

// ---- 5: the token ------------------------------------------------------------------------------------

for (const status of [401, 403]) {
  test(`5.1 a token the server refuses (${status}) ends the loop with an error, so the pod's supervisor starts it again with a fresh one`, async () => {
    const r = rig();
    await r.runner.start();
    r.fake.eventsStatus = status;
    const out = await Promise.race([
      r.runner.loop().then(
        () => "returned",
        (e) => e,
      ),
      sleep(2500).then(() => "still looping"),
    ]);
    assert.ok(out instanceof Error, `the loop was ${out}`);
    assert.match(out.message, new RegExp(String(status)));
  });
}

test("5.2 a server that is merely down or failing (5xx) does not end the loop (guard)", async () => {
  const r = rig();
  await r.runner.start();
  r.fake.eventsStatus = 503;
  const out = await Promise.race([
    r.runner.loop().then(
      () => "returned",
      (e) => e,
    ),
    sleep(600).then(() => "still looping"),
  ]);
  assert.equal(out, "still looping");
  r.runner.stopped = true;
});

test("5.3 a heartbeat that fails is counted and reported, and the count ends when one succeeds", async () => {
  const r = rig();
  await r.runner.start();
  r.fake.heartbeatStatus = 500;
  for (let i = 0; i < 3; i++) await r.runner.heartbeat();
  assert.equal(r.runner.beats.failures, 3);
  assert.ok(
    logged(r.runner, /heartbeat/i),
    "the owner's log says the heartbeat fails",
  );
  r.fake.heartbeatStatus = 200;
  await r.runner.heartbeat();
  assert.equal(r.runner.beats.failures, 0);
  assert.ok(logged(r.runner, /heartbeat.*(back|recovered)/i));
});

// ---- 6: the sign-in card -----------------------------------------------------------------------------

const signedOut = () => path.join(tempDir("creds-"), "creds");
const claudeLogin = () => ({
  ...loginSpec("claude"),
  status: { command: process.execPath, args: [FAKE_LOGIN, "status"] },
  login: { command: process.execPath, args: [FAKE_LOGIN, "login"] },
});

test("6.1 the card is posted when the CLI has printed its paste prompt, not after a fixed wait: a slow prompt still gets a code field", async () => {
  const dir = tempDir("login-");
  const env = {
    ...process.env,
    FAKE_CREDS: path.join(dir, "creds"),
    FAKE_LOGIN_CODE: "good#code",
    FAKE_PROMPT_DELAY_MS: "2300",
  };
  const prompts: CardPrompt[] = [];
  const r = await runLogin(claudeLogin(), {
    env,
    cwd: dir,
    timeoutMs: 8000,
    onPrompt: async (p) => void prompts.push(p),
    readSecret: async () => "good#code",
  });
  assert.equal(prompts.length, 1);
  assert.equal(
    prompts[0]!.needsSecret,
    true,
    "it waits for the CLI to ask for the code",
  );
  assert.deepEqual(r, { ok: true, detail: "signed in" });
});

test("6.2 a `sent` that arrives before the runner waits for it is kept, not taken for a new message", async () => {
  const creds = signedOut();
  const r = rig({
    env: { FAKE_CREDS: creds, FAKE_LOGIN_CODE: "good#code" },
    login: claudeLogin(),
  });
  await r.start();
  r.fake.onPost = (m: Json, fake: FakeBoard) => {
    if (m.labels.ask === "login") {
      fake.secrets.set(m.id, "good#code");
      fake.say("sent", { re: m.id, labels: { answer: "sent" } }); // the owner is quick: before the post even answers
    }
  };
  r.fake.postDelayMs = (b: { labels: { ask: string } | null }) =>
    b.labels?.ask === "login" ? 150 : 0;
  const m = r.fake.say("go");
  const card = await waitFor(() => r.fake.asks(m.id, "login")[0], {
    timeoutMs: 18_000,
    what: "the card",
  });
  await waitFor(() => r.fake.get(card.id).labels.answer === "done", {
    timeoutMs: 24_000,
    what: "the sign-in to finish",
  });
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the same message, answered",
  });
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.fake.runs(m.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
  });
  assert.equal(
    r.fake.runs(m.id).length,
    1,
    "`sent` did not start a run of its own",
  );
  assert.equal(closedReplies(r.fake, m.id).length, 0);
});

test("6.8 `allow` or `deny` said to a sign-in card is refused, not taken for a cancel", async () => {
  const creds = signedOut();
  const r = rig({
    env: { FAKE_CREDS: creds, FAKE_LOGIN_CODE: "good#code" },
    login: claudeLogin(),
  });
  await r.start();
  const m = r.fake.say("go");
  const card = await waitFor(() => r.fake.asks(m.id, "login")[0], {
    timeoutMs: 18_000,
    what: "the card",
  });
  r.fake.say("allow", { re: card.id });
  await waitFor(
    () =>
      r.fake
        .thread(m.id)
        .find(
          (x: { by: { profile: string }; replyTo: unknown }) =>
            x.by.profile === "pod" && x.replyTo === card.id,
        ),
    { timeoutMs: 18_000, what: "the refusal" },
  );
  assert.equal(
    r.fake.runs(m.id)[0].labels.run,
    "running",
    "the run was not cancelled",
  );
  assert.equal(r.runner.signIn.state, "signing-in");
  // the sign-in still works afterwards
  r.fake.secrets.set(card.id, "good#code");
  r.fake.say("sent", { re: card.id, labels: { answer: "sent" } });
  await waitFor(() => r.fake.get(card.id).labels.answer === "done", {
    timeoutMs: 24_000,
    what: "the sign-in to finish",
  });
});

test("6.9 cancelling the run that is signing in does not fail the run waiting behind it: it signs in for itself", async () => {
  const creds = signedOut();
  const login = {
    ...claudeLogin(),
    ready: "code",
    login: { command: process.execPath, args: [FAKE_LOGIN, "device"] },
  };
  const r = rig({ env: { FAKE_CREDS: creds, FAKE_DEVICE_MS: "1800" }, login });
  await r.start();
  const a = r.fake.say("first");
  const cardA = await waitFor(() => r.fake.asks(a.id, "login")[0], {
    timeoutMs: 18_000,
    what: "the first card",
  });
  const b = r.fake.say("second");
  await sleep(300); // the second turn needs the same sign-in
  r.fake.say("stop", { re: r.fake.runs(a.id)[0].id });
  await waitFor(() => r.fake.runs(a.id)[0].labels.run === "canceled", {
    timeoutMs: 18_000,
    what: "the first run to be canceled",
  });
  assert.ok(cardA);
  const cardB = await waitFor(() => r.fake.asks(b.id, "login")[0], {
    timeoutMs: 18_000,
    what: "a card of its own for the second run",
  });
  assert.ok(cardB);
  const ask = await waitFor(() => r.fake.asks(b.id)[0], {
    timeoutMs: 30_000,
    what: "the second run to be signed in and ask",
  });
  r.fake.say("allow", { re: ask.id });
  await waitFor(() => r.fake.runs(b.id)[0]?.labels.run === "done", {
    timeoutMs: 18_000,
    what: "the second run to end",
  });
});

test("6.10 a sign-in that breaks outright resets the harness to `needs signing in`, not `signing in` for good", async () => {
  const creds = signedOut();
  const login = { ...claudeLogin(), login: null }; // runLogin cannot even start
  const r = rig({ env: { FAKE_CREDS: creds }, login: standIn(login) });
  await r.start();
  assert.equal(r.runner.signIn.state, "needed");
  const m = r.fake.say("go");
  await waitFor(
    () =>
      r.fake.runs(m.id)[0] && r.fake.runs(m.id)[0].labels.run !== "running"
        ? r.fake.runs(m.id)[0]
        : null,
    { timeoutMs: 18_000, what: "the run to end" },
  );
  assert.equal(r.fake.runs(m.id)[0].labels.run, "failed");
  assert.equal(r.runner.signIn.state, "needed");
  assert.equal(r.fake.heartbeats.at(-1).info.auth, "needed");
});

// ---- 6.4, 6.6: the secret the owner hands over (src/workspace/agent-login.ts) -----------------------------------------

let srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  srv = await testServer();
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
});

// A workspace with its board, `agents` registered as the pod does, and a sign-in question raised by `asker`.
async function raiseLogin(ws: string, agents: string[], asker: string) {
  await fetch(`${srv.url}/b`, {
    method: "POST",
    headers: {
      authorization: "Bearer alice",
      "content-type": "application/json",
    },
    body: JSON.stringify({ name: ws }),
  });
  const api = http(srv.url, ws);
  for (const id of agents)
    assert.equal(
      (await api("POST", `/agents/${id}/heartbeat?as=${id}`, {})).status,
      200,
    );
  const asked = await fetch(`${srv.url}/b/${ws}/messages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${asker}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      channel: `agents/${asker.split(".")[0]}/${asker.split(".")[1]}`,
      text: "sign me in",
      labels: { ask: "login" },
    }),
  }).then((r) => r.text().then(JSON.parse));
  return { api, ask: asked.message.id };
}

test("6.4 a sign-in code is for the agent that asked: a sibling agent of the same owner cannot read it", async () => {
  const { api, ask } = await raiseLogin(
    "secrets1",
    ["alice.pod", "alice.other"],
    "alice.pod",
  );
  assert.equal(
    (
      await api("POST", "/agents/alice.pod/login?as=alice", {
        ask,
        secret: "good#code",
      })
    ).status,
    200,
  );
  assert.equal(
    (await api("GET", `/agents/alice.other/login/${ask}?as=alice.other`))
      .status,
    404,
    "alice's other agent reads nothing",
  );
  assert.equal(
    (await api("GET", `/agents/bob.pod/login/${ask}?as=bob.pod`)).status,
    404,
  );
  assert.equal(
    (await api("GET", `/agents/alice.pod/login/${ask}?as=alice.pod`)).status,
    200,
  );
});

test("6.6 reading the code is safe to retry, and the agent says when it is done with it", async () => {
  const { api, ask } = await raiseLogin("secrets2", ["alice.pod"], "alice.pod");
  await api("POST", "/agents/alice.pod/login?as=alice", {
    ask,
    secret: "good#code",
  });
  const first = await api("GET", `/agents/alice.pod/login/${ask}?as=alice.pod`);
  const again = await api("GET", `/agents/alice.pod/login/${ask}?as=alice.pod`); // the first answer was lost on the way
  assert.equal(first.status, 200);
  assert.equal(
    again.status,
    200,
    "a second read within the window answers the same code",
  );
  assert.equal(again.data.secret, "good#code");
  assert.equal(
    (await api("DELETE", `/agents/alice.pod/login/${ask}?as=alice.pod`)).status,
    200,
    "the agent consumes it",
  );
  assert.equal(
    (await api("GET", `/agents/alice.pod/login/${ask}?as=alice.pod`)).status,
    404,
  );
});

test("6.4 the app hands the code to the OWNER's name (no agent in the path): it is kept for the agent that asked, nobody else's (guard)", async () => {
  const { api, ask } = await raiseLogin(
    "secrets3",
    ["alice.pod", "alice.other"],
    "alice.pod",
  );
  assert.equal(
    (await api("POST", "/agents/alice/login?as=alice", { ask, secret: "c" }))
      .status,
    200,
  );
  assert.equal(
    (await api("GET", `/agents/bob.pod/login/${ask}?as=bob.pod`)).status,
    404,
  );
  assert.equal(
    (await api("GET", `/agents/alice.other/login/${ask}?as=alice.other`))
      .status,
    404,
    "a sibling agent is not the one that asked",
  );
  assert.equal(
    (await api("GET", `/agents/alice.pod/login/${ask}?as=alice.pod`)).status,
    200,
  );
});

test("6.4 `coordinator agent secret` hands the code to the agent that asked, found from the asking message", async () => {
  const { api, ask } = await raiseLogin(
    "secrets4",
    ["alice.pod", "alice.other"],
    "alice.pod",
  );
  const person = createClient(
    standIn({
      server: srv.url,
      workspace: "secrets4",
      agent: "alice",
      root: tempDir("cli-"),
      token: "",
    }),
  );
  await person.submitAgentLogin(ask, "good#code");
  assert.equal(
    (await api("GET", `/agents/alice.other/login/${ask}?as=alice.other`))
      .status,
    404,
    "not the owner's other agent",
  );
  assert.equal(
    (await api("GET", `/agents/alice.pod/login/${ask}?as=alice.pod`)).data
      .secret,
    "good#code",
  );
});

test("WORKING is the text of a run that has no word yet (guard)", () => {
  assert.equal(WORKING, "_working…_");
});

test("the agent works in the pod's HQ when it is a directory of the pod's root, and reports repositories from the root", () => {
  const root = tempDir("agent-hq-");
  const hq = path.join(root, "hq-repo");
  mkdirSync(path.join(hq, ".git"), { recursive: true });
  mkdirSync(path.join(root, "other", ".git"), { recursive: true });
  const client = { options: {} };
  const at = (extra: Record<string, unknown>) =>
    new AgentRunner({
      client: standIn(client),
      stateDir: root,
      cwd: root,
      ...extra,
    });
  const withHq = at({ hq });
  assert.equal(withHq.workspace.cwd, root, "repositories are still the root's");
  assert.equal(withHq.workDir, hq);
  withHq.me = "alice.pod";
  const said = contextOf(withHq);
  assert.match(
    said,
    new RegExp(
      `Your working directory is ${hq.replaceAll("/", "\\/")}, the pod's HQ`,
    ),
  );
  assert.match(said, /AGENTS\.md/);
  // An HQ outside the root, the root itself, and none all leave the agent where it was.
  for (const odd of [
    tempDir("agent-elsewhere-"),
    root,
    "",
    path.join(root, ".."),
  ])
    assert.equal(
      at({ hq: odd }).workDir,
      root,
      `hq ${odd || "(none)"} is not used`,
    );
  const plain = at({});
  plain.me = "alice.pod";
  assert.match(
    contextOf(plain),
    /Your working directory is .*, and these repositories are directories in it/,
  );
});

// ---- 7: what an agent's answer may hold ----------------------------------------------------------------

// Made here, never written out: a key of the real shape in a file is what the credential scan refuses.
const KEY_BODY = "aB3dE5gH7jK9mN2pQ4rS6tU8vW1xY0zCfLnTqX";
const KEY = `ghp_${KEY_BODY}`;
/** Every text the runner sent to the board, in order: a board keeps each edit. */
const sent = (r: { fake: { calls: { body: { text: unknown } | null }[] } }) =>
  r.fake.calls
    .map((c: { body: { text: unknown } | null }) => c.body?.text)
    .filter((t: unknown) => typeof t === "string");
const ended = (r: Rig, m: { id: unknown }) =>
  waitFor(
    () =>
      ["running", undefined].includes(r.fake.runs(m.id)[0]?.labels.run)
        ? null
        : r.fake.runs(m.id)[0],
    { timeoutMs: 45_000, what: "the run to end" },
  );

test("7.1 a credential in an answer is redacted before it is sent, also while it is still being written", async () => {
  const r = rig({
    env: {
      FAKE_ACP_MODE: "say",
      FAKE_ACP_SAY: `I pushed with ${KEY} just now. Pass the bearer token in the header.`,
      FAKE_ACP_SAY_BY: "5",
    },
    runner: { flushMs: 10 },
  });
  await r.start();
  const m = r.fake.say("push it");
  const run = await ended(r, m);
  assert.equal(run.labels.run, "done");
  assert.equal(
    run.text,
    "I pushed with ghp_[redacted] just now. Pass the bearer token in the header.",
  );
  assert.ok(sent(r).length > 5, "the answer was shown as it grew");
  for (const t of sent(r))
    assert.ok(
      !t.includes(KEY_BODY.slice(0, 3)),
      `no part of the key was ever sent: ${t}`,
    );
});

test("7.2 a credential that lies across two parts of a long answer is redacted, and no part is lost", async () => {
  const filler = (n: number, c: string) =>
    `${c.repeat(79)}\n`.repeat(Math.ceil(n / 80)).slice(0, n);
  // One long line around the place a part is cut (9,000 characters), so the cut falls inside the key.
  const say = `${filler(4000, "a")}${"b".repeat(4980)} ${KEY} ${"c".repeat(3000)} the end`;
  const r = rig({
    env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: say, FAKE_ACP_SAY_BY: "700" },
    runner: { flushMs: 10 },
  });
  await r.start();
  const m = r.fake.say("a long one");
  assert.equal((await ended(r, m)).labels.run, "done");
  const whole = r.fake
    .thread(m.id)
    .filter(
      (x: { by: { profile: unknown } }) => x.by.profile === r.fake.profile,
    )
    .map((x: { text: unknown }) => x.text)
    .join("");
  assert.equal(whole, say.replace(KEY, "ghp_[redacted]"));
  for (const t of sent(r))
    assert.ok(
      !t.includes(KEY_BODY.slice(0, 4)) && !t.includes(KEY_BODY.slice(-4)),
      "neither end of the key was sent",
    );
});

test("7.3 an answer that stops in the middle of what may be a key is still written whole", async () => {
  const r = rig({
    env: {
      FAKE_ACP_MODE: "say",
      FAKE_ACP_SAY: "Such a token starts with ghp_abc",
      FAKE_ACP_SAY_BY: "4",
    },
    runner: { flushMs: 10 },
  });
  await r.start();
  const m = r.fake.say("how does it start?");
  assert.equal((await ended(r, m)).text, "Such a token starts with ghp_abc");
});

// ---- 8: agents that keep starting each other -------------------------------------------------------------

/** A message to this agent from a sibling of the same owner, written in a run of its own that stands at `hops`. */
function fromSibling(
  r: Rig,
  hops: number,
  { state = "running", at }: { state?: string; at?: number } = {},
) {
  const root = r.fake.say("something for the sibling", {
    channel: "agents/alice/other",
    at,
  });
  r.fake.post({
    re: root.id,
    text: "on it",
    labels: { run: state, "run.of": root.id, "run.hops": String(hops) },
    who: "sibling",
    at,
  });
  return r.fake.say("your turn", { who: "sibling" });
}
const hopsOf = (r: Rig, m: { id: unknown }) =>
  r.fake.runs(m.id)[0]?.labels["run.hops"];

test("8.1 a run says how many turns in a row agents started: 0 for a person, one more than the run it came from for an agent", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "ok" } });
  await r.start();
  const person = r.fake.say("hello");
  await ended(r, person);
  assert.equal(hopsOf(r, person), "0");
  const bare = r.fake.say("your turn", { who: "sibling" });
  await ended(r, bare);
  assert.equal(
    hopsOf(r, bare),
    "1",
    "an agent with no run of its own (a session its owner sits at)",
  );
  const under = fromSibling(r, 3);
  await ended(r, under);
  assert.equal(hopsOf(r, under), "4", "the run under way when it wrote");
  assert.equal(r.fake.asks(under.id).length, 0);
});

test("8.2 a run that has ended by the time its message is read still counts: the last one, not the longest there ever was", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "ok" } });
  await r.start();
  fromSibling(r, 9, { state: "done", at: Date.now() - 60_000 });
  const m = fromSibling(r, 2, { state: "done" });
  await ended(r, m);
  assert.equal(hopsOf(r, m), "3");
});

test("8.3 up to the limit nobody is asked; past it the owner is, before the agent hears anything, and `allow` starts the count over", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "ok" } });
  await r.start();
  const last = fromSibling(r, MAX_HOPS - 1, { state: "done" });
  await ended(r, last);
  assert.equal(
    r.fake.asks(last.id).length,
    0,
    "the last one of the ten just runs",
  );
  assert.equal(r.prompts().length, 1);
  const over = fromSibling(r, MAX_HOPS);
  const ask = await waitFor(() => r.fake.asks(over.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  assert.match(ask.text, /Keep going\?/);
  await sleep(200);
  assert.equal(r.prompts().length, 1, "the agent was not asked yet");
  // Another agent's yes is nobody's yes.
  r.fake.say("allow", { re: ask.id, who: "sibling" });
  await sleep(200);
  assert.equal(r.prompts().length, 1);
  r.fake.say("allow", { re: ask.id });
  const run = await ended(r, over);
  assert.equal(run.labels.run, "done");
  assert.equal(run.labels["run.hops"], "0");
  assert.equal(run.text, "ok");
  assert.equal(r.fake.get(ask.id).labels.answer, "allow");
  assert.equal(r.prompts().length, 2);
});

for (const [how, act, answer] of [
  ["`deny`", (r: Rig, ask: Json) => r.fake.say("deny", { re: ask.id }), "deny"],
  [
    "Stop",
    (r: Rig, _ask: Json, run: Json) => r.fake.say("stop", { re: run.id }),
    "cancel",
  ],
] as [string, (r: Rig, ask: Json, run: Json) => unknown, string][]) {
  test(`8.4 past the limit, ${how} ends the run and the agent is never asked`, async () => {
    const r = rig({ env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "ok" } });
    await r.start();
    const m = fromSibling(r, MAX_HOPS);
    const ask = await waitFor(() => r.fake.asks(m.id)[0], {
      timeoutMs: 18_000,
      what: "the question",
    });
    act(r, ask, r.fake.runs(m.id)[0]);
    const run = await ended(r, m);
    assert.equal(run.labels.run, "canceled");
    if (how !== "Stop")
      assert.match(
        run.text,
        /10 turns in a row between agents: write to me to go on/,
      );
    assert.equal(r.fake.get(ask.id).labels.answer, answer);
    assert.equal(r.prompts().length, 0);
    // The person writes: that is a new start, asked nothing.
    const next = r.fake.say("go on then");
    assert.equal((await ended(r, next)).labels.run, "done");
    assert.equal(hopsOf(r, next), "0");
  });
}

test("8.5 a runner that dies while it asks whether to go on: the next start closes the question and the run, and nothing runs", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "ok" } });
  await r.start();
  const m = fromSibling(r, MAX_HOPS);
  const ask = await waitFor(() => r.fake.asks(m.id)[0], {
    timeoutMs: 18_000,
    what: "the question",
  });
  r.crash();
  const r2 = restart(r);
  await r2.start();
  assert.equal(r.fake.runs(m.id)[0].labels["run.reason"], "interrupted");
  assert.equal(r.fake.get(ask.id).labels.answer, "expired");
  await sleep(200);
  assert.equal(r.prompts().length, 0);
});

test("8.6 a count that cannot be read is not a guess: the message is tried again, and answered once", async () => {
  const r = rig({ env: { FAKE_ACP_MODE: "say", FAKE_ACP_SAY: "ok" } });
  await r.start();
  r.fake.failing(
    { method: "GET", path: /^\/threads/ },
    { status: 503, times: 1 },
  );
  const m = fromSibling(r, 4);
  assert.equal((await ended(r, m)).labels["run.hops"], "5");
  assert.equal(r.fake.runs(m.id).length, 1);
});

test("a run that waits for its owner's answer holds no place: with one place, another thread is answered meanwhile, and the first goes on after the yes", async () => {
  const r = rig({
    env: { FAKE_ACP_OPTIONS: "real" },
    runner: { maxThreads: 1 },
  });
  await r.start();
  const first = r.fake.say("go");
  const ask = await waitFor(() => r.fake.asks(first.id)[0], {
    timeoutMs: 18_000,
    what: "the first question",
  });
  const second = r.fake.say("go too");
  const other = await waitFor(() => r.fake.asks(second.id)[0], {
    timeoutMs: 18_000,
    what: "the second thread's own question",
  });
  assert.equal(
    r.runner.places.taken,
    0,
    "two runs wait and neither holds the place",
  );
  assert.ok(
    r.runner.questions.keepAwake.child,
    "the host is shown that a question is open",
  );
  r.fake.say("allow", { re: ask.id });
  assert.equal((await ended(r, first)).labels.run, "done");
  assert.ok(
    r.runner.questions.keepAwake.child,
    "the other question is still open",
  );
  r.fake.say("stop", { re: r.fake.runs(second.id)[0].id });
  assert.equal((await ended(r, second)).labels.run, "canceled");
  assert.equal(r.fake.get(other.id).labels.answer, "cancel");
  await waitFor(
    () => r.runner.places.taken === 0 && !r.runner.questions.keepAwake.child,
    { timeoutMs: 9_000, what: "the places given back" },
  );
  // The place is whole again: a third runs.
  const third = r.fake.say("and again");
  const last = await waitFor(() => r.fake.asks(third.id)[0], {
    timeoutMs: 18_000,
    what: "the third question",
  });
  r.fake.say("allow", { re: last.id });
  assert.equal((await ended(r, third)).labels.run, "done");
  await waitFor(() => r.runner.places.taken === 0, {
    timeoutMs: 9_000,
    what: "no place left held",
  });
});
