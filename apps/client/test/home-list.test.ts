// test/home-list.test.ts -- each conversation is on Home once, in the group that says what it needs.

import test from "node:test";
import assert from "node:assert/strict";

import { homeList, needsOf } from "../src/home/home-list.ts";
import type { InboxItem } from "../src/home/inbox.ts";
import type { Recent, Standing } from "../src/home/recent.ts";

const ask = (root: string, at: number): InboxItem => ({
  kind: "ask",
  id: `ask:${root}`,
  ask: "q",
  channel: "agents/ada/pod",
  root,
  agent: "ada/pod",
  wants: "npm test",
  at,
  hot: true,
});
const review = (id: string, root: string | null, at: number): InboxItem => ({
  kind: "review",
  id: `review:${id}`,
  review: id,
  title: "T",
  repo: "web",
  by: "ada/pod",
  files: 1,
  added: 1,
  removed: 0,
  conversation: root ? { channel: "agents/ada/pod", root } : null,
  at,
  hot: true,
});
const mention = (root: string, hot: boolean): InboxItem => ({
  kind: "mention",
  id: `mention:${root}`,
  channel: "team",
  root,
  by: "cy",
  text: "look",
  review: null,
  at: 1,
  hot,
});
const recent = (root: string, standing: Standing): Recent => ({
  root,
  channel: "agents/ada/pod",
  title: root,
  agent: "ada.pod",
  standing,
  doing: null,
  since: 1,
  at: 1,
});

test("what needs me: each conversation once, its question before its review, and nothing I have read", () => {
  assert.deepEqual(
    needsOf([
      review("r1", "1", 9),
      ask("1", 5),
      review("r2", null, 4),
      mention("7", true),
      mention("8", false),
    ]).map((i) => i.id),
    ["ask:1", "review:r2", "mention:7"],
  );
  assert.deepEqual(
    needsOf([review("r1", "1", 9), review("r0", "1", 5)]).map((i) => i.id),
    ["review:r1"],
    "two reviews of one conversation are one line",
  );
});

test("the three groups: a conversation that needs me is under neither of the others", () => {
  const l = homeList(
    [review("r1", "1", 9)],
    [
      recent("1", "done"),
      recent("2", "running"),
      recent("3", "asked"),
      recent("4", "stale"),
      recent("5", "failed"),
      recent("6", "done"),
    ],
  );
  assert.deepEqual(
    l.needs.map((i) => i.id),
    ["review:r1"],
  );
  assert.deepEqual(
    l.working.map((r) => r.root),
    ["2", "3", "4"],
  );
  assert.deepEqual(
    l.done.map((r) => r.root),
    ["5", "6"],
  );
});
