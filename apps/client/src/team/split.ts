// src/team/split.ts -- one goal split into tasks that people take one by one. My agent proposes them in its answer (the block
// that packages/coordinator/src/agent/prompt.ts tells it to write); the app shows a card in its place, where I change them and share
// them. Shared, they are ordinary tasks of a channel, made in one write, each with the same two labels: which goal it belongs to,
// and the goal in words. Nothing else is stored: how far the goal is, is counted from its tasks. Plain TypeScript (split.test.ts).

import type { Message, TaskRoot } from "../api/answers.ts";
import { cutBlock } from "../chat/answer-block.ts";
import { isTask, type MaybeTask } from "./tasks.ts";

/** A goal and the tasks that reach it. */
export interface Split {
  goal: string;
  tasks: string[];
}

/** The labels of a shared goal's tasks: its key, and the goal in words. */
const KEY = "split";
const GOAL = "split.goal";
/** More than a team takes in at a glance. */
export const TASKS_MAX = 20;
/** What fits a label of the board. */
export const GOAL_MAX = 200;

/** One line, as a label holds it. */
const line = (v: unknown): string =>
  typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";

/** What may be shared: the words trimmed and the empty tasks left out; null while that is no goal with tasks. */
export function shareable(v: Split): Split | null {
  const goal = line(v.goal);
  const tasks = v.tasks.map((t) => t.trim()).filter(Boolean);
  return goal &&
    goal.length <= GOAL_MAX &&
    tasks.length &&
    tasks.length <= TASKS_MAX
    ? { goal, tasks }
    : null;
}

function read(value: unknown): Split | null {
  const v = value as { goal?: unknown; tasks?: unknown } | null;
  if (!Array.isArray(v?.tasks) || !v.tasks.every((t) => typeof t === "string"))
    return null;
  return shareable({ goal: line(v.goal), tasks: v.tasks });
}

/** An answer without the block, and the goal it splits (src/chat/answer-block.ts). */
export const splitIn = (answer: string, going = false) =>
  cutBlock(answer, "tasks", read, going);

/** The key of what an answer of my agent's proposes: sharing it twice makes its tasks once. */
export const keyOf = (answer: Pick<Message, "id">): string =>
  `split-${answer.id}`;

/** The tasks as the board takes them, in one write. */
export const batchOf = (key: string, { goal, tasks }: Split) =>
  tasks.map((text) => ({ text, labels: { [KEY]: key, [GOAL]: goal } }));

/** The label that lists a goal's tasks. */
export const labelOf = (key: string): string => `${KEY}=${key}`;

/** A shared goal as it stands. */
export interface Goal {
  key: string;
  goal: string;
  tasks: TaskRoot[];
  done: number;
  /** Without the canceled ones. */
  total: number;
}

const goalKey = (m: Pick<Message, "labels">): string | null =>
  (m.labels?.[GOAL] && m.labels[KEY]) || null;

/** One goal of the messages the page has (the store's), or null with no task of it. Tasks come in the order they were proposed. */
export function goalIn(
  messages: Readonly<Record<string, MaybeTask | undefined>>,
  key: string,
): Goal | null {
  const tasks = Object.values(messages)
    .filter(isTask)
    .filter((m) => goalKey(m) === key)
    .sort((a, b) => Number(a.id) - Number(b.id));
  const [first] = tasks;
  if (!first) return null;
  return {
    key,
    goal: first.labels?.[GOAL] ?? "",
    tasks,
    done: tasks.filter((m) => m.task.state === "completed").length,
    total: tasks.filter((m) => m.task.state !== "canceled").length,
  };
}

/** A list of tasks with those of one goal together, at the place of the goal's first. */
export function byGoal(
  tasks: readonly TaskRoot[],
): { key: string | null; tasks: TaskRoot[] }[] {
  const out: { key: string | null; tasks: TaskRoot[] }[] = [];
  for (const m of tasks) {
    const key = goalKey(m);
    const group = key && out.find((g) => g.key === key);
    if (group) group.tasks.push(m);
    else out.push({ key, tasks: [m] });
  }
  return out;
}
