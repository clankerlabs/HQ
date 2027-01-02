// src/review/trial-view.tsx -- "Try it" on a review (src/review/trial.ts): one tap runs the app with the change, a second opens it,
// and a third puts everything back. A teammate who looks at the same review gets the address too.

import { ExternalLink, Play } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { useApp } from "@/app/app-context.tsx";
import { useRead } from "@/app/use-read.ts";
import * as store from "@/chat/chat-store.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { useMyAgent } from "@/chat/use-ask.ts";
import { REVIEWS } from "@/copy/index.ts";
import { boardPath } from "@/team/workspace.ts";
import type { ReviewSummary } from "./review-shape.ts";
import { trialOf, tryAsk, type Trial } from "./trial.ts";

/** Has my agent start a change, or stop the one it tries (null). */
export function useTry(): (
  agent: string,
  review: ReviewSummary | null,
) => void {
  const { actions } = useChat();
  return (agent, review) =>
    void actions?.send({
      channel: store.agentChannel(agent),
      ...tryAsk(review),
    });
}

const stepWord = (step: string): string =>
  step in REVIEWS.trying
    ? REVIEWS.trying[step as keyof typeof REVIEWS.trying]
    : REVIEWS.trying[""];

function titleOf(trial: Exclude<Trial, { at: "off" }>): string {
  if (trial.at === "going") return stepWord(trial.step);
  if (trial.at === "stopping") return REVIEWS.tryStopping;
  if (trial.at === "failed") return REVIEWS.tryFailed;
  if (!trial.mine) return REVIEWS.tryTeammate(store.ownerOf(trial.agent));
  return trial.old ? REVIEWS.tryRunsOld : REVIEWS.tryRuns;
}

export function TryIt({ review }: { review: ReviewSummary }) {
  const { navigate } = useApp();
  const { state, actions, board: shown, defaultBoard: board } = useChat();
  const { all } = useMyAgent();
  const send = useTry();
  const channels = all
    .filter((g) => g.trial)
    .map((g) => store.agentChannel(g.id));
  useRead(
    actions && channels.length
      ? () => Promise.all(channels.map((c) => actions.openChannel(c)))
      : null,
    [actions, channels.join(" ")],
  );
  const trial = shown === board ? trialOf(state, review, all) : null;
  if (!trial || review.state === "closed") return null;
  const start = (label: string, variant: "outline" | "default" = "outline") => (
    <Button
      variant={variant}
      className="max-sm:w-full pointer-coarse:h-11"
      onClick={() => send(trial.agent, review)}
      data-testid="try"
    >
      <Play />
      {label}
    </Button>
  );
  if (trial.at === "off")
    return (
      <div className="flex flex-col items-start gap-2">
        {start(REVIEWS.try)}
        <p className="text-xs text-muted-foreground">
          {trial.instead
            ? `${REVIEWS.tryBody} ${REVIEWS.tryInstead}`
            : REVIEWS.tryBody}
        </p>
      </div>
    );
  const why = trial.at === "failed" ? trial.why : null;
  return (
    <section
      className="flex flex-col gap-3 rounded-(--radius-panel) border border-border border-l-[3px] border-l-primary bg-card p-3"
      aria-live="polite"
      data-testid="trial"
      data-state={trial.at}
    >
      <p className="text-sm font-medium">{titleOf(trial)}</p>
      {trial.at === "runs" && trial.mine ? (
        <p className="text-xs text-muted-foreground">{REVIEWS.tryRunsBody}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {trial.at === "runs" && trial.url ? (
          <Button asChild className="max-sm:w-full pointer-coarse:h-11">
            <a
              href={trial.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="try-open"
            >
              <ExternalLink />
              {REVIEWS.tryOpen}
            </a>
          </Button>
        ) : null}
        {trial.at === "runs" && trial.mine && trial.old
          ? start(REVIEWS.tryNewest)
          : null}
        {trial.at === "failed" ? start(REVIEWS.tryAgain) : null}
        {why && board ? (
          <button
            type="button"
            className="link-action tap-row text-sm"
            onClick={() =>
              navigate(
                boardPath(board, { channel: why.channel, thread: why.root }),
              )
            }
            data-testid="try-why"
          >
            {REVIEWS.tryWhy}
          </button>
        ) : null}
        {trial.at === "going" || (trial.at === "runs" && trial.mine) ? (
          <Button
            variant="ghost"
            className="max-sm:w-full pointer-coarse:h-11"
            onClick={() => send(trial.agent, null)}
            data-testid="try-stop"
          >
            {trial.at === "going" ? REVIEWS.tryCancel : REVIEWS.tryStop}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
