// test/team.test.ts -- the people of the team: everyone but me, once, whoever has a working agent first.

import test from "node:test";
import assert from "node:assert/strict";

import * as S from "../src/chat/chat-store.ts";
import { peopleOf } from "../src/team/team.ts";

test("the other people, each with their agents; the one whose agent works is first; I am not among them", () => {
  const list = [
    { id: "ada.pod", online: true, info: {} },
    { id: "bob.pod", online: false, info: {} },
    { id: "cy.pod", online: true, info: { working: true, task: "the search" } },
  ];
  const s = (
    [
      { type: "me", me: S.meOf("ada") },
      { type: "agents", list },
    ] satisfies S.Action[]
  ).reduce(S.reduce, S.initial(null));
  s.actors.x = {
    id: "gateway:user:dee",
    kind: "person",
    handle: "dee",
    name: "dee",
  };
  s.actors.y = {
    id: "gateway:user:bob",
    kind: "person",
    handle: "Bob",
    name: "bob",
  };
  const people = peopleOf(s);
  assert.deepEqual(
    people.map((p) => [p.login, p.agents.length]),
    [
      ["cy", 1],
      ["bob", 1],
      ["dee", 0],
    ],
  );
  assert.equal(people[0]?.agents[0]?.task, "the search");
});
