// src/app/Tasks.tsx -- a board's tasks: a thread with a state, taken for a while by
// one person or agent and finished or given back. Three lists (Open, Mine, Done);
// a row says where the task is and what its person may do with it; a tap on the
// words opens the thread. The rules of who may do what, and the claims this tab
// holds, are src/tasks.ts; the board's own protocol decides everything else (a
// task taken by someone else is simply not offered).
//
// Finishing and adding take text, so they are a full-screen page on a phone and
// a dialog on a wide screen (components/ui/responsive-sheet.tsx).

import { useEffect, useState, type FormEvent } from 'react';
import { Plus } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { Label } from '@clankerlabs/common/ui';
import { Segmented } from '@clankerlabs/common/ui';
import { StatePanel } from '@clankerlabs/common/ui';
import { Textarea } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import { ResponsiveSheet, SheetSubmit } from '@/components/ui/responsive-sheet.tsx';
import * as store from '@/chat-store.ts';
import { TASKS } from '@/copy.ts';
import { listFor, rowOf, type TaskRow, type TaskView } from '@/tasks.ts';
import { duration } from '@/view.ts';
import { useChat, type ChatActions } from '@/chat/ChatProvider.tsx';
import { useApp } from './AppContext.tsx';
import { boardAt, messageOf } from './hooks.ts';
import { Screen } from './Screen.tsx';

const VIEWS: readonly TaskView[] = ['open', 'mine', 'done'];
const STATE_WORDS: Readonly<Record<string, string | undefined>> = TASKS.state;
const TONE: Record<string, string> = { ready: 'text-primary', claimed: 'text-foreground', failed: 'text-destructive', blocked: 'text-warning', waiting: 'text-muted-foreground' };

function FinishForm({ row, onDone }: { row: TaskRow; onDone: () => void }) {
  const { actions } = useChat();
  const [outcome, setOutcome] = useState<'done' | 'failed'>('done');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const failing = outcome === 'failed';
  const epoch = row.held ? row.held.epoch : 0;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (failing && !text.trim()) {
      setError(TASKS.reasonNeeded);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (!actions) throw new Error('no board');
      if (failing) await actions.failTask(row.id, epoch, text.trim());
      else await actions.finishTask(row.id, epoch, text.trim() || undefined);
      onDone();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };
  return (
    <form id="finish-form" onSubmit={submit} className="flex min-h-0 flex-col gap-4" data-testid="finish-task">
      <Segmented
        grid
        label={TASKS.finishTitle}
        testID="finish-outcome"
        value={outcome}
        onChange={(v) => {
          setOutcome(v);
          setError(null);
        }}
        options={[
          { value: 'done', label: TASKS.done },
          { value: 'failed', label: TASKS.couldNot },
        ]}
      />
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="finish-text">{failing ? TASKS.reasonLabel : TASKS.noteLabel}</Label>
        <Textarea id="finish-text" data-testid="finish-text" rows={4} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
      </div>
      {error ? <p className="font-mono text-xs text-destructive" data-testid="finish-error">{error}</p> : null}
      <SheetSubmit form="finish-form" testID="finish-submit" disabled={busy}>
        {failing ? TASKS.couldNot : TASKS.done}
      </SheetSubmit>
    </form>
  );
}

function NewTaskForm({ onDone }: { onDone: () => void }) {
  const { actions, sidebar: sb } = useChat();
  const channels = sb.channels.map((c) => c.path);
  const [channel, setChannel] = useState(channels[0] || '');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = !!channel && !!text.trim();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setError(null);
    try {
      if (!actions) throw new Error('no board');
      await actions.createTask(channel, text.trim());
      onDone();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };
  return (
    <form id="new-task-form" onSubmit={submit} className="flex min-h-0 flex-col gap-4" data-testid="new-task">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="new-task-channel">{TASKS.channelLabel}</Label>
        <select
          id="new-task-channel"
          data-testid="new-task-channel"
          value={channel}
          onChange={(e) => setChannel(e.target.value)}
          className="h-11 w-full border border-input bg-background px-3 text-sm"
        >
          {channels.map((c) => (
            <option key={c} value={c}>{`#${c}`}</option>
          ))}
        </select>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="new-task-text">{TASKS.textLabel}</Label>
        <Textarea id="new-task-text" data-testid="new-task-text" rows={4} value={text} placeholder={TASKS.textPlaceholder} onChange={(e) => setText(e.target.value)} autoFocus />
      </div>
      {error ? <p className="font-mono text-xs text-destructive" data-testid="new-task-error">{error}</p> : null}
      <SheetSubmit form="new-task-form" testID="new-task-submit" disabled={busy || !ready}>
        {TASKS.add}
      </SheetSubmit>
    </form>
  );
}

interface RowProps {
  row: TaskRow;
  now: number;
  busy: boolean;
  problem: string | null;
  onOpen: () => void;
  onTake: () => void;
  onFinish: () => void;
  onGiveBack: () => void;
}

function Row({ row, now, busy, problem, onOpen, onTake, onFinish, onGiveBack }: RowProps) {
  const { state } = useChat();
  const holder = row.holder ? store.nameOf(state, store.handleOfActor(row.holder)) : '';
  const left = row.until ? duration(Math.max(0, Date.parse(row.until) - now)) : '';
  const detail = row.state === 'claimed' ? (row.mine ? TASKS.yoursFor(left) : TASKS.takenBy(holder)) : row.needs && row.state === 'waiting' ? TASKS.waitsFor(row.needs) : null;
  return (
    <li className="flex flex-col gap-2 border-b border-border px-4 py-3" data-testid={`task-${row.id}`}>
      <button type="button" onClick={onOpen} data-testid={`task-open-${row.id}`} aria-label={TASKS.openThread} className="flex min-w-0 flex-col gap-1 text-left">
        <span className="meta truncate text-muted-foreground">{`#${row.channel}`}</span>
        <span className="line-clamp-2 text-[15px] text-foreground">{row.title}</span>
      </button>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span className={cn('label', TONE[row.state] || 'text-muted-foreground')} data-testid={`task-state-${row.id}`}>{STATE_WORDS[row.state] || row.state}</span>
        {detail ? <span className="text-muted-foreground" data-testid={`task-detail-${row.id}`}>{detail}</span> : null}
      </span>
      {row.result ? <p className="line-clamp-3 text-sm whitespace-pre-wrap text-body">{TASKS.result(row.result)}</p> : null}
      {row.reason ? <p className="line-clamp-3 text-sm whitespace-pre-wrap text-body">{TASKS.reason(row.reason)}</p> : null}
      {row.actions.includes('lost') ? <p className="text-xs text-muted-foreground" data-testid={`task-lost-${row.id}`}>{TASKS.lost}</p> : null}
      {row.actions.some((a) => a !== 'lost') ? (
        <span className="flex flex-wrap gap-2">
          {row.actions.includes('take') ? (
            <Button size="sm" disabled={busy} onClick={onTake} data-testid={`task-take-${row.id}`} className="pointer-coarse:h-11">{TASKS.take}</Button>
          ) : null}
          {row.actions.includes('finish') ? (
            <Button size="sm" disabled={busy} onClick={onFinish} data-testid={`task-finish-${row.id}`} className="pointer-coarse:h-11">{TASKS.finish}</Button>
          ) : null}
          {row.actions.includes('giveBack') ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onGiveBack} data-testid={`task-give-${row.id}`} className="pointer-coarse:h-11">{TASKS.giveBack}</Button>
          ) : null}
        </span>
      ) : null}
      {problem ? <p role="alert" className="border-l-2 border-destructive py-1 pl-3 text-xs text-destructive" data-testid={`task-problem-${row.id}`}>{problem}</p> : null}
    </li>
  );
}

export function Tasks() {
  const { navigate } = useApp();
  const { state, board, actions } = useChat();
  const [view, setView] = useState<TaskView>('open');
  const [phase, setPhase] = useState<{ loading: boolean; error: string | null }>({ loading: true, error: null });
  const [now, setNow] = useState(() => Date.now());
  const [finishing, setFinishing] = useState<TaskRow | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null); // the id of a task with a call out
  const [problem, setProblem] = useState<{ id: string; text: string } | null>(null);
  const everything = view === 'done';
  const actor = state.me ? state.me.actor : null;

  useEffect(() => {
    if (!actions) return undefined;
    let live = true;
    setPhase({ loading: true, error: null });
    actions
      .loadTasks(everything)
      .then(() => live && setPhase({ loading: false, error: null }))
      .catch((e: unknown) => live && setPhase({ loading: false, error: messageOf(e) }));
    return () => {
      live = false;
    };
  }, [actions, everything]);

  // A lease runs out while the page is open: the row says so without a reload.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);

  const rows = listFor(state.messages, view, { me: actor, now }).map((m) => rowOf(m, { me: actor, claims: actions ? actions.taskClaims : null, now }));

  const run = async (row: TaskRow, call: (a: ChatActions) => Promise<unknown>) => {
    setBusy(row.id);
    setProblem(null);
    try {
      if (!actions) throw new Error('no board');
      await call(actions);
    } catch (e) {
      setProblem({ id: row.id, text: messageOf(e) });
      // The board may have moved on (someone took it first): read it again.
      actions?.loadTasks(everything).catch(() => {});
    } finally {
      setBusy(null);
    }
  };
  const epochOf = (row: TaskRow) => (row.held ? row.held.epoch : 0);

  return (
    <Screen
      title={TASKS.title}
      testID="tasks"
      back={boardAt(board)}
      loading={phase.loading && !rows.length}
      error={phase.error && !rows.length ? phase.error : null}
      actions={
        <Button variant="ghost" size="icon" onClick={() => setAdding(true)} aria-label={TASKS.newTask} title={TASKS.newTask} data-testid="task-new">
          <Plus className="size-5" />
        </Button>
      }
    >
      <div className="shrink-0 px-4 py-3">
        <Segmented grid label={TASKS.title} testID="tasks-tabs" value={view} onChange={setView} options={VIEWS.map((v) => ({ value: v, label: TASKS.tabs[v] }))} />
      </div>
      {rows.length ? (
        <ul className="flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]" data-testid="task-list">
          {rows.map((row) => (
            <Row
              key={row.id}
              row={row}
              now={now}
              busy={busy === row.id}
              problem={problem && problem.id === row.id ? problem.text : null}
              onOpen={() => navigate(boardAt(board, { channel: row.channel, thread: row.id }))}
              onTake={() => run(row, (a) => a.takeTask(row.id))}
              onFinish={() => setFinishing(row)}
              onGiveBack={() => run(row, (a) => a.giveBackTask(row.id, epochOf(row)))}
            />
          ))}
        </ul>
      ) : (
        <StatePanel testID="tasks-empty" title={TASKS.empty[view]} />
      )}
      <ResponsiveSheet form open={!!finishing} onOpenChange={(v) => !v && setFinishing(null)} title={TASKS.finishTitle} description={TASKS.finishBody}>
        {finishing ? <FinishForm row={finishing} onDone={() => setFinishing(null)} /> : null}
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
            setView('open');
          }}
        />
      </ResponsiveSheet>
    </Screen>
  );
}
