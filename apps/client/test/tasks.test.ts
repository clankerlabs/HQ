import test from "node:test";
import assert from "node:assert/strict";

import type { TaskInfo } from "../src/api/answers.ts";
import {
  LEASE_SECONDS,
  createClaims,
  createTaskActions,
  isTask,
  listFor,
  loadTasks,
  rowOf,
  stateOf,
  titleOf,
  type TaskApi,
  type TaskRoot,
  type TasksApi,
} from "../src/team/tasks.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const later = "2026-12-03T13:00:00Z";
const earlier = "2026-12-03T11:00:00Z";
const ME = "gateway:user:ada";

const task = (
  id: string,
  over: Partial<TaskInfo> = {},
  text = `task ${id}`,
): TaskRoot => ({
  id,
  channel: "work",
  text,
  createdAt: `2026-12-0${1 + (Number(id) % 2)}T10:00:00Z`,
  task: { state: "ready", epoch: 0, ...over },
});

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

test("a task is a message that carries `task`, and a deleted root is not one", () => {
  assert.equal(isTask(task("1")), true);
  assert.equal(isTask({ id: "2", text: "plain" }), false);
  assert.equal(
    isTask({ id: "3", task: { state: "ready" }, deleted: true }),
    false,
  );
  assert.equal(isTask(null), false);
});

test("a claim whose lease has run out reads as ready, whatever the board has recorded", () => {
  assert.equal(
    stateOf(
      task("1", { state: "claimed", claim: { actor: ME, until: later } }),
      NOW,
    ),
    "claimed",
  );
  assert.equal(
    stateOf(
      task("1", { state: "claimed", claim: { actor: ME, until: earlier } }),
      NOW,
    ),
    "ready",
  );
  assert.equal(stateOf(task("1", { state: "completed" }), NOW), "completed");
});

test("the title is the first line that says something", () => {
  assert.equal(
    titleOf({ text: "\n\n## Fix the flaky test\nmore" }),
    "Fix the flaky test",
  );
  assert.equal(titleOf({ text: "" }), "");
  assert.equal(titleOf({ text: "x".repeat(300) }).length, 140);
});

test("the lists: open, mine first and then oldest first; done newest first", () => {
  const messages = {
    a: task("2", {}, "a"),
    b: task("1", { state: "claimed", claim: { actor: ME, until: later } }, "b"),
    c: task("3", { state: "completed" }, "c"),
    d: task(
      "4",
      { state: "claimed", claim: { actor: "gateway:user:bob", until: later } },
      "d",
    ),
    e: task("5", { state: "failed" }, "e"),
    f: { id: "6", text: "not a task" },
    g: task(
      "7",
      { state: "claimed", claim: { actor: ME, until: earlier } },
      "g",
    ),
  };
  const ctx = { me: ME, now: NOW };
  const open = listFor(messages, "open", ctx).map((m) => m.text);
  assert.deepEqual(open.sort(), ["a", "b", "d", "g"]);
  // Mine is first; a lapsed claim of mine is no longer mine: it is up for anyone.
  assert.deepEqual(
    listFor(messages, "open", ctx).map((m) => m.text),
    ["b", "a", "d", "g"],
  );
  assert.deepEqual(
    listFor(messages, "done", ctx)
      .map((m) => m.text)
      .sort(),
    ["c", "e"],
  );
  const doneAges = listFor(messages, "done", ctx).map((m) =>
    Date.parse(m.createdAt),
  );
  assert.deepEqual(
    doneAges,
    [...doneAges].sort((x, y) => y - x),
  );
});

test("a task I hold or one handed to me is mine; one I only made is not", () => {
  const messages = {
    a: task("1", { owner: ME }),
    b: task("2", { for: ME }),
    c: task("3", {
      owner: "gateway:user:bob",
      state: "claimed",
      claim: { actor: ME, until: later },
    }),
    d: task("4", {
      owner: ME,
      state: "claimed",
      claim: { actor: "gateway:user:bob", until: later },
    }),
  };
  assert.deepEqual(
    listFor(messages, "open", { me: ME, now: NOW }).map((m) => m.id),
    ["2", "3", "4", "1"],
  );
});

test("the claims are kept per board and task, in the tab only, and an old epoch or a lapsed lease is nothing", () => {
  const storage = memoryStorage();
  const claims = createClaims(storage).at("team");
  claims.set("7", { epoch: 2, token: "secret-t", until: later });
  assert.deepEqual(claims.get("7", 2, NOW), {
    epoch: 2,
    token: "secret-t",
    until: later,
  });
  assert.equal(claims.get("7", 3, NOW), null, "a claim of an earlier round");
  assert.equal(
    claims.get("7", 2, Date.parse(later) + 1),
    null,
    "a lapsed lease",
  );
  // a reload (a new store over the same storage) still holds it
  assert.equal(
    createClaims(storage).at("team").get("7", 2, NOW)?.token,
    "secret-t",
  );
  assert.equal(
    createClaims(storage).at("other").get("7", 2, NOW),
    null,
    "another board",
  );
  claims.drop("7");
  assert.equal(storage.m.size, 0, "nothing is left behind");
  assert.equal(createClaims(storage).at("team").get("7", 2, NOW), null);
  // a store with no storage still works for the page
  const bare = createClaims(null).at("team");
  bare.set("1", { epoch: 0, token: "t", until: later });
  assert.equal(bare.get("1", 0, NOW)?.token, "t");
  // garbage in storage is read as nothing
  const bad = memoryStorage();
  bad.setItem("clanker-claims:team", "{nope");
  assert.equal(createClaims(bad).at("team").get("1", 0, NOW), null);
});

test("a row says what its person can do: take a ready task, finish or give back one they hold", () => {
  const claims = createClaims(memoryStorage()).at("team");
  const ready = rowOf(task("1"), { me: ME, claims, now: NOW });
  assert.deepEqual(ready.actions, ["take"]);
  assert.equal(ready.state, "ready");

  const mineNoToken = rowOf(
    task("2", {
      state: "claimed",
      epoch: 1,
      claim: { actor: ME, until: later },
    }),
    { me: ME, claims, now: NOW },
  );
  assert.equal(mineNoToken.mine, true);
  assert.deepEqual(
    mineNoToken.actions,
    ["lost"],
    "held by the board, but this tab never had the token",
  );

  claims.set("3", { epoch: 1, token: "t", until: later });
  const mineHeld = rowOf(
    task("3", {
      state: "claimed",
      epoch: 1,
      claim: { actor: ME, until: later },
    }),
    { me: ME, claims, now: NOW },
  );
  assert.deepEqual(mineHeld.actions, ["finish", "giveBack"]);
  assert.equal(mineHeld.held?.token, "t");
  assert.equal(mineHeld.holder, ME);

  const theirs = rowOf(
    task("4", {
      state: "claimed",
      claim: { actor: "gateway:user:bob", until: later },
    }),
    { me: ME, claims, now: NOW },
  );
  assert.deepEqual(theirs.actions, []);
  assert.equal(theirs.mine, false);

  const lapsed = rowOf(
    task("5", {
      state: "claimed",
      claim: { actor: "gateway:user:bob", until: earlier },
    }),
    { me: ME, claims, now: NOW },
  );
  assert.deepEqual(lapsed.actions, ["take"], "a lapsed claim can be taken");

  const done = rowOf(task("6", { state: "completed", result: "shipped" }), {
    me: ME,
    claims,
    now: NOW,
  });
  assert.deepEqual(done.actions, []);
  assert.equal(done.result, "shipped");
  assert.equal(
    rowOf(task("7", { needs: ["1", "2"], state: "waiting" }), {
      me: ME,
      claims,
      now: NOW,
    }).needs,
    2,
  );
});

test("a release HQ suggests is answered: handed to my agent where I have one, taken where I have none, or declined", () => {
  const suggested = {
    ...task("8"),
    labels: { suggestion: "release", release: "npm:react" },
  };
  assert.deepEqual(
    rowOf(suggested, { me: ME, now: NOW, agent: true }).actions,
    ["ask", "skip"],
  );
  assert.deepEqual(rowOf(suggested, { me: ME, now: NOW }).actions, [
    "take",
    "skip",
  ]);
  assert.deepEqual(
    rowOf(
      {
        ...suggested,
        task: {
          state: "claimed",
          claim: { actor: "gateway:user:bob", until: later },
        },
      },
      { me: ME, now: NOW, agent: true },
    ).actions,
    [],
    "somebody is on it",
  );
  assert.deepEqual(
    rowOf(task("8"), { me: ME, now: NOW, agent: true }).actions,
    ["ask", "take"],
    "any other task can be given to my agent too",
  );
});

const now = () => NOW;
const ROOT = task("1");
const CLAIM = { epoch: 4, token: "tok", until: later };

/** The calls the fake api was asked, as the name of the call and its arguments. */
function fakeApi(over: Partial<TaskApi> = {}) {
  const calls: unknown[][] = [];
  const api: TaskApi = {
    async claimTask(board, id, opts) {
      calls.push(["claim", board, id, opts]);
      return { task: ROOT, claim: CLAIM };
    },
    async completeTask(board, id, claim, result) {
      calls.push(["complete", board, id, claim, result]);
      return { task: ROOT };
    },
    async failTask(board, id, claim, reason) {
      calls.push(["fail", board, id, claim, reason]);
      return { task: ROOT };
    },
    async releaseTask(board, id, claim) {
      calls.push(["release", board, id, claim]);
      return { task: ROOT };
    },
    async cancelTask(board, id, reason) {
      calls.push(["cancel", board, id, reason]);
      return { task: ROOT };
    },
    async createTask(board, opts) {
      calls.push(["create", board, opts]);
      return { task: task("9") };
    },
    ...over,
  };
  return { ...api, calls };
}

/** The n-th call the fake api was asked. */
function callAt(calls: unknown[][], n: number): unknown[] {
  const c = calls[n];
  assert.ok(c, `call ${n}`);
  return c;
}

/** A rejection check: the failure carries this code. */
const hasCode = (code: string) => (e: unknown) =>
  e instanceof Error && "code" in e && e.code === code;
const refusal = (code: string) =>
  Object.assign(new Error(code), { code, status: 409 });

test("taking a task keeps the token; finishing sends it back with its epoch and lets it go", async () => {
  const api = fakeApi();
  const claims = createClaims(memoryStorage()).at("team");
  const actions = createTaskActions({ api, board: "team", claims, now });
  assert.deepEqual(await actions.take("1"), ROOT);
  assert.deepEqual(api.calls[0], [
    "claim",
    "team",
    "1",
    { lease: LEASE_SECONDS },
  ]);
  assert.equal(claims.get("1", 4, NOW)?.token, "tok");

  await actions.finish("1", 4, "all good");
  assert.deepEqual(callAt(api.calls, 1).slice(0, 3), ["complete", "team", "1"]);
  assert.deepEqual(callAt(api.calls, 1)[3], {
    epoch: 4,
    token: "tok",
    until: later,
  });
  assert.equal(callAt(api.calls, 1)[4], "all good");
  assert.equal(claims.get("1", 4, NOW), null, "the claim is spent");
});

test("giving back and failing use the held claim; with none held nothing is sent", async () => {
  const api = fakeApi();
  const claims = createClaims(memoryStorage()).at("team");
  const actions = createTaskActions({ api, board: "team", claims, now });
  await assert.rejects(actions.giveBack("1", 4), hasCode("claim_lost"));
  await assert.rejects(actions.fail("1", 4, "no"), hasCode("claim_lost"));
  assert.equal(
    api.calls.length,
    0,
    "the board is not asked with nothing to show",
  );
  claims.set("1", { epoch: 4, token: "tok", until: later });
  await actions.fail("1", 4, "no access");
  assert.equal(callAt(api.calls, 0)[0], "fail");
  assert.equal(callAt(api.calls, 0)[4], "no access");
  claims.set("1", { epoch: 4, token: "tok", until: later });
  await actions.giveBack("1", 4);
  assert.equal(callAt(api.calls, 1)[0], "release");
  assert.equal(claims.get("1", 4, NOW), null);
});

test("a refusal that says the claim is over drops what the tab held and is thrown on; other refusals keep it", async () => {
  const claims = createClaims(memoryStorage()).at("team");
  claims.set("1", { epoch: 4, token: "tok", until: later });
  const lost = createTaskActions({
    api: fakeApi({
      completeTask: async () => {
        throw refusal("claim_lost");
      },
    }),
    board: "team",
    claims,
    now,
  });
  await assert.rejects(lost.finish("1", 4), hasCode("claim_lost"));
  assert.equal(claims.get("1", 4, NOW), null);

  claims.set("1", { epoch: 4, token: "tok", until: later });
  const flaky = createTaskActions({
    api: fakeApi({
      completeTask: async () => {
        throw refusal("rate_limited");
      },
    }),
    board: "team",
    claims,
    now,
  });
  await assert.rejects(flaky.finish("1", 4), hasCode("rate_limited"));
  assert.equal(claims.get("1", 4, NOW)?.token, "tok", "it may be tried again");

  const taken = createTaskActions({
    api: fakeApi({
      claimTask: async () => {
        throw refusal("task_claimed");
      },
    }),
    board: "team",
    claims,
    now,
  });
  await assert.rejects(taken.take("1"), hasCode("task_claimed"));
  assert.equal(claims.get("1", 4, NOW), null);
});

test("declining a task says why on the board, and holds nothing", async () => {
  const api = fakeApi();
  const actions = createTaskActions({
    api,
    board: "team",
    claims: createClaims(null).at("team"),
    now,
  });
  assert.deepEqual(await actions.skip("1", "Not now"), ROOT);
  assert.deepEqual(api.calls, [["cancel", "team", "1", "Not now"]]);
});

test("a new task goes to a channel with its text, and a key makes a retry safe", async () => {
  const api = fakeApi();
  const actions = createTaskActions({
    api,
    board: "team",
    claims: createClaims(null).at("team"),
    now,
  });
  assert.deepEqual(
    await actions.create("work", "Write the notes", "k1"),
    task("9"),
  );
  assert.deepEqual(api.calls[0], [
    "create",
    "team",
    { channel: "work", text: "Write the notes", id: "k1" },
  ]);
});

test("every page of the open tasks is read, oldest first, until one comes back short", async () => {
  const mk = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ message: task(String(from + i)) }));
  const pages = [
    { tasks: mk(0, 100), cursor: "99" },
    { tasks: mk(100, 100), cursor: "199" },
    { tasks: mk(200, 7), cursor: "206" },
  ];
  const calls: {
    state?: string | null;
    after?: string | null;
    limit?: number;
  }[] = [];
  const api: TasksApi = {
    tasks: async (board, q) => {
      calls.push(q);
      return pages[calls.length - 1];
    },
  };
  const out = await loadTasks(api, "team");
  assert.equal(out.length, 207);
  assert.deepEqual(
    calls.map((c) => c.after),
    [null, "99", "199"],
  );
  assert.ok(calls.every((c) => c.limit === 100 && c.state === null));
  assert.equal(
    (
      await loadTasks({ tasks: async () => ({ tasks: [] }) }, "team", {
        state: "all",
      })
    ).length,
    0,
  );
});

test("a board that keeps answering full pages is read a bounded number of times", async () => {
  let n = 0;
  const api = {
    tasks: async () => {
      n += 1;
      return {
        tasks: Array.from({ length: 100 }, (_, i) => ({
          message: task(`${n}-${i}`),
        })),
        cursor: `c${n}`,
      };
    },
  };
  const out = await loadTasks(api, "team");
  assert.equal(n, 20);
  assert.equal(out.length, 2000);
});
