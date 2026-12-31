// Automations (src/board/automations.ts): when one is due where its person lives, what turns it on and off, whom it
// belongs to, and that it posts as them in their own agent's channel, which is what starts the agent.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { standIn } from "@clankerlabs/common/testing";
import type { Json } from "@clankerlabs/common/testing";
import { testServer, fakeGithub } from "./helpers.ts";
import { nodeSeam } from "./board-seam.ts";
import { serveBoard } from "./board-http.ts";
import {
  AUTOMATIONS_MAX,
  nextTime,
  repeatOf,
} from "../src/board/automations.ts";
import { addressedTo } from "../../../packages/coordinator/src/agent/addressing.ts";

const at = (iso: string | null) => Date.parse(iso!);
const next = (
  repeat: { days: number[]; time: string; zone: string },
  after: string,
) => new Date(nextTime(repeat, at(after))).toISOString();
const WEEKDAYS = {
  days: [1, 2, 3, 4, 5],
  time: "09:00",
  zone: "Europe/Madrid",
};

test("the next time is on the clocks of the zone, on both sides of a change of them", () => {
  assert.equal(
    next(WEEKDAYS, "2030-01-04T07:59:59Z"),
    "2030-01-04T08:00:00.000Z",
    "Friday, nine in winter",
  );
  assert.equal(
    next(WEEKDAYS, "2030-01-04T08:00:00Z"),
    "2030-01-07T08:00:00.000Z",
    "never the same moment twice: on to Monday",
  );
  assert.equal(
    next(WEEKDAYS, "2030-03-29T08:00:00Z"),
    "2030-04-01T07:00:00.000Z",
    "the clocks changed over the weekend",
  );
  assert.equal(
    next(
      { days: [7], time: "02:30", zone: "Europe/Madrid" },
      "2030-03-30T12:00:00Z",
    ),
    "2030-03-31T01:30:00.000Z",
    "a time that is skipped is an hour later",
  );
  assert.equal(
    next(
      { days: [1], time: "00:15", zone: "Pacific/Auckland" },
      "2030-01-06T00:00:00Z",
    ),
    "2030-01-06T11:15:00.000Z",
    "Monday there while it is Sunday in UTC",
  );
  assert.equal(
    next(
      { days: [3], time: "23:45", zone: "America/Los_Angeles" },
      "2030-01-03T07:45:00Z",
    ),
    "2030-01-10T07:45:00.000Z",
    "a week later when it is one day",
  );
});

test("a repeat that cannot be kept is refused", () => {
  assert.deepEqual(repeatOf({ days: [5, 1, 1], time: "09:00", zone: "UTC" }), {
    days: [1, 5],
    time: "09:00",
    zone: "UTC",
  });
  for (const bad of [
    {},
    { days: [], time: "09:00", zone: "UTC" },
    { days: [0], time: "09:00", zone: "UTC" },
    { days: [1], time: "9:00", zone: "UTC" },
    { days: [1], time: "24:00", zone: "UTC" },
    { days: [1], time: "09:00", zone: "Mars/Base" },
    { days: [1], time: "09:00" },
  ])
    assert.equal(repeatOf(bad), null, JSON.stringify(bad));
});

const ME = { id: "gateway:user:alice", kind: "person", handle: "alice" };
async function clocked(options = {}) {
  const time = { now: at("2030-01-04T07:00:00Z") };
  const board = await serveBoard({
    seam: nodeSeam(),
    name: "auto",
    options: { now: () => time.now, ...options },
  });
  const me = () =>
    board.backend.personIdentity(standIn(ME)).then((identity) => identity!);
  const posted = async () =>
    (
      await (
        await fetch(
          `${board.url}/messages?channel=${encodeURIComponent(ASK.channel)}`,
          { headers: { authorization: "Bearer alice" } },
        )
      )
        .text()
        .then(JSON.parse)
    ).messages;
  return {
    time,
    board,
    me,
    auto: board.backend.automations,
    alice: board.as("alice"),
    posted,
  };
}
const ASK = {
  channel: "agents/alice/pod",
  text: "Tell me what broke.",
  ...WEEKDAYS,
};

test("one sends its words as its person, each time a new conversation, and that starts the agent", async (t) => {
  const { time, board, me, auto, alice, posted } = await clocked();
  t.after(() => board.close());
  const { automation } = auto.add(await me(), ASK);
  assert.deepEqual(
    [automation.on, automation.next, automation.last],
    [true, "2030-01-04T08:00:00.000Z", null],
  );
  assert.equal(board.seam.alarms.at(-1), at(automation.next));
  // The same one asked for twice is one.
  assert.equal(auto.add(await me(), ASK).automation.id, automation.id);

  for (const due of ["2030-01-04T08:00:00Z", "2030-01-07T08:00:00Z"]) {
    time.now = at(due) + 1;
    await board.backend.alarm();
  }
  const messages = await posted();
  assert.deepEqual(
    messages.map(
      (m: {
        text: unknown;
        re: unknown;
        by: { principal: unknown; profile: unknown };
      }) => [m.text, m.re, m.by.principal, m.by.profile ?? null],
    ),
    [
      [ASK.text, null, ME.id, null],
      [ASK.text, null, ME.id, null],
    ],
  );
  const runner = {
    actor: "gateway:user:alice+pod",
    principal: ME.id,
    handle: "alice/pod",
    home: ASK.channel,
    listen: "owner" as const,
  };
  assert.ok(messages.every((m: Json) => addressedTo(m, runner)));
  const [now] = auto.list(await me()).automations;
  assert.deepEqual(
    [now!.next, now!.last],
    ["2030-01-08T08:00:00.000Z", messages.at(-1).id],
  );
  // The protocol's own schedules neither show it nor end it.
  assert.deepEqual(await alice.schedules({ all: true }), []);
  await assert.rejects(alice.cancelSchedule(automation.id), /not found/);
});

test("off sends nothing until it is on again, and a deleted one is gone", async (t) => {
  const { time, board, me, auto, posted } = await clocked();
  t.after(() => board.close());
  const { id } = auto.add(await me(), ASK).automation;
  assert.equal(auto.set(await me(), id, { on: false }).automation.next, null);
  time.now = at("2030-01-07T09:00:00Z");
  await board.backend.alarm();
  assert.equal((await posted()).length, 0);
  assert.equal(
    auto.set(await me(), id, { on: true }).automation.next,
    "2030-01-08T08:00:00.000Z",
  );
  auto.remove(await me(), id);
  assert.deepEqual(auto.list(await me()).automations, []);
  assert.throws(
    () => auto.set(standIn({ ...ME, actor: { id: ME.id } }), id, { on: true }),
    /no such/,
  );
  // What takes its place gets an id of its own: the ids of its messages are made from it.
  assert.notEqual(auto.add(await me(), ASK).automation.id, id);
  time.now = at("2030-01-08T08:00:01Z");
  await board.backend.alarm();
  assert.equal((await posted()).length, 1);
});

test("one whose person is let in no more goes off and says so; one that cannot ask waits", async (t) => {
  let answer = () => ({ ok: true });
  const { time, board, me, auto, posted } = await clocked({
    admit: async () => answer(),
  });
  t.after(() => board.close());
  auto.add(await me(), ASK);
  answer = () => {
    throw new Error("GitHub is down");
  };
  time.now = at("2030-01-04T08:00:01Z");
  await board.backend.alarm();
  assert.equal(auto.list(await me()).automations[0]!.on, true);
  answer = () => ({ ok: false, reason: "left" });
  time.now += 61_000;
  await board.backend.alarm();
  const [gone] = auto.list(await me()).automations;
  assert.deepEqual(
    [gone!.on, gone!.stopped, gone!.next],
    [false, "revoked", null],
  );
  assert.equal((await posted()).length, 0);
});

test("it is for an agent of one's own, and there is a most", async (t) => {
  const { board, me, auto } = await clocked();
  t.after(() => board.close());
  const who = await me();
  assert.throws(
    () => auto.add(who!, { ...ASK, channel: "agents/bob/pod" }),
    /your own/,
  );
  assert.throws(() => auto.add(who!, { ...ASK, channel: "team" }), /your own/);
  assert.throws(() => auto.add(who!, { ...ASK, text: " " }), /`text`/);
  for (let n = 0; n < AUTOMATIONS_MAX; n += 1)
    auto.add(who!, { ...ASK, text: `n ${n}` });
  assert.throws(() => auto.add(who!, ASK), /delete one first/);
});

// ---- through the gateway ------------------------------------------------------------------------------------

let gh: Awaited<ReturnType<typeof fakeGithub>>,
  srv: Awaited<ReturnType<typeof testServer>>;
before(async () => {
  gh = await fakeGithub({
    users: {
      ghp_ada: { login: "ada", id: 1 },
      ghp_bob: { login: "bob", id: 2 },
    },
  });
  srv = await testServer({
    github: {
      GATEWAY_GITHUB_API: gh.url,
      GATEWAY_GITHUB_URL: gh.url,
      GATEWAY_GITHUB_USERS: "ada,bob",
    },
  });
});
after(async () => {
  await srv?.stop();
  srv?.cleanup();
  await gh?.close();
});
async function call(token: null, method: string, path: string, body?: unknown) {
  const r = await fetch(srv.url + path, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, data: text ? JSON.parse(text) : null };
}
const tokenOf = async (github_token: string, more = {}) =>
  (await call(null, "POST", "/auth/token", { github_token, ...more })).data
    .token;

test("over the API: a person's own, and never an agent's to make", async () => {
  const [ada, pod, bob] = [
    await tokenOf("ghp_ada"),
    await tokenOf("ghp_ada", { agent: "pod" }),
    await tokenOf("ghp_bob"),
  ];
  assert.equal((await call(ada, "POST", "/b", { name: "crew" })).status, 201);
  const base = "/b/crew/x/automations";
  const mine = { ...ASK, channel: "agents/ada/pod" };
  assert.equal((await call(null, "GET", base)).status, 401);
  assert.deepEqual(
    [
      (await call(pod, "POST", base, mine)).status,
      (await call(pod, "GET", base)).status,
    ],
    [403, 403],
  );
  const made = await call(ada, "POST", base, mine);
  assert.equal(made.status, 201);
  const { id } = made.data.automation;
  assert.deepEqual((await call(bob, "GET", base)).data, { automations: [] });
  assert.deepEqual(
    [
      (await call(bob, "PATCH", `${base}/${id}`, { on: false })).status,
      (await call(bob, "DELETE", `${base}/${id}`)).status,
    ],
    [404, 404],
  );
  assert.equal(
    (await call(ada, "PATCH", `${base}/${id}`, { on: false })).data.automation
      .on,
    false,
  );
  assert.equal((await call(ada, "PATCH", `${base}/${id}`, {})).status, 400);
  assert.equal(
    (await call(ada, "POST", base, { ...mine, zone: "nowhere" })).data.error
      .code,
    "invalid_automation",
  );
  assert.equal((await call(ada, "DELETE", `${base}/${id}`)).status, 204);
  assert.deepEqual((await call(ada, "GET", base)).data, { automations: [] });
});
