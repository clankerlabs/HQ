// A goal my agent splits into tasks: read out of its answer, shared as ordinary tasks, and counted from them (src/team/split.ts).
import test from "node:test";
import assert from "node:assert/strict";

import type { TaskRoot } from "../src/team/tasks.ts";
import {
  batchOf,
  byGoal,
  goalIn,
  GOAL_MAX,
  keyOf,
  shareable,
  splitIn,
  TASKS_MAX,
} from "../src/team/split.ts";

const good = { goal: "Pay by card", tasks: ["The form.", "The payment."] };
const block = (o: unknown) => `\`\`\`tasks\n${JSON.stringify(o)}\n\`\`\``;

test("the block is a card, and the words around it stay; while it is written it is left out", () => {
  const answer = `Two parts.\n\n${block(good)}`;
  assert.deepEqual(splitIn(answer), { said: "Two parts.", proposal: good });
  assert.deepEqual(splitIn(answer, true), {
    said: "Two parts.",
    proposal: null,
  });
  assert.deepEqual(splitIn("No tasks."), { said: "No tasks.", proposal: null });
});

test("a block that cannot be shared stays in the answer as it is written", () => {
  for (const bad of [
    null,
    { goal: "x" },
    { ...good, goal: " " },
    { ...good, goal: "x".repeat(GOAL_MAX + 1) },
    { ...good, tasks: [] },
    { ...good, tasks: ["  "] },
    { ...good, tasks: ["a", 1] },
    { ...good, tasks: Array(TASKS_MAX + 1).fill("a") },
  ]) {
    const answer = `Parts.\n${block(bad)}`;
    assert.deepEqual(splitIn(answer), { said: answer, proposal: null });
  }
});

test("what is shared: a goal of one line, and no empty task", () => {
  assert.deepEqual(
    shareable({ goal: " Pay\nby card ", tasks: ["a ", "", " b"] }),
    {
      goal: "Pay by card",
      tasks: ["a", "b"],
    },
  );
});

test("a shared goal is its tasks: in their order, counted done without the canceled, together in a list", () => {
  const key = keyOf({ id: "7" });
  const states = ["completed", "ready", "canceled"];
  const shared = batchOf(key, { goal: "Pay", tasks: ["a", "b", "c"] }).map(
    (t, i): TaskRoot => ({
      ...t,
      id: String(9 + i),
      channel: "team",
      createdAt: "",
      task: { state: states[i] ?? "" },
    }),
  );
  const [a, b, c] = shared as [TaskRoot, TaskRoot, TaskRoot];
  const alone: TaskRoot = { ...a, id: "8", labels: {} };
  const goal = goalIn({ 11: c, 10: b, 9: a, 8: alone }, key);
  assert.deepEqual(goal, {
    key,
    goal: "Pay",
    tasks: [a, b, c],
    done: 1,
    total: 2,
  });
  assert.equal(goalIn({ 8: alone }, key), null);
  assert.deepEqual(byGoal([b, alone, a]), [
    { key, tasks: [b, a] },
    { key: null, tasks: [alone] },
  ]);
});
