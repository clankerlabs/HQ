// test/connecting.test.ts -- the step connecting an account is at, and how the last try at it ended.

import test from "node:test";
import assert from "node:assert/strict";

import type {
  AccountConnection,
  AccountMethod,
  SignInSetup,
} from "../src/api/answers.ts";
import {
  askedAt,
  goesOn,
  keep,
  keptOf,
  stepOf,
  stopOf,
  type Step,
} from "../src/connectors/connecting.ts";

const at = (over: Partial<AccountConnection> = {}): AccountConnection => ({
  id: "con_1",
  status: "pending",
  app: "GitHub",
  ...over,
});
const setup = (over: Partial<SignInSetup> = {}): SignInSetup => ({
  redirectUri: "https://hq.example/back",
  guide: "",
  clientId: "",
  making: { by: "button", owners: [] },
  ...over,
});
const signIn = (ready: boolean, s?: SignInSetup): AccountMethod => ({
  id: "oauth",
  kind: "sign-in",
  label: "GitHub",
  ready,
  ...(s ? { setup: s } : {}),
});
const key: AccountMethod = {
  id: "key",
  kind: "fields",
  label: "Token",
  fields: [],
};
const install = {
  page: "https://github.example/install",
  projects: ["acme/web"],
};

test("the step is what the integration last answered, for the way the person goes", () => {
  const step = (c: AccountConnection, m?: AccountMethod) => stepOf(c, m).at;
  assert.equal(step(at(), signIn(false, setup())), "setup");
  assert.equal(step(at(), signIn(true, setup({ install }))), "projects");
  assert.equal(
    step(at(), signIn(true, setup())),
    "sign-in",
    "a manager whose team is set up",
  );
  assert.equal(step(at(), signIn(true)), "sign-in", "anybody else");
  assert.equal(
    step(at(), signIn(false)),
    "ask",
    "not set up, and not theirs to do",
  );
  assert.equal(step(at(), key), "key");
  assert.equal(step(at({ url: "https://tools.example/x" })), "page");
  assert.equal(
    step(at()),
    "expired",
    "a connection that offers no way leads nowhere: start again",
  );
  assert.equal(step(at({ status: "expired" }), key), "expired");
  assert.deepEqual(stepOf(at({ status: "completed", account: "octo" }), key), {
    at: "connected",
    account: "octo",
  });
});

test("a press goes straight on to the service once, unless there is something to know or to choose first", () => {
  const signing = stepOf(at(), signIn(true));
  const own = { shared: false, ways: 1 };
  assert.equal(goesOn(signing, { go: "sign-in" }, own), true);
  assert.equal(
    goesOn(signing, {}, own),
    false,
    "nobody pressed: an address opened by itself leaves for nowhere",
  );
  assert.equal(
    goesOn(signing, { go: "sign-in" }, { ...own, shared: true }),
    false,
  );
  assert.equal(
    goesOn(signing, { go: "sign-in" }, { ...own, shared: null }),
    false,
  );
  assert.equal(goesOn(signing, { go: "sign-in" }, { ...own, ways: 2 }), false);
  const projects = stepOf(at(), signIn(true, setup({ install })));
  assert.equal(goesOn(projects, { go: "projects" }, own), true);
  assert.equal(
    goesOn(projects, { go: "sign-in" }, own),
    false,
    "left open by an earlier try: the page says what is missing",
  );
  assert.equal(
    goesOn(stepOf(at(), signIn(false, setup())), { go: "sign-in" }, own),
    false,
  );
});

test("how the last try ended is said at the step it was made at, and nowhere else", () => {
  const steps: Record<"setup" | "projects" | "sign-in" | "connected", Step> = {
    setup: stepOf(at(), signIn(false, setup())),
    projects: stepOf(at(), signIn(true, setup({ install }))),
    "sign-in": stepOf(at(), signIn(true)),
    connected: stepOf(at({ status: "completed" }), undefined),
  };
  assert.equal(stopOf(steps.setup, {}, null), null, "not tried yet");
  assert.equal(stopOf(steps.setup, { left: "setup" }, null), "unfinished");
  assert.equal(
    stopOf(steps.projects, { left: "setup" }, null),
    null,
    "it went on: nothing to say",
  );
  assert.equal(
    stopOf(steps.projects, { left: "projects" }, null),
    "unfinished",
  );
  assert.equal(
    stopOf(steps.projects, { left: "projects", requested: true }, null),
    "requested",
  );
  assert.equal(
    stopOf(steps["sign-in"], { left: "sign-in" }, "cancelled"),
    "cancelled",
  );
  assert.equal(
    stopOf(steps["sign-in"], { left: "sign-in" }, "failed"),
    "failed",
  );
  assert.equal(
    stopOf(steps["sign-in"], { left: "sign-in" }, null),
    "unfinished",
  );
  assert.equal(
    stopOf(steps["sign-in"], {}, "anything"),
    null,
    "an address says only what is known",
  );
  assert.equal(stopOf(steps.connected, { left: "sign-in" }, "failed"), null);
});

test("what this browser keeps is read back part by part, and only an address of this app is gone back to", () => {
  const kept = new Map<string, string>();
  const store = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
  };
  assert.deepEqual(keptOf(store, "con_1"), {});
  keep(store, "con_1", {
    left: "setup",
    back: "/boards/team/c/general?thread=m1",
  });
  keep(store, "con_1", { go: "projects" });
  assert.deepEqual(keptOf(store, "con_1"), {
    left: "setup",
    go: "projects",
    back: "/boards/team/c/general?thread=m1",
  });
  keep(store, "con_1", { go: undefined });
  assert.deepEqual(keptOf(store, "con_1"), {
    left: "setup",
    back: "/boards/team/c/general?thread=m1",
  });
  keep(store, "con_3", { start: true });
  assert.deepEqual(keptOf(store, "con_3"), { start: true });
  assert.deepEqual(keptOf(store, "con_2"), {});
  for (const back of [
    "https://elsewhere.example",
    "//elsewhere.example",
    "/\\elsewhere.example",
    7,
  ]) {
    kept.set("hq.connecting.con_1", JSON.stringify({ back, left: "x" }));
    assert.deepEqual(keptOf(store, "con_1"), {}, String(back));
  }
  kept.set("hq.connecting.con_1", "{");
  assert.deepEqual(keptOf(store, "con_1"), {});
  const refuses = {
    getItem: () => {
      throw new Error("no");
    },
    setItem: () => {
      throw new Error("no");
    },
  };
  keep(refuses, "con_1", { left: "setup" });
  assert.deepEqual(keptOf(refuses, "con_1"), {});
  assert.deepEqual(keptOf(null, "con_1"), {});
});

test("the account an answer asks for is found by its address, in whatever words it stands, and no other address is one", () => {
  const con = { integration: null, connection: "con_1" };
  assert.deepEqual(
    askedAt(
      "I need GitHub first: https://tools.example/org/acme/connections/con_1.",
    ),
    con,
  );
  assert.deepEqual(
    askedAt(
      "See https://docs.example/a, then [connect it](https://tools.example/org/acme/connections/con_1).",
    ),
    con,
  );
  assert.deepEqual(askedAt("**https://hq.example/account/tools/con_1?x=1**"), {
    integration: "tools",
    connection: "con_1",
  });
  for (const t of [
    "",
    "org/acme/connections/con_1",
    "https://tools.example/org/acme/connections/",
    "https://hq.example/account/tools/con_1/app",
    "https://hq.example/account/return",
    "https://x.example/a/org/acme/connections/con_1",
  ])
    assert.equal(askedAt(t), null, t);
});
