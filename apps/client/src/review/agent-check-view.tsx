// src/review/agent-check-view.tsx -- "Have my agent check it" on a review (src/review/agent-check.ts): one tap, and what the agent
// says stands here, with what it suggests. Nothing starts without the tap, and only the person's own buttons decide.

import { useState } from "react";
import { Bot } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { useApp } from "@/app/app-context.tsx";
import { useRead } from "@/app/use-read.ts";
import { askSubject } from "@/chat/ask-text.ts";
import * as store from "@/chat/chat-store.ts";
import { opened, useChat } from "@/chat/chat-provider.tsx";
import { Markdown } from "@/chat/markdown.tsx";
import { useAsk, useMyAgent } from "@/chat/use-ask.ts";
import { AgentPick } from "@/composer/agent-pick.tsx";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { Decide } from "@/home/decide.tsx";
import { checkerOf, checkOf, type Check } from "@/review/agent-check.ts";
import { boardPath } from "@/team/workspace.ts";
import type { ReviewSummary } from "./review-shape.ts";

/** My agent's check of this revision, and who would do one: null where I have no agent to ask. */
export function useAgentCheck(review: ReviewSummary | null): {
  check: Check | null;
  agent: string | null;
} {
  const { state, actions, agentsHere } = useChat();
  const { available } = useAsk();
  const { agent: first, all } = useMyAgent();
  const mine = agentsHere && available ? all : [];
  // The agent I last chose is asked first.
  const agent = checkerOf(
    [...mine]
      .sort((a, b) => Number(b.id === first?.id) - Number(a.id === first?.id))
      .map((g) => g.id),
    review?.author_agent ?? null,
  );
  const channels = mine.map((g) => store.agentChannel(g.id));
  useRead(
    actions && channels.length
      ? () => Promise.all(channels.map((c) => actions.openChannel(c)))
      : null,
    [actions, channels.join(" ")],
  );
  return { check: review && agent ? checkOf(state, review) : null, agent };
}

export function AgentCheck({
  review,
  check,
  agent: first,
}: {
  review: ReviewSummary;
  check: Check | null;
  agent: string;
}) {
  const { navigate } = useApp();
  const { state, actions, defaultBoard: board } = useChat();
  const { checkReview } = useAsk();
  const { all, choiceOf, choose } = useMyAgent();
  // The one proposed did not write the change; the one chosen here may have.
  const [picked, setPicked] = useState<string | null>(null);
  const agent = picked ?? first;
  const row = all.find((g) => g.id === agent);
  const name = store.nameOf(state, check?.agent || agent);
  const start = (
    <div className="flex flex-wrap items-center gap-1">
      <Button
        variant="outline"
        className="max-sm:w-full pointer-coarse:h-11"
        onClick={() => checkReview(review, agent)}
        data-testid="agent-check"
      >
        <Bot />
        {REVIEWS.check}
      </Button>
      {row ? (
        <AgentPick
          agents={all}
          agent={row}
          choiceOf={choiceOf}
          onChoose={(id, choice) => {
            choose(id, choice);
            setPicked(id);
          }}
        />
      ) : null}
    </div>
  );
  if (!check)
    return (
      <div className="flex flex-col gap-2">
        {start}
        <p className="text-xs text-muted-foreground">{REVIEWS.checkBody}</p>
      </div>
    );

  const going =
    check.state === "sending" ||
    check.state === "asked" ||
    check.state === "writing";
  const offline = going && store.agentState(state, check.agent) === "offline";
  const { run, suggests } = check;
  const post =
    check.state === "unsent"
      ? state.pending.find((p) => p.key === check.root)
      : undefined;
  const wants = check.ask && askSubject(check.ask.wants);
  return (
    <section
      className="flex flex-col gap-3 rounded-(--radius-panel) border border-border border-l-[3px] border-l-primary bg-card p-3"
      aria-live="polite"
      data-testid="agent-check-answer"
      data-state={check.state}
    >
      <div className="flex min-h-6 items-center gap-3 text-sm">
        <span className="min-w-0 flex-1 font-medium">
          {offline
            ? CHAT.agentOffline(name)
            : going
              ? REVIEWS.checking(name)
              : check.state === "ready"
                ? REVIEWS.checked(name)
                : check.state === "needs"
                  ? REVIEWS.checkAsks(name)
                  : REVIEWS.notChecked(name)}
        </span>
        {going && run ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void opened(actions)
                .stop(run)
                .catch(() => {})
            }
            data-testid="agent-check-stop"
          >
            {CHAT.stop}
          </Button>
        ) : null}
      </div>
      {check.text ? (
        <Markdown text={check.text} testID="agent-check-text" />
      ) : null}
      {check.ask ? (
        <>
          {wants ? (
            <code className="line-clamp-6 rounded-(--radius-inline) bg-muted px-2 py-1.5 font-mono text-[13px] break-words whitespace-pre-wrap">
              {wants}
            </code>
          ) : null}
          <Decide ask={check.ask.id} id="agent-check" />
        </>
      ) : null}
      {suggests ? (
        <p className="text-sm font-medium" data-testid="agent-check-suggests">
          {REVIEWS.suggests[suggests.decision](name)}
        </p>
      ) : null}
      {post ? (
        <Button
          variant="outline"
          className="self-start"
          onClick={() => opened(actions).retry(post)}
        >
          {CHAT.tryAgain}
        </Button>
      ) : check.state === "none" ? (
        start
      ) : null}
      {board && check.state === "ready" ? (
        <button
          type="button"
          className="link-action tap-row self-start text-sm"
          onClick={() =>
            navigate(
              boardPath(board, { channel: check.channel, thread: check.root }),
            )
          }
          data-testid="agent-check-more"
        >
          {REVIEWS.askMore(name)}
        </button>
      ) : null}
    </section>
  );
}
