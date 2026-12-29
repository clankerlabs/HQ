// src/chat/Run.tsx -- an agent's RUN, read off the board: a reply labelled
// `run` whose text is the answer so far, the questions hanging under it (a
// permission, a sign-in), and Stop. Nothing of it is the app's own state: the
// store derives it from labels (src/chat-store.ts `runOf`, `askOf`), the way
// the agent runner writes them (apps/gateway/lib/agent.mjs).
//
// Who may answer is the agent's rule, enforced there: it takes an answer only
// from its owner in person. What is mirrored here is only what is SHOWN: the
// buttons of a question and Stop appear when the agent is mine (`mine`: an agent
// of MY pod, not just any profile of my own), and everyone else is told who decides.
//
// What a card says is what is TRUE, not only what the board's labels say: a run the
// board calls working whose agent is gone is "not responding" with no Stop and no
// live buttons, a question nobody answered in time has none either, and a part of
// an answer that did not load says so (src/run-card.machine.ts).
//
// Answering is posting a reply: `allow` / `always` / `deny` to the question,
// `stop` to the run. A sign-in's code is the one thing that never goes on the
// board: it is handed to the gateway for the agent to read once.

import { useState, type ComponentProps, type FormEvent, type ReactNode } from 'react';
import { ExternalLink, KeyRound, RotateCcw, ShieldQuestionMark, Square } from 'lucide-react';

import { Badge } from '@clankerlabs/common/ui';
import { Button } from '@clankerlabs/common/ui';
import { Input } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { firstLine } from '@/chat-view.ts';
import { askWords, signInWords } from '@/ask-text.ts';
import { CHAT } from '@/copy.ts';
import { useNow } from '@/app/hooks.ts';
import { useSubmit } from '@/app/useSubmit.ts';
import { ConnectAsk } from './ConnectAsk.tsx';
import { opened, useChat } from './ChatProvider.tsx';
import { Markdown } from './Markdown.tsx';
import { NameOf, Who } from './Identity.tsx';
import type { AskView, Message, RunCardState, RunView } from '@/chat-store.ts';

type BadgeTone = NonNullable<ComponentProps<typeof Badge>['variant']>;
const ASK_ANSWER: Readonly<Record<string, string>> = CHAT.askAnswer;
const SIGN_IN_STATE: Readonly<Record<string, string>> = CHAT.signInState;
const STATE_BADGE: Readonly<Record<RunCardState, BadgeTone>> = { running: 'warning', stopping: 'warning', stale: 'secondary', done: 'success', truncated: 'secondary', failed: 'destructive', canceled: 'secondary', interrupted: 'secondary' };

type Tone = 'border' | 'warning' | 'primary' | 'error' | 'success';

function Panel({ tone = 'border', className, children, ...props }: ComponentProps<'div'> & { tone?: Tone }) {
  return (
    <div
      className={cn(
        'flex flex-col gap-2 rounded-(--radius-panel) border border-border border-l-[3px] bg-card p-3',
        tone === 'warning' ? 'border-l-warning' : tone === 'primary' ? 'border-l-primary' : tone === 'error' ? 'border-l-destructive' : tone === 'success' ? 'border-l-success' : 'border-l-border',
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}

function PanelHead({ icon, tone, children }: { icon: ReactNode; tone?: Tone | null; children?: ReactNode }) {
  return (
    <div className={cn('label flex items-center gap-1.5', tone === 'warning' ? 'text-warning' : tone === 'primary' ? 'text-primary' : tone === 'error' ? 'text-destructive' : tone === 'success' ? 'text-success' : 'text-muted-foreground')}>
      {icon}
      {children}
    </div>
  );
}

/** A permission question: what the agent wants to do, and -- for its owner -- the answer. */
function Ask({ ask }: { ask: AskView }) {
  const { actions, state } = useChat();
  const sent = useSubmit();
  const busy = sent.busy || sent.state === 'done';
  const me = state.me && state.me.handle;
  const pending = ask.card === 'pending';
  // One tap takes: the buttons stay off until the question leaves "pending" (the board's own copy of my
  // answer arrives), and the reply is posted under one key per question, so a second tap changes nothing.
  // A refusal is said by the provider, and the buttons are there to try again.
  const answer = (d: string) => sent.run(() => opened(actions).answer(ask.id, d));
  const head = ask.card === 'pending' ? CHAT.asks : ask.card === 'answering' ? CHAT.askSent : ask.card === 'foreign' ? CHAT.asks : `${CHAT.asked} · ${ask.card === 'expired' ? CHAT.askAnswer.expired : (ask.answer !== null && ASK_ANSWER[ask.answer]) || ask.answer}`;
  return (
    <Panel data-testid={`ask-${ask.id}`} data-state={ask.card === 'answered' ? ask.answer : ask.card === 'answering' ? 'sent' : ask.card === 'foreign' ? 'pending' : ask.card} tone={pending ? 'warning' : 'border'}>
      <PanelHead tone={pending ? 'warning' : null} icon={<ShieldQuestionMark className="size-3.5" />}>
        {head}
      </PanelHead>
      <Markdown text={askWords(ask.message.text)} me={me} className="text-[13px]" testID="ask-text" />
      {pending ? (
        // On a phone the two answers are side by side, each half the width; "for now" stands under them.
        <div className="flex flex-wrap gap-2 max-sm:grid max-sm:grid-cols-2">
          <Button size="sm" data-testid="ask-allow" disabled={busy} onClick={() => answer('allow')}>{CHAT.allow}</Button>
          <Button size="sm" variant="outline" className="max-sm:order-last max-sm:col-span-2" data-testid="ask-allow-session" disabled={busy} onClick={() => answer('allow_session')}>{CHAT.allowSession}</Button>
          <Button size="sm" variant="destructive" data-testid="ask-deny" disabled={busy} onClick={() => answer('deny')}>{CHAT.deny}</Button>
        </div>
      ) : ask.card === 'foreign' ? (
        <p className="text-xs text-muted-foreground" data-testid="ask-waiting">{CHAT.waitingFor(ask.owner)}</p>
      ) : null}
    </Panel>
  );
}

// The agent is not signed in to its harness: its owner opens the provider's
// page, approves, and (when the page shows one) pastes back its code. The code
// goes to the request and nowhere else -- not a board message, not the store,
// not the field once sent.
function LoginAsk({ ask }: { ask: AskView }) {
  const { actions, state } = useChat();
  const [code, setCode] = useState('');
  const signIn = useSubmit();
  const cancelled = useSubmit(); // a refusal is said by the provider
  const off = [signIn, cancelled].some((s) => s.busy || s.state === 'done');
  const me = state.me && state.me.handle;
  const waiting = ask.card === 'pending';
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const secret = code.trim();
    if (!secret || off) return;
    setCode('');
    void signIn.run(() => opened(actions).submitLogin(ask.id, secret));
  };
  const cancel = () => cancelled.run(() => opened(actions).cancelLogin(ask.id));
  // The card's own word for where the sign-in stands: waiting, sent (the code is with the agent), or what the agent marked.
  const outcome = ask.card === 'pending' || ask.card === 'foreign' ? 'pending' : ask.card === 'answering' ? 'sent' : ask.card === 'expired' ? 'expired' : ask.answer;
  const tone = waiting ? 'primary' : outcome === 'failed' ? 'error' : outcome === 'done' ? 'success' : 'border';
  return (
    <Panel data-testid={`login-${ask.id}`} data-state={outcome} tone={tone}>
      <PanelHead tone={tone} icon={<KeyRound className="size-3.5" />}>
        {waiting || ask.card === 'foreign' ? (ask.providerName ? CHAT.signInHeadFor(ask.providerName) : CHAT.signInHead) : (outcome !== null && SIGN_IN_STATE[outcome]) || outcome}
      </PanelHead>
      {waiting ? (
        <form className="flex flex-col gap-2" onSubmit={submit}>
          <Markdown text={signInWords(ask.message.text, { url: ask.url, field: ask.secretWanted })} me={me} className="text-[13px]" testID="login-text" />
          {ask.secretWanted ? <p className="text-[13px] text-muted-foreground">{CHAT.signInHow}</p> : null}
          {ask.url ? (
            <Button asChild size="sm" className="self-start">
              <a data-testid="login-open" href={ask.url} target="_blank" rel="noopener noreferrer">
                {CHAT.signInOpen}
                <ExternalLink />
              </a>
            </Button>
          ) : null}
          {ask.secretWanted ? (
            <Input
              data-testid="login-code"
              type="password"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder={CHAT.signInPaste}
              aria-label={CHAT.signInPaste}
            />
          ) : null}
          <div className="flex flex-wrap gap-2">
            {ask.secretWanted ? (
              <Button type="submit" size="sm" data-testid="login-submit" disabled={off || !code.trim()}>{CHAT.signInSubmit}</Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" data-testid="login-cancel" disabled={off} onClick={cancel}>
              {CHAT.signInLater}
            </Button>
          </div>
          {signIn.error ? <p className="text-xs text-destructive" data-testid="login-error">{signIn.error}</p> : null}
        </form>
      ) : (
        <>
          <div className="text-sm font-semibold">{firstLine(ask.message.text).replace(/\*\*/g, '')}</div>
          {ask.card === 'foreign' ? <p className="text-xs text-muted-foreground" data-testid="login-waiting">{CHAT.signInWaiting(ask.owner)}</p> : null}
        </>
      )}
    </Panel>
  );
}

/** A question that stands as a row of its own: its card, kept current by the clock. */
export function AskRow({ m }: { m: Message }) {
  const { state } = useChat();
  const now = useNow(30000);
  const ask: AskView = store.askOf(state, m, now);
  return <AskCard ask={ask} />;
}

/** A question as its card: a sign-in, or a permission. */
function AskCard({ ask }: { ask: AskView }) {
  return ask.kind === 'login' ? <LoginAsk ask={ask} /> : <Ask ask={ask} />;
}

function Thinking({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="run-thinking">
      <span className="flex gap-1" aria-hidden>
        {[0, 1, 2].map((i) => (
          <span key={i} className="size-1.5 rounded-(--radius-pill) animate-pulse bg-warning" style={{ animationDelay: `${i * 160}ms` }} />
        ))}
      </span>
      {label}
    </div>
  );
}

/** `m` is a message labelled `run`. */
export function Run({ m }: { m: Message }) {
  const { actions, state } = useChat();
  // The clock moves while it is working: a run goes "not responding" with no event to say so.
  const now = useNow(20000);
  const run: RunView = store.runOf(state, m, now);
  const me = state.me && state.me.handle;
  const status = store.agentState(state, run.agent);
  const asked = run.asked;
  const name = store.nameOf(state, run.agent);
  const stopping = useSubmit(); // a refusal is said by the provider
  const stopTapped = stopping.busy || stopping.state === 'done';
  const stop = () => stopping.run(() => opened(actions).stop(m.id));
  return (
    <div className="flex flex-col gap-2.5" data-testid={`run-${m.id}`} data-state={run.state}>
      {run.text ? (
        <Markdown text={run.text} me={me} testID="run-body" />
      ) : run.running || run.stopping ? (
        <Thinking label={status === 'offline' ? CHAT.agentOffline(name) : CHAT.thinking} />
      ) : null}
      {run.state === 'stale' ? <p className="text-sm text-muted-foreground" data-testid="run-stale">{CHAT.runStale(name)}</p> : null}
      {run.asks.map((a) => (a.known ? <AskCard key={a.id} ask={a} /> : <Strange key={a.id} text={a.message.text} />))}
      {run.mine && !run.running && !run.stopping ? <ConnectAsk m={m} agent={name} text={run.text} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={STATE_BADGE[run.state] || 'secondary'} data-testid="run-state" className={cn((run.running || run.stopping) && 'animate-pulse')}>
          {CHAT.runState[run.state] || run.state}
        </Badge>
        {(run.running || run.stopping) && run.mine ? (
          <Button size="sm" variant="destructive" className="h-7 pointer-coarse:min-w-20" data-testid="run-stop" disabled={run.stopping || stopTapped} onClick={stop}>
            <Square className="fill-current" />
            {run.stopping || stopTapped ? CHAT.stopping : CHAT.stop}
          </Button>
        ) : null}
        {run.partsMissing ? (
          <>
            <span className="text-xs text-muted-foreground" data-testid="run-cut">{CHAT.runCut}</span>
            <Button size="sm" variant="outline" className="h-7" data-testid="run-load-rest" onClick={() => opened(actions).openThread(m.id).catch(() => {})}>
              {CHAT.loadRest}
            </Button>
          </>
        ) : null}
        {/* The message it answered, sent again by its author, in the same thread. */}
        {run.state === 'failed' && asked && store.isMine(state, asked) && asked.text ? (
          <Button size="sm" variant="outline" className="h-7" data-testid="run-retry" onClick={() => opened(actions).send({ channel: m.channel, re: m.re, text: asked.text })}>
            <RotateCcw />
            {CHAT.tryAgain}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

// A question from a writer that is no agent of any pod (a board's own frontend, a stranger's profile):
// an ordinary message. No card, no buttons, no link to follow and no field to type a secret into.
function Strange({ text }: { text: string }) {
  const { state } = useChat();
  return <Markdown text={text} me={state.me && state.me.handle} className="text-[13px]" testID="ask-plain" />;
}

// The run answering in a thread, shown under the thread's first message in the
// channel while it is working (its questions to its owner included), and as
// one line once it has finished.
export function ThreadRun({ run: r, me, onThread }: { run: Message | null; me: string | null; onThread?: () => void }) {
  const { state } = useChat();
  const now = useNow(20000);
  if (!r) return null;
  const who = store.authorOf(r);
  const run: RunView = store.runOf(state, r, now);
  if (run.running || run.stopping) {
    return (
      <div className="mt-1 flex flex-col gap-2 rounded-(--radius-panel) border border-border border-l-[3px] border-l-warning bg-card p-3" data-testid={`thread-run-${r.re}`}>
        <div className="flex items-center gap-2 text-xs">
          <Who id={who} size="size-5" />
          <NameOf id={who} me={me} />
        </div>
        <Run m={r} />
      </div>
    );
  }
  const line = firstLine(run.text) || CHAT.runState[run.state] || run.state;
  return (
    <button type="button" onClick={onThread} data-testid={`thread-run-${r.re}`} data-state={run.state} className="mt-1 flex max-w-full items-center gap-2 self-start rounded-(--radius-control) border border-border bg-card px-2 py-1 text-left text-xs text-muted-foreground hover:bg-accent">
      <Who id={who} size="size-4" />
      <span className="truncate">{`${store.nameOf(state, who)}: ${run.state === 'stale' ? CHAT.runState.stale : line}`}</span>
    </button>
  );
}
