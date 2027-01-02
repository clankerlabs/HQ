import test from "node:test";
import assert from "node:assert/strict";

import type { Grant, Principal } from "../src/api/answers.ts";
import {
  type AccessApi,
  channelRule,
  keepBatch,
  covers,
  createAccess,
  isLogin,
  memberGrant,
  patternOf,
  peopleOf,
  userPrincipal,
  writable,
} from "../src/chat/access.ts";

const user = (userId: string): Principal => ({
  kind: "user",
  userId,
  email: null,
});
/** Is this thrown value carrying that code? */
const hasCode = (e: unknown, code: string): boolean =>
  typeof e === "object" && e !== null && "code" in e && e.code === code;
const BOARD: Grant[] = [
  {
    id: "g1",
    principals: [{ kind: "all-users" }],
    can: { "*": ["read", "post", "react", "label"] },
  },
  { id: "g4", principals: [user("ada")], can: { "*": "all" } },
];
const SECRET: Grant[] = [
  ...BOARD,
  { id: "g5", principals: [user("ada")], can: { "secret/": "all" } },
  { id: "g6", principals: [{ kind: "everyone" }], can: { "secret/": [] } },
  {
    id: "g7",
    principals: [user("bob")],
    can: { "secret/": ["read", "post", "react", "label"] },
  },
  {
    id: "g8",
    principals: [user("cy"), user("di")],
    can: { "secret/": ["read"] },
  },
];

test("a pattern reaches its channel and what is under it, `*` reaches all, a bare name only itself", () => {
  assert.equal(covers("*", "team"), true);
  assert.equal(covers("secret/", "secret"), true);
  assert.equal(covers("secret/", "secret/plans"), true);
  assert.equal(covers("secret/", "secrets"), false);
  assert.equal(covers("secret", "secret"), true);
  assert.equal(covers("secret", "secret/plans"), false);
  assert.equal(patternOf("ops/deploys"), "ops/deploys/");
});

test("a channel the grants do not single out is open: the board default is the only rule", () => {
  const r = channelRule(BOARD, "team");
  assert.equal(r.use, "open");
  assert.equal(r.pattern, null);
  assert.deepEqual(r.members, []);
  assert.equal(channelRule(SECRET, "team").use, "open");
});

test("a channel with a lock and some people is private, and says who and through which grant", () => {
  const r = channelRule(SECRET, "secret");
  assert.equal(r.use, "private");
  assert.equal(r.own, true);
  assert.equal(r.pattern, "secret/");
  assert.deepEqual(r.locks, ["g6"]);
  assert.deepEqual(
    r.members.map((m) => [m.userId, m.grantId, m.shared]),
    [
      ["ada", "g5", false],
      ["bob", "g7", false],
      ["cy", "g8", true],
      ["di", "g8", true],
    ],
  );
  // a channel under it is covered by the same grants, but they are the parent's
  const sub = channelRule(SECRET, "secret/plans");
  assert.equal(sub.use, "private");
  assert.equal(sub.own, false);
});

test("the most specific pattern wins, and an open grant at it makes the channel readable again", () => {
  const grants: Grant[] = [
    ...SECRET,
    {
      id: "g9",
      principals: [{ kind: "all-users" }],
      can: { "secret/public/": ["read", "post"] },
    },
  ];
  const sub = channelRule(grants, "secret/public");
  assert.equal(sub.pattern, "secret/public/");
  assert.equal(sub.use, "open");
  assert.equal(channelRule(grants, "secret/other").use, "private");
});

test("people are listed once, with every grant they come through", () => {
  const people = peopleOf(
    channelRule(
      [
        ...SECRET,
        { id: "g10", principals: [user("Bob")], can: { "secret/": ["read"] } },
      ],
      "secret",
    ),
    "Ada",
  );
  assert.deepEqual(
    people.map((p) => p.login),
    ["ada", "bob", "cy", "di"],
  );
  assert.equal(people[0]?.me, true);
  assert.deepEqual(people[1]?.grantIds, ["g7", "g10"]);
  assert.equal(people[2]?.shared, true);
});

test("names are checked before anything is sent: logins, with or without the @, in any case", () => {
  for (const ok of ["ada", "@Ada", "a-b-c", "x1", " bob "])
    assert.equal(isLogin(ok), true, ok);
  for (const bad of ["", "-ada", "ada-", "a b", "a/b", "ada!", "a".repeat(40)])
    assert.equal(isLogin(bad), false, bad);
  assert.deepEqual(userPrincipal("@Ada "), { kind: "user", userId: "ada" });
});

test("closing is one batch with the maker first; a person added gets read, post, react and label", () => {
  assert.deepEqual(keepBatch("ops/deploys", "Ada", "private"), [
    {
      principals: [{ kind: "user", userId: "ada" }],
      can: { "ops/deploys/": "all" },
    },
    { principals: [{ kind: "everyone" }], can: { "ops/deploys/": [] } },
  ]);
  assert.deepEqual(memberGrant("secret", "@Bob"), {
    principals: [{ kind: "user", userId: "bob" }],
    can: { "secret/": ["read", "post", "react", "label"] },
  });
});

/** The board's client over canned answers, every call recorded as `[name, ...args]`. */
function fakeApi({
  can = ["read", "manage"],
  grants = SECRET,
}: { can?: string[]; grants?: Grant[] } = {}): AccessApi & {
  calls: unknown[][];
} {
  const calls: unknown[][] = [];
  return {
    calls,
    explain: async (...a) => (
      calls.push(["explain", ...a]),
      { channel: "secret", can }
    ),
    grants: async (...a) => (calls.push(["grants", ...a]), { grants }),
    createGrants: async (...a) => (
      calls.push(["createGrants", ...a]),
      { grants: [] }
    ),
    createGrant: async (...a) => (
      calls.push(["createGrant", ...a]),
      { grant: {} }
    ),
    updateGrant: async (...a) => (
      calls.push(["updateGrant", ...a]),
      { grant: {} }
    ),
    removeGrant: async (...a) => (calls.push(["removeGrant", ...a]), {}),
  };
}
const forbidden = () =>
  Object.assign(new Error("x"), { status: 403, code: "forbidden" });

test("a manager sees the rule and the people; someone who may not manage sees neither and asks for no list", async () => {
  const api = fakeApi();
  const view = await createAccess({ api, board: "team", me: "ada" }).load(
    "secret",
  );
  assert.equal(view.manage, true);
  assert.equal(view.rule?.use, "private");
  assert.deepEqual(
    view.people.map((p) => p.login),
    ["ada", "bob", "cy", "di"],
  );

  const plain = fakeApi({ can: ["read", "post"] });
  const v2 = await createAccess({ api: plain, board: "team", me: "bob" }).load(
    "secret",
  );
  assert.equal(v2.manage, false);
  assert.equal(v2.rule, null);
  assert.deepEqual(
    plain.calls.map((c) => c[0]),
    ["explain"],
    "the list of grants is not asked for",
  );
});

test("a person who manages this channel but not the board gets the controls and no list", async () => {
  const api = fakeApi();
  api.grants = async () => {
    throw forbidden();
  };
  const view = await createAccess({ api, board: "team", me: "ada" }).load(
    "secret",
  );
  assert.equal(view.manage, true);
  assert.equal(view.listed, false);
  assert.equal(view.rule, null);
});

test("closing, adding and refusing a bad name", async () => {
  const api = fakeApi();
  const access = createAccess({ api, board: "team", me: "ada" });
  await access.keep("secret", "private", null);
  assert.deepEqual(api.calls.at(-1), [
    "createGrants",
    "team",
    keepBatch("secret", "ada", "private"),
  ]);
  await access.add("secret", "@Bob");
  assert.deepEqual(api.calls.at(-1), [
    "createGrant",
    "team",
    memberGrant("secret", "bob"),
  ]);
  const before = api.calls.length;
  await assert.rejects(access.add("secret", "not a name"), (e) =>
    hasCode(e, "bad_name"),
  );
  assert.equal(api.calls.length, before, "nothing is sent for a bad name");
});

test("removing a person: a grant of theirs alone is revoked, a shared one loses only them, and not me", async () => {
  const api = fakeApi();
  const access = createAccess({ api, board: "team", me: "ada" });
  const rule = channelRule(SECRET, "secret");
  await access.remove(rule, "bob");
  assert.deepEqual(api.calls.at(-1), ["removeGrant", "team", "g7"]);
  await access.remove(rule, "cy");
  assert.deepEqual(api.calls.at(-1), [
    "updateGrant",
    "team",
    "g8",
    { remove: [user("cy")] },
  ]);
  const n = api.calls.length;
  await assert.rejects(access.remove(rule, "Ada"), (e) =>
    hasCode(e, "grant_lockout"),
  );
  assert.equal(api.calls.length, n);
});

test("opening again takes the lock back first, then the people it names, and leaves a shared grant alone", async () => {
  const api = fakeApi();
  await createAccess({ api, board: "team", me: "ada" }).open(
    channelRule(SECRET, "secret"),
  );
  assert.deepEqual(
    api.calls.map((c) => c.slice(0, 3)),
    [
      ["removeGrant", "team", "g6"],
      ["removeGrant", "team", "g5"],
      ["removeGrant", "team", "g7"],
    ],
  );
});

test("a refusal from the board is thrown on, for the screen to word", async () => {
  const api = fakeApi();
  api.createGrants = async () => {
    throw Object.assign(new Error("lock"), {
      status: 409,
      code: "grant_lockout",
    });
  };
  await assert.rejects(
    createAccess({ api, board: "team", me: "ada" }).keep(
      "secret",
      "private",
      null,
    ),
    (e) => hasCode(e, "grant_lockout"),
  );
});

test("a read-only channel: everyone reads, the people with a grant to write are listed, and it switches in place", async () => {
  const grants: Grant[] = [
    { id: "g1", principals: [user("ada")], can: { "news/": "all" } },
    {
      id: "g2",
      principals: [{ kind: "everyone" }],
      can: { "news/": ["read", "react"] },
    },
    { id: "g3", principals: [user("bob")], can: { "news/": ["read"] } },
  ];
  const rule = channelRule(grants, "news");
  assert.equal(rule.use, "read_only");
  assert.deepEqual(rule.locks, ["g2"]);
  assert.deepEqual(
    peopleOf(rule, "ada").map((p) => p.login),
    ["ada"],
    "bob only reads, like everyone",
  );
  const calls: unknown[] = [];
  const api = {
    grants: async () => ({ grants }),
    createGrants: async (...a: unknown[]) => calls.push(["create", ...a]),
    updateGrant: async (...a: unknown[]) => calls.push(["update", ...a]),
    removeGrant: async (...a: unknown[]) => calls.push(["remove", ...a]),
  };
  const access = createAccess({
    api: api as unknown as Parameters<typeof createAccess>[0]["api"],
    board: "team",
    me: "ada",
  });
  await access.keep("news", "private", rule);
  await access.keep("plain", "read_only", channelRule([], "plain"));
  await access.open(rule);
  assert.deepEqual(calls, [
    ["update", "team", "g2", { can: { "news/": [] } }],
    ["create", "team", keepBatch("plain", "ada", "read_only")],
    ["remove", "team", "g2"],
    ["remove", "team", "g1"],
    ["remove", "team", "g3"],
  ]);
});

test("where I may write: the most specific pattern decides, and nothing said yet holds nothing back", () => {
  const can = {
    "*": ["read", "post"],
    "news/": ["read", "react"],
    "news/team/": "all" as const,
  };
  assert.equal(writable(can, "general"), true);
  assert.equal(writable(can, "news"), false);
  assert.equal(writable(can, "news/old"), false);
  assert.equal(writable(can, "news/team"), true);
  assert.equal(writable({}, "general"), false);
  assert.equal(writable(null, "news"), true);
});
