// What an agent proposes to do again and again, read out of its answer, and its times in words (src/connectors/automation.ts).
import test from "node:test";
import assert from "node:assert/strict";

import type { Automation } from "../src/api/answers.ts";
import { proposedIn, sameIn, whenOf } from "../src/connectors/automation.ts";

const block = (o: unknown) =>
  `\`\`\`automation\n${typeof o === "string" ? o : JSON.stringify(o)}\n\`\`\``;
const good = { text: "Tell me what broke.", days: [5, 1, 1, 3], time: "09:00" };

test("the block is a card, and the words around it stay", () => {
  assert.deepEqual(proposedIn(`I will look each morning.\n\n${block(good)}`), {
    said: "I will look each morning.",
    proposal: { ...good, days: [1, 3, 5] },
  });
  assert.deepEqual(
    proposedIn(`${block(good)}\nTurn it on when you like.`).said,
    "Turn it on when you like.",
  );
  assert.deepEqual(proposedIn("Nothing to repeat."), {
    said: "Nothing to repeat.",
    proposal: null,
  });
});

test("while it is written the block does not show, and there is nothing to turn on yet", () => {
  for (const part of [
    "```automation",
    '```automation\n{"text": "Te',
    block(good),
  ])
    assert.deepEqual(proposedIn(`Each morning.\n${part}`, true), {
      said: "Each morning.",
      proposal: null,
    });
});

test("a block that cannot be turned on stays in the answer as it is written", () => {
  for (const bad of [
    "not json",
    "null",
    { ...good, text: " " },
    { ...good, days: [] },
    { ...good, days: [0] },
    { ...good, days: ["1"] },
    { ...good, time: "9:00" },
    { ...good, time: "24:00" },
    { text: "x" },
  ]) {
    const answer = `Each morning.\n${block(bad)}`;
    assert.deepEqual(
      proposedIn(answer),
      { said: answer, proposal: null },
      JSON.stringify(bad),
    );
  }
});

test("its times are said as a person says them", () => {
  const said = (days: number[], zone?: string) =>
    whenOf({ days, time: "14:05", zone }, "Europe/Madrid");
  assert.deepEqual(
    [
      [1, 2, 3, 4, 5, 6, 7],
      [1, 2, 3, 4, 5],
      [6, 7],
      [3],
      [1, 4],
      [1, 3, 5],
    ].map((d) => said(d)),
    [
      "Every day at 14:05",
      "Weekdays at 14:05",
      "Weekends at 14:05",
      "Wednesdays at 14:05",
      "Mondays and Thursdays at 14:05",
      "Mondays, Wednesdays and Fridays at 14:05",
    ],
  );
  assert.equal(said([3], "Europe/Madrid"), "Wednesdays at 14:05");
  assert.equal(
    said([3], "America/New_York"),
    "Wednesdays at 14:05 (New York time)",
  );
});

test("one I turned on before is the same one, whatever zone it was made in", () => {
  const mine = {
    id: "s1",
    channel: "agents/ada/claude",
    text: "x",
    days: [1, 2],
    time: "09:00",
    zone: "UTC",
    on: false,
  } as Automation;
  assert.equal(
    sameIn([mine], mine.channel, { text: "x", days: [1, 2], time: "09:00" }),
    mine,
  );
  assert.equal(
    sameIn([mine], mine.channel, { text: "x", days: [1], time: "09:00" }),
    null,
  );
  assert.equal(
    sameIn([mine], "agents/ada/codex", {
      text: "x",
      days: [1, 2],
      time: "09:00",
    }),
    null,
  );
});
