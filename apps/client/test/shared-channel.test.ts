// Who is who in a channel shared between two companies (src/chat/board-reads.ts, src/chat/handles.ts).
import test from "node:test";
import assert from "node:assert/strict";
import * as S from "../src/chat/chat-store.ts";
import type { Board } from "../src/api/answers.ts";
import { inline } from "../src/chat/chat-view.ts";
import { peopleOf } from "../src/team/team.ts";

const person = (id: string, handle: string) => ({
  id,
  kind: "person" as const,
  handle,
  name: handle,
});
const actors: S.Action = {
  type: "actors",
  list: [
    person("gateway:user:ada", "ada"),
    person("gateway:user:bob", "bob"),
    person("gateway:peer:beta-gmbh:bea", "bea--beta-gmbh"),
  ],
};
const open = (login: string, board: Board, ...more: S.Action[]) =>
  [
    { type: "me", me: S.meOf(login) } satisfies S.Action,
    { type: "boards", list: [board] } satisfies S.Action,
    { type: "board", name: board.name } satisfies S.Action,
    actors,
    ...more,
  ].reduce(S.reduce, S.initial(null));

test("at home the other company's people carry its name, and are not of the team", () => {
  const s = open(
    "ada",
    { name: "acme" },
    {
      type: "shares",
      shares: [
        {
          id: "1",
          channel: "support",
          partner: "Beta GmbH",
          peer: "beta-gmbh",
          write: true,
          state: "accepted",
        },
      ],
    },
  );
  assert.equal(S.nameOf(s, "bea--beta-gmbh"), "bea (Beta GmbH)");
  assert.equal(S.nameOf(s, "bob"), "bob");
  assert.equal(S.sharedWith(s, "support")?.partner, "Beta GmbH");
  assert.equal(S.sharedWith(s, "general"), undefined);
  assert.deepEqual(S.mentionable(s), ["bea--beta-gmbh", "bob"]);
  assert.deepEqual(
    peopleOf(s).map((p) => p.login),
    ["bob"],
  );
});

test("in their channel it is the other way round, and only who wrote there can be tagged", () => {
  const s = open(
    "carl",
    {
      name: "acme-support",
      from: { hq: "acme", channel: "support", write: true },
    },
    { type: "agents", list: [{ id: "dan.pod", online: true, info: {} }] },
  );
  assert.equal(S.nameOf(s, "ada"), "ada (acme)");
  assert.equal(S.nameOf(s, "bea--beta-gmbh"), "bea");
  assert.deepEqual(S.mentionable(s), ["ada", "bea--beta-gmbh", "bob"]);
  assert.deepEqual(peopleOf(s), []);
});

test("a mention of them reads as a name", () => {
  assert.deepEqual(inline("@[gateway:peer:beta:bea] thanks"), [
    {
      type: "mention",
      text: "@bea (beta)",
      id: "bea--beta",
      actor: "gateway:peer:beta:bea",
    },
    { type: "text", text: " thanks" },
  ]);
});
