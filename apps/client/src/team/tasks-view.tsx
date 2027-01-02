// src/team/tasks-view.tsx -- Team's tasks: each a thread with a state, handed to my agent, taken for a while by one person or
// agent, and finished or given back. What is open is listed, mine first; what is done only when asked for. A row says
// where the task is and what its person may do with it; a tap on the words opens the thread. The rules of who may do
// what, and the claims this tab holds, are src/team/tasks.ts; the board's own protocol decides everything else (a task taken
// by someone else is simply not offered). The tasks of one goal (src/team/split.ts) stand together under it, with how far it is.
//
// Finishing and adding take text, so they are a full-screen page on a phone and
// a dialog on a wide screen (components/ui/responsive-sheet.tsx).

import { useState, type FormEvent, type ReactNode } from "react";

import { Button } from "@clankerlabs/common/ui";
import { Label } from "@clankerlabs/common/ui";
import { Segmented } from "@clankerlabs/common/ui";
import { Textarea } from "@clankerlabs/common/ui";
import { ResponsiveSheet, SheetSubmit } from "@/app/responsive-sheet.tsx";
import { writable } from "@/chat/access.ts";
import * as store from "@/chat/chat-store.ts";
import { CHAT, TASKS } from "@/copy/index.ts";
import { ChannelSelect } from "@/team/channel-select.tsx";
import { GoalHead } from "@/team/goal-head.tsx";
import { byGoal, goalIn } from "@/team/split.ts";
import { listFor, rowOf, type TaskRoot, type TaskRow } from "@/team/tasks.ts";
import { duration } from "@/team/workspace.ts";
import { opened, useChat, type ChatActions } from "@/chat/chat-provider.tsx";
import { useApp } from "../app/app-context.tsx";
import { boardAt, useNow } from "../app/hooks.ts";
import { Group, Stale, Unread } from "../app/screen.tsx";
import { MyAgentPick } from "@/composer/agent-pick.tsx";
import { ticketDraft } from "@/chat/ask.ts";
import { useAsk, useMyAgent } from "../chat/use-ask.ts";
import { useRead } from "../app/use-read.ts";
import { useSubmit } from "../app/use-submit.ts";

const STATE_WORDS: Readonly<Record<string, string | undefined>> = TASKS.state;
const TONE: Record<string, string | undefined> = {
  failed: "text-destructive",
  blocked: "text-warning",
};

function FinishForm({ row, onDone }: { row: TaskRow; onDone: () => void }) {
  const { actions } = useChat();
  const [outcome, setOutcome] = useState<"done" | "failed">("done");
  const [text, setText] = useState("");
  const failing = outcome === "failed";
  const epoch = row.held ? row.held.epoch : 0;
  const { busy, error, run, edited } = useSubmit();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const went = await run(async () => {
      if (failing && !text.trim()) throw new Error(TASKS.reasonNeeded);
      if (failing) await opened(actions).failTask(row.id, epoch, text.trim());
      else
        await opened(actions).finishTask(
          row.id,
          epoch,
          text.trim() || undefined,
        );
    });
    if (went) onDone();
  };
  return (
    <form
      id="finish-form"
      onSubmit={submit}
      className="flex min-h-0 flex-col gap-4"
      data-testid="finish-task"
    >
      <Segmented
        grid
        label={TASKS.finishTitle}
        testID="finish-outcome"
        value={outcome}
        onChange={(v) => {
          setOutcome(v);
          edited();
        }}
        options={[
          { value: "done", label: TASKS.done },
          { value: "failed", label: TASKS.couldNot },
        ]}
      />
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="finish-text">
          {failing ? TASKS.reasonLabel : TASKS.noteLabel}
        </Label>
        <Textarea
          id="finish-text"
          data-testid="finish-text"
          rows={4}
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoFocus
        />
      </div>
      {error ? (
        <p
          className="font-mono text-xs text-destructive"
          data-testid="finish-error"
        >
          {error}
        </p>
      ) : null}
      <SheetSubmit form="finish-form" testID="finish-submit" disabled={busy}>
        {failing ? TASKS.couldNot : TASKS.done}
      </SheetSubmit>
    </form>
  );
}

function NewTaskForm({ onDone }: { onDone: () => void }) {
  const { state, actions, sidebar: sb } = useChat();
  const { tell, available } = useAsk();
  const channels = sb.channels
    .map((c) => c.path)
    .filter((c) => writable(state.me?.can ?? null, c));
  const [channel, setChannel] = useState(channels[0] || "");
  const [text, setText] = useState("");
  const ready = !!channel && !!text.trim();
  const { busy, error, run } = useSubmit();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (
      ready &&
      (await run(() => opened(actions).createTask(channel, text.trim())))
    )
      onDone();
  };
  return (
    <form
      id="new-task-form"
      onSubmit={submit}
      className="flex min-h-0 flex-col gap-4"
      data-testid="new-task"
    >
      <ChannelSelect
        id="new-task-channel"
        channels={channels}
        value={channel}
        onChange={setChannel}
      />
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="new-task-text">{TASKS.textLabel}</Label>
        <Textarea
          id="new-task-text"
          data-testid="new-task-text"
          rows={4}
          value={text}
          placeholder={TASKS.textPlaceholder}
          onChange={(e) => setText(e.target.value)}
          autoFocus
        />
      </div>
      {error ? (
        <p
          className="font-mono text-xs text-destructive"
          data-testid="new-task-error"
        >
          {error}
        </p>
      ) : null}
      {available ? (
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="outline"
            className="self-start max-sm:w-full"
            disabled={busy || !text.trim()}
            onClick={() => tell(TASKS.splitMessage(text.trim()))}
            data-testid="new-task-split"
          >
            {TASKS.split}
          </Button>
          <MyAgentPick />
        </div>
      ) : null}
      <SheetSubmit
        form="new-task-form"
        testID="new-task-submit"
        disabled={busy || !ready}
      >
        {TASKS.add}
      </SheetSubmit>
    </form>
  );
}

interface RowProps {
  row: TaskRow;
  now: number;
  onOpen: () => void;
  onFinish: () => void;
  /** A call was refused: the board may have moved on (someone took it first), so the list is read again. */
  onRefused: () => void;
}

function Row({ row, now, onOpen, onFinish, onRefused }: RowProps) {
  const { state, actions } = useChat();
  const agent = useMyAgent().agent?.id;
  const { modelLabels, tell } = useAsk();
  const shared = store.sharedWith(state, row.channel);
  const { busy, error: problem, run } = useSubmit();
  const call = async (what: (a: ChatActions) => Promise<unknown>) => {
    if (!(await run(() => what(opened(actions))))) onRefused();
  };
  const holder = row.holder
    ? store.nameOf(state, store.handleOfActor(row.holder))
    : "";
  const left = row.until
    ? duration(Math.max(0, Date.parse(row.until) - now))
    : "";
  const detail =
    row.state === "claimed"
      ? row.mine
        ? TASKS.yoursFor(left)
        : TASKS.takenBy(holder)
      : row.needs && row.state === "waiting"
        ? TASKS.waitsFor(row.needs)
        : null;
  return (
    <li
      className="flex flex-col gap-2 px-4 py-2"
      data-testid={`task-${row.id}`}
    >
      <button
        type="button"
        onClick={onOpen}
        data-testid={`task-open-${row.id}`}
        className="tap-row flex min-w-0 flex-col text-left"
      >
        <span className="line-clamp-2 text-sm text-foreground">
          {row.title}
        </span>
        <span
          className="text-xs text-muted-foreground"
          data-testid={`task-detail-${row.id}`}
        >
          <span
            className={TONE[row.state]}
            data-testid={`task-state-${row.id}`}
          >
            {detail ?? STATE_WORDS[row.state] ?? row.state}
          </span>
          {` · #${row.channel}`}
        </span>
      </button>
      {row.result ? (
        <p className="line-clamp-3 text-sm whitespace-pre-wrap text-body">
          {TASKS.result(row.result)}
        </p>
      ) : null}
      {row.reason ? (
        <p className="line-clamp-3 text-sm whitespace-pre-wrap text-body">
          {TASKS.reason(row.reason)}
        </p>
      ) : null}
      {row.actions.includes("lost") ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid={`task-lost-${row.id}`}
        >
          {TASKS.lost}
        </p>
      ) : null}
      {row.actions.some((a) => a !== "lost") ? (
        <span className="flex flex-wrap gap-2">
          {row.actions.includes("ask") && agent ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={() => {
                // No agent writes where another company reads: mine is told in its own channel, and I answer them.
                if (shared) {
                  tell(ticketDraft(row.id, row.title, shared.partner), agent);
                  return;
                }
                // Asked in the task's own thread, where the agent then answers.
                opened(actions).send({
                  channel: row.channel,
                  re: row.id,
                  text: (row.suggested ? TASKS.askRelease : TASKS.askMessage)(
                    store.handleOf(agent),
                  ),
                  labels: modelLabels(agent),
                });
                onOpen();
              }}
              data-testid={`task-ask-${row.id}`}
              className="pointer-coarse:h-11"
            >
              {TASKS.askAgent}
            </Button>
          ) : null}
          {row.actions.includes("take") ? (
            <Button
              size="sm"
              variant={row.actions.includes("ask") ? "ghost" : "outline"}
              disabled={busy}
              onClick={() => call((a) => a.takeTask(row.id))}
              data-testid={`task-take-${row.id}`}
              className="pointer-coarse:h-11"
            >
              {TASKS.take}
            </Button>
          ) : null}
          {row.actions.includes("finish") ? (
            <Button
              size="sm"
              disabled={busy}
              onClick={onFinish}
              data-testid={`task-finish-${row.id}`}
              className="pointer-coarse:h-11"
            >
              {TASKS.finish}
            </Button>
          ) : null}
          {row.actions.includes("giveBack") ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                call((a) =>
                  a.giveBackTask(row.id, row.held ? row.held.epoch : 0),
                )
              }
              data-testid={`task-give-${row.id}`}
              className="pointer-coarse:h-11"
            >
              {TASKS.giveBack}
            </Button>
          ) : null}
          {row.actions.includes("skip") ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => call((a) => a.skipTask(row.id))}
              data-testid={`task-skip-${row.id}`}
              className="pointer-coarse:h-11"
            >
              {TASKS.notNow}
            </Button>
          ) : null}
        </span>
      ) : null}
      {problem ? (
        <p
          role="alert"
          className="border-l-2 border-destructive py-1 pl-3 text-xs text-destructive"
          data-testid={`task-problem-${row.id}`}
        >
          {problem}
        </p>
      ) : null}
    </li>
  );
}

/** The tasks of one shared goal, all of them, what is done too: how far the goal is, then each task. */
function GoalTasks({
  goalKey,
  row,
}: {
  goalKey: string;
  row: (m: TaskRoot) => ReactNode;
}) {
  const { state, actions } = useChat();
  useRead(actions ? () => actions.loadGoal(goalKey) : null, [actions, goalKey]);
  const goal = goalIn(state.messages, goalKey);
  if (!goal) return null;
  return (
    <li className="flex flex-col pt-3">
      <div className="px-4">
        <GoalHead goal={goal} />
      </div>
      <ul className="flex flex-col">{goal.tasks.map(row)}</ul>
    </li>
  );
}

export function Tasks() {
  const { navigate } = useApp();
  const { state, board, actions, sidebar } = useChat();
  const [everything, setEverything] = useState(false); // what is done too
  const now = useNow(15000); // a lease runs out while the page is open: the row says so without a reload
  const [finishing, setFinishing] = useState<TaskRow | null>(null);
  const [adding, setAdding] = useState(false);
  const actor = state.me ? state.me.actor : null;

  // The tasks land in the store; what is read here is only how the reading went.
  const read = useRead(actions ? () => actions.loadTasks(everything) : null, [
    actions,
    everything,
  ]);
  const tasksIn = (view: "open" | "done") =>
    listFor(state.messages, view, { me: actor, now });
  const tasks = [...tasksIn("open"), ...(everything ? tasksIn("done") : [])];
  const rowFor = (m: TaskRoot) => {
    const row = rowOf(m, {
      me: actor,
      claims: actions ? actions.taskClaims : null,
      now,
      agent: sidebar.myAgents.length > 0,
    });
    return (
      <Row
        key={row.id}
        row={row}
        now={now}
        onOpen={() =>
          navigate(boardAt(board, { channel: row.channel, thread: row.id }))
        }
        onFinish={() => setFinishing(row)}
        onRefused={read.again}
      />
    );
  };

  // A task is in a channel: a space with none has nothing to show here, and nothing to add one to.
  if (!sidebar.channels.length && !tasks.length && read.state !== "failed")
    return null;
  return (
    <>
      <Group
        title={TASKS.title}
        testID="tasks"
        action={
          sidebar.channels.length
            ? {
                label: CHAT.addShort,
                onPress: () => setAdding(true),
                testID: "task-new",
              }
            : null
        }
      >
        {read.state === "failed" ? (
          tasks.length ? (
            <Stale again={read.again} />
          ) : (
            <Unread read={read} />
          )
        ) : null}
        <ul className="flex flex-col" data-testid="task-list">
          {byGoal(tasks).map(({ key, tasks: some }) =>
            key ? (
              <GoalTasks key={key} goalKey={key} row={rowFor} />
            ) : (
              some.map(rowFor)
            ),
          )}
        </ul>
        {everything ? null : (
          <button
            type="button"
            className="tap-row self-start px-4 text-sm text-muted-foreground hover:text-foreground"
            onClick={() => setEverything(true)}
            data-testid="tasks-done"
          >
            {TASKS.showDone}
          </button>
        )}
      </Group>
      <ResponsiveSheet
        form
        open={!!finishing}
        onOpenChange={(v) => !v && setFinishing(null)}
        title={TASKS.finishTitle}
        description={TASKS.finishBody}
      >
        {finishing ? (
          <FinishForm row={finishing} onDone={() => setFinishing(null)} />
        ) : null}
      </ResponsiveSheet>
      <ResponsiveSheet
        form
        open={adding}
        onOpenChange={setAdding}
        title={TASKS.newTask}
        description={TASKS.newTaskBody}
      >
        <NewTaskForm
          onDone={() => {
            setAdding(false);
          }}
        />
      </ResponsiveSheet>
    </>
  );
}
