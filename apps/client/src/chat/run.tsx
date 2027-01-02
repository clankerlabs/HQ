// src/chat/run.tsx -- an agent's RUN, read off the board: a reply labelled
// `run` whose text is the answer so far, and the questions hanging under it (a
// permission, a sign-in). Nothing of it is the app's own state: the store
// derives it from labels (src/chat/chat-store.ts `runOf`, `askOf`), the way the
// agent runner writes them (packages/coordinator/src/agent/runner.ts). Stop is in the
// conversation's header (channel.tsx).
//
// While it works, one line under the words says what it does at the moment. Once
// it is over, one line over them says how long it took and opens to its steps.
//
// Who may answer is the agent's rule, enforced there: it takes an answer only
// from its owner in person. What is mirrored here is only what is SHOWN: the
// buttons of a question appear when the agent is mine (`mine`: an agent of MY
// pod, not just any profile of my own), and everyone else is told who decides.
//
// What it says is what is TRUE, not only what the board's labels say: a run the
// board calls working whose agent is gone is "not responding" with no live
// buttons, a question of a run that is over has none either, and a part of
// an answer that did not load says so (src/chat/run-card-lifecycle.ts).
//
// Answering is posting a reply: `allow` / `always` / `deny` to the question,
// `stop` to the run. A sign-in's code is the one thing that never goes on the
// board: it is handed to the gateway for the agent to read once.

import { useState, type FormEvent } from "react";
import { ChevronRight, ExternalLink } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { Input } from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import { firstLine } from "@/chat/chat-view.ts";
import { askSubject, askWords, signInWords } from "@/chat/ask-text.ts";
import { addressIn } from "@/connectors/address.ts";
import { proposedIn } from "@/connectors/automation.ts";
import { CHAT } from "@/copy/index.ts";
import { progressOf } from "@/home/recent.ts";
import { reviewOf, suggestedIn } from "@/review/agent-check.ts";
import { reviewPath } from "@/review/review.ts";
import { boardPath, duration } from "@/team/workspace.ts";
import { useApp } from "@/app/app-context.tsx";
import { useNow } from "@/app/hooks.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { AddressAsk } from "../connectors/address-ask.tsx";
import { AutomationAsk } from "../connectors/automation-ask.tsx";
import { splitIn } from "../team/split.ts";
import { SplitAsk } from "../team/split-ask.tsx";
import { ConnectAsk } from "../connectors/connect-ask.tsx";
import { opened, useChat } from "./chat-provider.tsx";
import { Files } from "./files.tsx";
import { Markdown } from "./markdown.tsx";
import type { Message } from "@/api/answers.ts";
import type { AskView, RunView } from "@/chat/chat-store.ts";

const ASK_ANSWER: Readonly<Record<string, string>> = CHAT.askAnswer;
const SIGN_IN_STATE: Readonly<Record<string, string>> = CHAT.signInState;
/** A permission question: what the agent wants to do, and -- for its owner -- the answer. */
function Ask({ ask }: { ask: AskView }) {
  const { actions, state } = useChat();
  const sent = useSubmit();
  const busy = sent.busy || sent.state === "done";
  const me = state.me && state.me.handle;
  const pending = ask.card === "pending";
  // One tap takes: the buttons stay off until the question leaves "pending" (the board's own copy of my
  // answer arrives), and the reply is posted under one key per question, so a second tap changes nothing.
  // A refusal is said by the provider, and the buttons are there to try again.
  const answer = (d: string) =>
    sent.run(() => opened(actions).answer(ask.id, d));
  const state_ =
    ask.card === "answered"
      ? ask.answer
      : ask.card === "answering"
        ? "sent"
        : ask.card === "foreign"
          ? "pending"
          : ask.card;
  // Answered, it is one line: what was asked, and what became of it.
  if (!pending && ask.card !== "foreign") {
    const became =
      ask.card === "answering"
        ? CHAT.askSent
        : ask.card === "expired"
          ? CHAT.askAnswer.expired
          : (ask.answer !== null && ASK_ANSWER[ask.answer]) || ask.answer;
    return (
      <p
        className="truncate text-xs text-muted-foreground"
        data-testid={`ask-${ask.id}`}
        data-state={state_}
      >
        {became}:{" "}
        <code data-testid="ask-text">{askSubject(ask.message.text)}</code>
      </p>
    );
  }
  return (
    <div
      className="flex flex-col gap-2 py-1"
      data-testid={`ask-${ask.id}`}
      data-state={state_}
    >
      <Markdown text={askWords(ask.message.text)} me={me} testID="ask-text" />
      {pending ? (
        // On a phone the two answers are side by side, each half the width; "for now" stands under them.
        <div className="flex flex-wrap items-center gap-2 max-sm:grid max-sm:grid-cols-2">
          <Button
            data-testid="ask-allow"
            disabled={busy}
            onClick={() => answer("allow")}
          >
            {CHAT.allow}
          </Button>
          <Button
            variant="outline"
            data-testid="ask-deny"
            disabled={busy}
            onClick={() => answer("deny")}
          >
            {CHAT.deny}
          </Button>
          <Button
            variant="ghost"
            className="text-muted-foreground max-sm:col-span-2"
            data-testid="ask-allow-session"
            disabled={busy}
            onClick={() => answer("allow_session")}
          >
            {CHAT.allowSession}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="ask-waiting">
          {CHAT.waitingFor(ask.owner)}
        </p>
      )}
    </div>
  );
}

// The agent is not signed in to its harness: its owner opens the provider's
// page, approves, and (when the page shows one) pastes back its code. The code
// goes to the request and nowhere else -- not a board message, not the store,
// not the field once sent.
function LoginAsk({ ask }: { ask: AskView }) {
  const { actions, state } = useChat();
  const [code, setCode] = useState("");
  const signIn = useSubmit();
  const cancelled = useSubmit(); // a refusal is said by the provider
  const off = [signIn, cancelled].some((s) => s.busy || s.state === "done");
  const me = state.me && state.me.handle;
  const waiting = ask.card === "pending";
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const secret = code.trim();
    if (!secret || off) return;
    setCode("");
    void signIn.run(() => opened(actions).submitLogin(ask.id, secret));
  };
  const cancel = () => cancelled.run(() => opened(actions).cancelLogin(ask.id));
  // The card's own word for where the sign-in stands: waiting, sent (the code is with the agent), or what the agent marked.
  const outcome =
    ask.card === "pending" || ask.card === "foreign"
      ? "pending"
      : ask.card === "answering"
        ? "sent"
        : ask.card === "expired"
          ? "expired"
          : ask.answer;
  return (
    <div
      className="flex flex-col gap-2 py-1"
      data-testid={`login-${ask.id}`}
      data-state={outcome}
    >
      <p
        className={cn(
          "text-sm font-medium",
          outcome === "failed" && "text-destructive",
        )}
      >
        {waiting || ask.card === "foreign"
          ? ask.providerName
            ? CHAT.signInHeadFor(ask.providerName)
            : CHAT.signInHead
          : (outcome !== null && SIGN_IN_STATE[outcome]) || outcome}
      </p>
      {waiting ? (
        <form className="flex flex-col gap-2" onSubmit={submit}>
          <Markdown
            text={signInWords(ask.message.text, {
              url: ask.url,
              field: ask.secretWanted,
            })}
            me={me}
            className="text-[13px]"
            testID="login-text"
          />
          {ask.secretWanted ? (
            <p className="text-[13px] text-muted-foreground">
              {CHAT.signInHow}
            </p>
          ) : null}
          {ask.url ? (
            <Button asChild size="sm" className="self-start">
              <a
                data-testid="login-open"
                href={ask.url}
                target="_blank"
                rel="noopener noreferrer"
              >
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
              <Button
                type="submit"
                size="sm"
                data-testid="login-submit"
                disabled={off || !code.trim()}
              >
                {CHAT.signInSubmit}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="login-cancel"
              disabled={off}
              onClick={cancel}
            >
              {CHAT.signInLater}
            </Button>
          </div>
          {signIn.error ? (
            <p className="text-xs text-destructive" data-testid="login-error">
              {signIn.error}
            </p>
          ) : null}
        </form>
      ) : ask.card === "foreign" ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="login-waiting"
        >
          {CHAT.signInWaiting(ask.owner)}
        </p>
      ) : null}
    </div>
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
  return ask.kind === "login" ? <LoginAsk ask={ask} /> : <Ask ask={ask} />;
}

/** What it does at the moment, while it works. */
function Doing({ label }: { label: string }) {
  return (
    <p
      className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground"
      data-testid="run-thinking"
    >
      <span
        aria-hidden
        className="size-2 shrink-0 animate-pulse rounded-(--radius-pill) bg-warning"
      />
      <span className="truncate">{label}</span>
    </p>
  );
}

/** How an answer that is over went, in one line that opens to its steps. They are read when it is opened. */
function Went({ m, run }: { m: Message; run: RunView }) {
  const [open, setOpen] = useState(false);
  const { api, workspace } = useApp();
  const read = useRead(
    open
      ? async () =>
          (
            (
              await api.activity(workspace, 0, 10, "agent.activity", {
                run: m.id,
              })
            ).events ?? []
          ).find((e) => e.data?.kind === "run.finished")?.data?.steps ?? []
      : null,
    [api, workspace, m.id, open],
  );
  const took = m.editedAt
    ? Date.parse(m.editedAt) - Date.parse(m.createdAt)
    : 0;
  const word =
    run.state === "done"
      ? took >= 1000
        ? CHAT.worked(duration(took))
        : CHAT.runState.done
      : CHAT.runState[run.state];
  return (
    <div className="flex flex-col gap-1 text-sm">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        data-testid="run-state"
        data-state={run.state}
        className={cn(
          "tap-row flex items-center gap-1 self-start hover:text-foreground",
          run.state === "failed" ? "text-destructive" : "text-muted-foreground",
        )}
      >
        <ChevronRight
          className={cn("size-4 transition-transform", open && "rotate-90")}
        />
        {word}
      </button>
      {open ? (
        <ul
          className="flex flex-col gap-1 pl-5 text-xs text-muted-foreground"
          data-testid="run-steps"
        >
          {read.data === null ? (
            <li>
              {read.state === "failed" ? CHAT.couldNotLoad : CHAT.loading}
            </li>
          ) : read.data.length ? (
            read.data.map((s, i) => (
              <li
                key={i}
                className={cn(
                  "break-words",
                  s.status === "failed" && "text-destructive",
                )}
              >
                {s.title}
              </li>
            ))
          ) : (
            <li>{CHAT.noSteps}</li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

/** Under a reply my agent drafted: the way to the thread it is for, where it stands in the message box (src/chat/reply-draft-view.tsx). */
function ToReply({ m }: { m: Message }) {
  const { state, board } = useChat();
  const { navigate } = useApp();
  const root = m.re ?? m.id;
  const labels = state.messages[root]?.labels;
  const channel = labels?.[store.REPLY_IN];
  const re = labels?.[store.REPLY_TO];
  if (!board || !channel || !re || store.latestRun(state, root)?.id !== m.id)
    return null;
  return (
    <Button
      size="sm"
      className="self-start pointer-coarse:h-11"
      onClick={() => navigate(boardPath(board, { channel, thread: re }))}
      data-testid="to-reply"
    >
      {CHAT.toReply}
    </Button>
  );
}

/** Under what my agent said of a change: the way back to the review, where I decide (src/review/agent-check-view.tsx). */
function ToReview({ m, checked }: { m: Message; checked: string }) {
  const { state } = useChat();
  const { navigate } = useApp();
  if (store.latestRun(state, m.re ?? m.id)?.id !== m.id) return null;
  return (
    <Button
      size="sm"
      className="self-start pointer-coarse:h-11"
      onClick={() => navigate(reviewPath(reviewOf(checked)))}
      data-testid="to-review"
    >
      {CHAT.toReview}
    </Button>
  );
}

/** `m` is a message labelled `run`. */
export function Run({ m }: { m: Message }) {
  const { actions, state } = useChat();
  // The clock moves while it is working: a run goes "not responding" with no event to say so.
  const now = useNow(20000);
  const run: RunView = store.runOf(state, m, now);
  const me = state.me && state.me.handle;
  const asked = run.asked;
  const name = store.nameOf(state, run.agent);
  const going = run.running || run.stopping;
  const { said: all, doing } = going
    ? progressOf(run.text)
    : { said: run.text, doing: null };
  const { said: words, proposal } = proposedIn(all, going);
  const { said: tasks, proposal: split } = splitIn(words, going);
  const { said: rest, proposal: address } = addressIn(tasks, going);
  const checked = state.messages[m.re ?? m.id]?.labels?.[store.CHECK_OF];
  const said = checked ? suggestedIn(rest, going).said : rest;
  const mineHere =
    run.mine && !going && store.channelAgent(m.channel) === run.agent;
  const waits = run.asks.some((a) => a.card === "pending");
  return (
    <div
      className="flex flex-col gap-2.5"
      data-testid={`run-${m.id}`}
      data-state={run.state}
    >
      {going || run.state === "stale" ? null : <Went m={m} run={run} />}
      {said ? <Markdown text={said} me={me} testID="run-body" /> : null}
      <Files files={run.files} testID="run-files" />
      {run.asks.map((a) =>
        a.known ? (
          <AskCard key={a.id} ask={a} />
        ) : (
          <Strange key={a.id} text={a.message.text} />
        ),
      )}
      {going && !waits ? (
        <Doing
          label={
            run.stopping
              ? CHAT.stopping
              : store.agentState(state, run.agent) === "offline"
                ? CHAT.agentOffline(name)
                : (doing ?? CHAT.thinking)
          }
        />
      ) : null}
      {run.state === "stale" ? (
        <p className="text-sm text-muted-foreground" data-testid="run-stale">
          {CHAT.runStale(name)}
        </p>
      ) : null}
      {run.mine && run.state === "done" ? <ToReply m={m} /> : null}
      {run.mine && !going && checked ? (
        <ToReview m={m} checked={checked} />
      ) : null}
      {run.mine && !going ? (
        <ConnectAsk m={m} agent={name} text={run.text} />
      ) : null}
      {mineHere && proposal ? (
        <AutomationAsk m={m} proposal={proposal} />
      ) : null}
      {mineHere && address ? (
        <AddressAsk m={m} agent={name} asked={address} />
      ) : null}
      {mineHere && split ? <SplitAsk m={m} proposal={split} /> : null}
      {run.partsMissing ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground" data-testid="run-cut">
            {CHAT.runCut}
          </span>
          <Button
            size="sm"
            variant="outline"
            data-testid="run-load-rest"
            onClick={() =>
              opened(actions)
                .openThread(m.id)
                .catch(() => {})
            }
          >
            {CHAT.loadRest}
          </Button>
        </div>
      ) : null}
      {/* The message it answered, sent again by its author, in the same thread. */}
      {run.state === "failed" &&
      asked &&
      store.isMine(state, asked) &&
      asked.text ? (
        <Button
          size="sm"
          variant="outline"
          className="self-start"
          data-testid="run-retry"
          onClick={() =>
            opened(actions).send({
              channel: m.channel,
              re: m.re,
              text: asked.text,
            })
          }
        >
          {CHAT.tryAgain}
        </Button>
      ) : null}
    </div>
  );
}

// A question from a writer that is no agent of any pod (a board's own frontend, a stranger's profile):
// an ordinary message. No card, no buttons, no link to follow and no field to type a secret into.
function Strange({ text }: { text: string }) {
  const { state } = useChat();
  return (
    <Markdown
      text={text}
      me={state.me && state.me.handle}
      className="text-[13px]"
      testID="ask-plain"
    />
  );
}

// The answer in a thread, as one line under the thread's first message in the
// channel: how it stands while it is written, its first line once it is over.
export function ThreadRun({
  run: r,
  onThread,
}: {
  run: Message | null;
  onThread?: () => void;
}) {
  const { state } = useChat();
  const now = useNow(20000);
  if (!r) return null;
  const run: RunView = store.runOf(state, r, now);
  const going = run.running || run.stopping;
  const line = run.asks.some((a) => a.card === "pending")
    ? CHAT.asks
    : going
      ? (progressOf(run.text).doing ?? CHAT.runState[run.state])
      : run.state === "done"
        ? firstLine(run.text) || CHAT.runState.done
        : CHAT.runState[run.state];
  return (
    <button
      type="button"
      onClick={onThread}
      data-testid={`thread-run-${r.re}`}
      data-state={run.state}
      className="tap-row flex max-w-full items-center gap-2 self-start text-left text-sm text-muted-foreground hover:text-foreground"
    >
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-(--radius-pill)",
          going
            ? "animate-pulse bg-warning"
            : run.state === "failed"
              ? "bg-destructive"
              : "bg-dim/60",
        )}
      />
      <span className="truncate">{`${store.nameOf(state, store.authorOf(r))}: ${line}`}</span>
    </button>
  );
}
