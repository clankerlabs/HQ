import test from "node:test";
import assert from "node:assert/strict";

import {
  applies,
  createIncoming,
  hooksFor,
  validName,
  type IncomingApi,
} from "../src/connectors/incoming.ts";

test("a hook name is letters, digits, spaces, - and _, up to 60, and starts with a letter or digit", () => {
  for (const ok of [
    "Build bot",
    "ci-1",
    "a",
    "x_y z",
    " padded ",
    "a".repeat(60),
  ])
    assert.equal(validName(ok), true, ok);
  for (const bad of [
    "",
    "   ",
    "-start",
    "_start",
    "a/b",
    "bot!",
    "a".repeat(61),
    "tab\there",
  ])
    assert.equal(validName(bad), false, JSON.stringify(bad));
});

test("hooks post to the workspace's own board only", () => {
  assert.equal(applies("web", "web"), true);
  assert.equal(applies("ops", "web"), false);
  assert.equal(applies("", ""), false);
  assert.equal(applies(null, null), false);
});

test("a channel's hooks are the ones for it, oldest first", () => {
  const hooks = [
    {
      id: "c",
      name: "c",
      channel: "alerts",
      createdAt: "2026-12-03T10:00:00Z",
    },
    {
      id: "a",
      name: "a",
      channel: "alerts",
      createdAt: "2026-12-01T10:00:00Z",
    },
    { id: "x", name: "x", channel: "other", createdAt: "2026-12-02T10:00:00Z" },
  ];
  assert.deepEqual(
    hooksFor(hooks, "alerts").map((h) => h.id),
    ["a", "c"],
  );
  assert.deepEqual(hooksFor(null, "alerts"), []);
});

test("listing asks for mine and keeps one channel; making one trims the name and answers the address", async () => {
  const calls: unknown[][] = [];
  const api: IncomingApi = {
    hooks: async (ws) => {
      calls.push(["hooks", ws]);
      return {
        hooks: [
          {
            id: "h1",
            name: "bot",
            channel: "alerts",
            createdAt: "2026-12-01T00:00:00Z",
          },
          { id: "h2", name: "other", channel: "x" },
        ],
      };
    },
    createHook: async (ws, body) => {
      calls.push(["create", ws, body]);
      return {
        id: "h3",
        ...body,
        url: "https://api.example.test/hooks/h3/s3cret",
      };
    },
    revokeHook: async (ws, id) => {
      calls.push(["revoke", ws, id]);
      return { ok: true };
    },
  };
  const incoming = createIncoming({ api, ws: "team" });
  assert.deepEqual(
    (await incoming.list("alerts")).map((h) => h.id),
    ["h1"],
  );
  const made = await incoming.create("alerts", "  Build bot ");
  assert.equal(made.url, "https://api.example.test/hooks/h3/s3cret");
  assert.deepEqual(calls[1], [
    "create",
    "team",
    { channel: "alerts", name: "Build bot" },
  ]);
  await incoming.revoke("h3");
  assert.deepEqual(calls[2], ["revoke", "team", "h3"]);
});

test("a bad name is refused before anything is sent", async () => {
  const api: IncomingApi = {
    hooks: async () => ({}),
    createHook: async () => {
      throw new Error("should not be called");
    },
    revokeHook: async () => undefined,
  };
  await assert.rejects(
    createIncoming({ api, ws: "team" }).create("alerts", "no/slash"),
    (e: unknown) =>
      typeof e === "object" &&
      e !== null &&
      "code" in e &&
      e.code === "bad_name",
  );
});
