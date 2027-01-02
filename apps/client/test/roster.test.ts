import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import { message } from "./messages.ts";
import type {
  Board,
  BoardThread,
  Can,
  ChannelInfo,
  Message,
  Share,
} from "../src/api/answers.ts";
import type { Gateway } from "../src/api/gateways.ts";
import type { ReviewSummary } from "../src/review/review-shape.ts";
import {
  elsewhere,
  readGateway,
  readRoster,
  rowsOf,
  snapshotOf,
  type RosterApi,
} from "../src/api/roster.ts";

const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const msg = (id: string | number, by: string, over: Partial<Message> = {}) =>
  message(ago(60_000), id, by, over);

const refused = () => Object.assign(new Error("sign in"), { status: 401 });

/** What one board of a fake gateway holds. */
interface FakeBoard {
  mentions?: BoardThread[];
  asks?: Message[];
  channels?: ChannelInfo[];
  can?: Can;
  shares?: Share[];
  from?: Board["from"];
}

/** A fake gateway's api, with the names of the calls it was asked. */
type FakeApi = RosterApi & { calls: string[] };

/** A gateway as the app's api sees it: who it knows, its workspace, and its boards (each with what waits there). */
function fakeApi({
  login = "ada",
  workspace,
  boards,
  reviews = [],
  signedIn = true,
  down = false,
}: {
  login?: string;
  workspace: string;
  boards: Record<string, FakeBoard>;
  reviews?: ReviewSummary[];
  signedIn?: boolean;
  down?: boolean;
}): FakeApi {
  const calls: string[] = [];
  const gate =
    <A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      calls.push(name);
      if (down) throw Object.assign(new Error("offline"), { status: 0 });
      if (!signedIn) throw refused();
      return fn(...args);
    };
  return {
    calls,
    whoami: gate("whoami", async () => ({ login })),
    config: gate("config", async () => ({ workspace })),
    state: gate("state", async () => ({
      agents: [{ id: "ada.pod", online: true, info: {} }],
    })),
    boards: gate("boards", async () => ({
      boards: Object.entries(boards).map(([name, { from }]) => ({
        name,
        creator: "ada",
        ...(from ? { from } : {}),
      })),
    })),
    reviews: gate("reviews", async () => ({ reviews })),
    boardMe: gate("boardMe", async (board: string) => ({
      can: boards[board]?.can ?? { "*": ["read", "post"] },
      actor: S.actorOf(login),
      principal: S.principalOf(login),
      handle: login,
    })),
    actors: gate("actors", async () => ({ actors: [] })),
    threads: gate("threads", async (board: string) => ({
      threads: boards[board]?.mentions || [],
    })),
    channels: gate("channels", async (board: string) => ({
      channels: boards[board]?.channels ?? [],
    })),
    shares: gate("shares", async (board: string) => ({
      shares: boards[board]?.shares ?? [],
    })),
    boardEvents: gate("boardEvents", async (board: string) => ({
      events: (boards[board]?.asks || []).map((message) => ({
        cursor: "1",
        type: "message",
        message,
      })),
      cursor: "1",
    })),
  };
}

/** The api of a gateway by its id. */
const apiFor =
  (apis: Record<string, FakeApi>) =>
  (id: string): FakeApi => {
    const api = apis[id];
    assert.ok(api, `an api for gateway "${id}"`);
    return api;
  };

const ask = (id: number, over: Partial<Message> = {}) =>
  msg(id, "ada.pod", {
    channel: "agents/ada/pod",
    re: "1",
    replyTo: "2",
    labels: { ask: "permission" },
    createdAt: ago(30_000),
    ...over,
  });
const mention = (id: number): BoardThread => ({
  message: msg(id, "bob", {
    channel: "ops",
    text: "hey @[gateway:user:ada] look",
    createdAt: ago(5 * 60_000),
  }),
  replies: 0,
  last: null,
});

const ACME: Gateway = { id: "", label: "Acme", home: true, signedIn: true };
const BETA: Gateway = {
  id: "beta",
  label: "Beta team",
  home: false,
  signedIn: true,
};

test("two gateways merge into one list of boards, each row labelled with its gateway", async () => {
  const apis = {
    "": fakeApi({ workspace: "acme", boards: { acme: {}, tools: {} } }),
    beta: fakeApi({ workspace: "beta", boards: { ops: {}, acme: {} } }),
  };
  const snap = await readRoster({
    gateways: [ACME, BETA],
    apiFor: apiFor(apis),
    now: NOW,
  });
  assert.equal(snap.labelled, true);
  // Gateways in order (home first), boards by name; the same board name on two gateways is two rows.
  assert.deepEqual(
    rowsOf(snap).map((r) => [r.gateway, r.name, r.gatewayLabel]),
    [
      ["", "acme", "Acme"],
      ["", "tools", "Acme"],
      ["beta", "acme", "Beta team"],
      ["beta", "ops", "Beta team"],
    ],
  );
  assert.equal(
    new Set(snap.rows.map((r) => r.key)).size,
    4,
    "two boards of one name never share a key",
  );
});

test("new posts in a channel I only read wait on me, in a board I never opened too; a board I write in is not asked for its channels", async () => {
  const api = fakeApi({
    workspace: "acme",
    boards: {
      acme: { channels: [{ path: "general", messages: 9 }] },
      company: {
        can: {
          "*": ["read", "post"],
          "announcements/": ["read", "react"],
        },
        channels: [
          { path: "announcements", messages: 2 },
          { path: "general", messages: 4 },
        ],
      },
    },
  });
  const read = (seen: Record<string, number> | null) =>
    readRoster({
      gateways: [ACME],
      apiFor: apiFor({ "": api }),
      seenFor: async () => seen && { seen, since: NOW, threads: {} },
      now: NOW,
    });
  const items = (await read(null)).items;
  assert.deepEqual(
    items.map((i) => [i.title, i.detail, i.hot]),
    [["#announcements", "2 new posts", true]],
  );
  assert.match(items[0]?.path ?? "", /company\/c\/announcements$/);
  assert.equal(api.calls.filter((c) => c === "channels").length, 1);
  assert.deepEqual((await read({ announcements: 2 })).items, []);
});

test("a channel between two companies waits on who manages it here, and on who added it there", async () => {
  const channels = [{ path: "support", messages: 2 }];
  const shares: Share[] = [
    {
      id: "1",
      channel: "support",
      partner: "Beta",
      peer: "beta",
      write: true,
      state: "accepted",
    },
  ];
  const waiting = async (boards: Record<string, FakeBoard>, login = "ada") =>
    (
      await readRoster({
        gateways: [ACME],
        apiFor: apiFor({ "": fakeApi({ workspace: "acme", boards, login }) }),
        now: NOW,
      })
    ).items.map((i) => i.path);
  const from = { hq: "gamma", channel: "support", write: true };
  const writes: Can = { "*": ["read", "post"] };
  const mine = { ours: { channels, shares, can: { "*": "all" } as Can } };
  assert.deepEqual(await waiting(mine), ["/boards/ours/c/support"]);
  assert.deepEqual(
    await waiting({ ours: { channels, shares, can: writes } }),
    [],
  );
  const theirs = { "gamma-support": { channels, from } };
  assert.deepEqual(await waiting(theirs), ["/boards/gamma-support/c/support"]);
  assert.deepEqual(await waiting(theirs, "bob"), []);
});

test("a person with one gateway sees no label and the roster asks nothing of a gateway that is not signed in", async () => {
  const home = fakeApi({ workspace: "acme", boards: { acme: {} } });
  const away = fakeApi({ workspace: "beta", boards: { ops: {} } });
  const snap = await readRoster({
    gateways: [ACME, { ...BETA, signedIn: false }],
    apiFor: apiFor({ "": home, beta: away }),
    now: NOW,
  });
  assert.equal(snap.labelled, false);
  assert.deepEqual(
    rowsOf(snap).map((r) => [r.name, r.gatewayLabel]),
    [["acme", null]],
  );
  assert.deepEqual(
    away.calls,
    [],
    "a gateway this browser holds no session for is not called",
  );
  assert.equal(snap.entries.find((e) => e.id === "beta")?.state, "signed_out");
});

test("what waits on me is merged across gateways, newest first, each item naming its gateway and board", async () => {
  const apis = {
    "": fakeApi({
      workspace: "acme",
      boards: { acme: { asks: [ask(3, { createdAt: ago(40_000) })] } },
    }),
    beta: fakeApi({
      workspace: "beta",
      boards: {
        ops: {
          mentions: [mention(20)],
          asks: [ask(9, { createdAt: ago(10_000) })],
        },
      },
    }),
  };
  // The runs the asks hang under, so that they are not stale.
  for (const api of Object.values(apis)) {
    const events = api.boardEvents;
    api.boardEvents = async (board, q) => {
      const r = await events(board, q);
      return {
        ...r,
        events: [
          {
            cursor: "0",
            type: "message",
            message: msg(2, "ada.pod", {
              channel: "agents/ada/pod",
              re: "1",
              labels: { run: "running" },
              createdAt: ago(60_000),
            }),
          },
          ...((r && r.events) || []),
        ],
      };
    };
  }
  const snap = await readRoster({
    gateways: [ACME, BETA],
    apiFor: apiFor(apis),
    now: NOW,
  });
  assert.deepEqual(
    snap.items.map((i) => [i.gateway, i.board, i.kind]),
    [
      ["beta", "ops", "ask"],
      ["", "acme", "ask"],
      ["beta", "ops", "mention"],
    ],
  );
  assert.ok(
    snap.items.every((i) => i.gatewayLabel && i.title && i.detail),
    "a row has its words",
  );
  assert.equal(
    snap.count,
    2,
    "the two questions want me; the mention was not looked at yet but nothing is unread by a browser that never looked",
  );
  // The page counts the open board live: the roster adds only what is elsewhere.
  assert.deepEqual(
    elsewhere(snap, { gateway: "beta", board: "ops" }).map((i) => i.board),
    ["acme"],
  );
  assert.equal(elsewhere(snap, null).length, 3);
  assert.equal(
    new Set(snap.items.map((i) => i.id)).size,
    3,
    "an item's id is its own across gateways",
  );
});

test("a gateway that has forgotten the browser is signed out, one that cannot be reached is an error; the others are still read", async () => {
  const apis = {
    "": fakeApi({ workspace: "acme", boards: { acme: {} } }),
    beta: fakeApi({ workspace: "beta", boards: { ops: {} }, signedIn: false }),
    gamma: fakeApi({ workspace: "gamma", boards: { lab: {} }, down: true }),
  };
  const snap = await readRoster({
    gateways: [
      ACME,
      BETA,
      { id: "gamma", label: "Gamma", home: false, signedIn: true },
    ],
    apiFor: apiFor(apis),
    now: NOW,
  });
  assert.deepEqual(
    snap.entries.map((e) => [e.id, e.state]),
    [
      ["", "signed_in"],
      ["beta", "signed_out"],
      ["gamma", "error"],
    ],
  );
  assert.equal(snap.entries[2]?.error, "offline");
  assert.deepEqual(
    snap.rows.map((r) => r.name),
    ["acme"],
    "only a gateway that answered is merged",
  );
  assert.equal(
    snap.labelled,
    false,
    "one gateway in the list is no gateway to tell apart",
  );
});

test("what this browser has read of a board is kept per gateway: two boards of one name do not share marks", async () => {
  const mentionAt = {
    message: msg(30, "bob", {
      channel: "ops",
      text: "hey @[gateway:user:ada] now",
      createdAt: ago(60_000),
    }),
    replies: 0,
    last: null,
  };
  const apis = {
    "": fakeApi({
      workspace: "acme",
      boards: { ops: { mentions: [mentionAt] } },
    }),
    beta: fakeApi({
      workspace: "beta",
      boards: { ops: { mentions: [mentionAt] } },
    }),
  };
  // This browser looked at the home `ops` before the mention, and never at beta's.
  const seenFor = async (gateway: Gateway) =>
    gateway.id === ""
      ? { seen: {}, since: NOW - 3_600_000, threads: {} }
      : null;
  const snap = await readRoster({
    gateways: [ACME, BETA],
    apiFor: apiFor(apis),
    seenFor,
    now: NOW,
  });
  const hot = snap.items.filter((i) => i.hot).map((i) => i.gateway);
  assert.deepEqual(
    hot,
    [""],
    "unread on the board it was looked at before; not news on a board never looked at",
  );
});

test("readGateway names its state and never throws for a gateway that refuses", async () => {
  const e = await readGateway({
    gateway: BETA,
    api: fakeApi({ workspace: "b", boards: {}, signedIn: false }),
    now: NOW,
  });
  assert.equal(e.state, "signed_out");
  assert.deepEqual(snapshotOf([e]).rows, []);
});

test("a review that needs me in another team is one row of that team, not one for its thread too", async () => {
  const rv: ReviewSummary = {
    id: "rv_1",
    repo: "web",
    title: "Add a button",
    summary: null,
    author: "bob",
    author_agent: "bob/pod",
    reviewers: ["ada"],
    decisions: [],
    pr_url: null,
    state: "open",
    revision: 1,
    base: null,
    head: null,
    files: 1,
    added: 2,
    removed: 0,
    asked_in: null,
    unresolved: 0,
    created_at: 1,
    updated_at: NOW - 1000,
    needs_me: true,
  };
  const thread = mention(7);
  const about: BoardThread = {
    ...thread,
    message: { ...thread.message, labels: { review: "rv_1" } },
  };
  const apis = {
    "": fakeApi({ workspace: "acme", boards: { acme: {} }, reviews: [rv] }),
    beta: fakeApi({
      workspace: "beta",
      boards: { beta: { mentions: [about, mention(8)] } },
      reviews: [rv, { ...rv, id: "rv_2", state: "closed" }],
    }),
  };
  const snap = await readRoster({
    gateways: [ACME, BETA],
    apiFor: apiFor(apis),
    now: NOW,
  });
  // The open team's own reviews are live on the page: only the other team's are listed here.
  assert.deepEqual(
    elsewhere(snap, { gateway: "", board: "acme" }).map((i) => [
      i.id,
      i.board,
      i.path,
    ]),
    [
      ["beta~review:rv_1", null, "/reviews/rv_1"],
      ["beta~beta~mention:8", "beta", "/boards/beta/c/ops?thread=8"],
    ],
  );
});
