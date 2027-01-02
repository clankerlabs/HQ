// src/team/split-ask.tsx -- under an answer of MY agent that splits a goal into tasks: I change them, pick the channel and share
// them. The agent only proposes; the tap makes the tasks, as me. From then on the card says how each one stands, and a tap opens
// its thread. Teammates find the same goal under Team, Tasks (src/team/tasks-view.tsx), where each takes one.

import { Check, X } from "lucide-react";
import { useState } from "react";

import { Button, Input, Label, Textarea } from "@clankerlabs/common/ui";
import type { Message } from "@/api/answers.ts";
import { useApp } from "@/app/app-context.tsx";
import { Problem } from "@/app/confirmed.tsx";
import { boardAt, useNow } from "@/app/hooks.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { opened, useChat } from "@/chat/chat-provider.tsx";
import { writable } from "@/chat/access.ts";
import * as store from "@/chat/chat-store.ts";
import { TASKS } from "@/copy/index.ts";
import { ChannelSelect } from "@/team/channel-select.tsx";
import { GoalHead } from "@/team/goal-head.tsx";
import {
  GOAL_MAX,
  goalIn,
  keyOf,
  shareable,
  TASKS_MAX,
  type Goal,
  type Split,
} from "@/team/split.ts";
import { rowOf } from "@/team/tasks.ts";

const STATE_WORDS: Readonly<Record<string, string | undefined>> = TASKS.state;
const CARD =
  "flex flex-col gap-3 rounded-(--radius-panel) border border-border border-l-[3px] border-l-primary bg-card p-3";

/** `m` is a finished answer of my agent's, in its own channel. */
export function SplitAsk({ m, proposal }: { m: Message; proposal: Split }) {
  const { state, actions } = useChat();
  const key = keyOf(m);
  const read = useRead(actions ? () => actions.loadGoal(key) : null, [
    actions,
    key,
  ]);
  const goal = goalIn(state.messages, key);
  if (goal) return <Shared goal={goal} />;
  // Nothing to press before it is known whether it was shared already.
  if (read.state !== "ready" && !read.error) return null;
  return <Proposed taskKey={key} proposal={proposal} />;
}

function Shared({ goal }: { goal: Goal }) {
  const { navigate } = useApp();
  const { state, board } = useChat();
  const now = useNow(15000);
  return (
    <div className={CARD} data-testid="split-shared">
      <GoalHead goal={goal} />
      <ul className="flex flex-col">
        {goal.tasks.map((t) => {
          const row = rowOf(t, { now });
          return (
            <li key={t.id}>
              <button
                type="button"
                className="tap-row flex w-full items-center gap-3 py-2 text-left text-sm"
                onClick={() =>
                  navigate(boardAt(board, { channel: t.channel, thread: t.id }))
                }
                data-testid={`split-task-${t.id}`}
                data-state={row.state}
              >
                <span className="flex size-4 shrink-0 items-center justify-center border border-border text-success">
                  {row.state === "completed" ? (
                    <Check className="size-3" aria-hidden="true" />
                  ) : null}
                </span>
                <span className="line-clamp-2 min-w-0 flex-1">{row.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {row.holder
                    ? store.nameOf(state, store.handleOfActor(row.holder))
                    : (STATE_WORDS[row.state] ?? row.state)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Proposed({ taskKey, proposal }: { taskKey: string; proposal: Split }) {
  const { state, actions, sidebar } = useChat();
  const channels = sidebar.channels
    .map((c) => c.path)
    .filter((c) => writable(state.me?.can ?? null, c));
  const [picked, setPicked] = useState<string | null>(null);
  const [goal, setGoal] = useState(proposal.goal);
  // Each task keeps its key, so that taking one out leaves the others' fields as they are.
  const [tasks, setTasks] = useState(() =>
    proposal.tasks.map((text, key) => ({ key, text })),
  );
  const sharing = useSubmit();
  const channel = picked ?? channels[0] ?? "";
  const split = shareable({ goal, tasks: tasks.map((t) => t.text) });
  const share = () =>
    sharing.run(async () => {
      if (split) await opened(actions).shareGoal(channel, taskKey, split);
    });
  return (
    <div className={CARD} data-testid="split-ask">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${taskKey}-goal`}>{TASKS.goalLabel}</Label>
        <Input
          id={`${taskKey}-goal`}
          value={goal}
          maxLength={GOAL_MAX}
          onChange={(e) => setGoal(e.target.value)}
          data-testid="split-goal"
        />
      </div>
      <ol className="flex flex-col gap-2">
        {tasks.map(({ key, text }, i) => (
          <li key={key} className="flex items-start gap-2">
            <Textarea
              rows={1}
              className="min-h-11"
              aria-label={TASKS.taskLabel(i + 1)}
              value={text}
              onChange={(e) =>
                setTasks((all) =>
                  all.map((t) =>
                    t.key === key ? { key, text: e.target.value } : t,
                  ),
                )
              }
              data-testid={`split-text-${i}`}
            />
            <Button
              size="icon"
              variant="ghost"
              className="pointer-coarse:size-11"
              aria-label={TASKS.removeTask(i + 1)}
              onClick={() =>
                setTasks((all) => all.filter((t) => t.key !== key))
              }
              data-testid={`split-remove-${i}`}
            >
              <X aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ol>
      {tasks.length < TASKS_MAX ? (
        <button
          type="button"
          className="link-action self-start text-sm"
          onClick={() =>
            setTasks((all) => [
              ...all,
              { key: Math.max(-1, ...all.map((t) => t.key)) + 1, text: "" },
            ])
          }
          data-testid="split-add"
        >
          {TASKS.anotherTask}
        </button>
      ) : null}
      {channels.length > 1 ? (
        <ChannelSelect
          id="split-channel"
          channels={channels}
          value={channel}
          onChange={setPicked}
        />
      ) : null}
      <Button
        className="self-start max-sm:w-full"
        disabled={sharing.busy || !split || !channel}
        onClick={share}
        data-testid="split-share"
      >
        {TASKS.share}
      </Button>
      <Problem text={sharing.error} testID="split-problem" />
    </div>
  );
}
