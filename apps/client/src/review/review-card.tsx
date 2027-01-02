// src/review/review-card.tsx -- the changes a conversation led to, decided on where they were asked for: what the change does in
// plain words, Approve and Ask for changes, and the whole review one press away (review-view.tsx). "Ask for changes" is a reply in the conversation, in the person's words: the agent carries on from it.
// Only the newest review that is still open is a card. What was decided is one line.

import { useState, type FormEvent } from "react";

import { Button, Textarea, cn } from "@clankerlabs/common/ui";
import { useApp } from "@/app/app-context.tsx";
import { useNarrow } from "@/app/hooks.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { CHAT, HOME, REVIEWS } from "@/copy/index.ts";
import { opened, useChat } from "@/chat/chat-provider.tsx";
import { Markdown } from "@/chat/markdown.tsx";
import {
  canDecide,
  decisionOf,
  peopleOf,
  reviewPath,
} from "@/review/review.ts";
import { boardPath, plural } from "@/team/workspace.ts";
import { TryIt } from "./trial-view.tsx";
import type { ReviewSummary } from "./review-shape.ts";

const NONE: ReviewSummary[] = [];

/** The reviews asked for in a conversation, the newest first. Only an agent's has any. */
export function useReviewsHere(
  agent: string | null,
  root: string,
): ReviewSummary[] {
  const { api, workspace } = useApp();
  const { reviewTick, board, defaultBoard } = useChat();
  // A review names a conversation of the workspace's own board.
  const here = board === defaultBoard;
  const read = useRead(
    agent && here
      ? async () =>
          (
            (await api.reviews(workspace, { asked_in: root, limit: 20 }))
              .reviews ?? []
          ).sort((a, b) => b.created_at - a.created_at)
      : null,
    [api, workspace, agent, here, root],
    [reviewTick],
  );
  return read.data ?? NONE;
}

const size = (r: ReviewSummary) =>
  `${plural(r.files, "file")} +${r.added} −${r.removed}`;

function Card({
  r,
  channel,
  root,
  open,
}: {
  r: ReviewSummary;
  channel: string;
  root: string;
  open: () => void;
}) {
  const { api, workspace } = useApp();
  const { me, actions } = useChat();
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState("");
  const { busy, error, run } = useSubmit();
  const person = canDecide(me);
  const ask = async (e: FormEvent) => {
    e.preventDefault();
    const words = text.trim();
    if (!words) return;
    const went = await run(async () => {
      await api.setReviewState(workspace, r.id, "changes_requested", words);
      if (!(await opened(actions).send({ channel, re: root, text: words })))
        throw new Error(HOME.notAsked);
    });
    if (went) {
      setAsking(false);
      setText("");
    }
  };
  return (
    <section
      className="mx-4 mt-4 flex flex-col overflow-clip rounded-(--radius-panel) border border-border"
      data-testid={`review-card-${r.id}`}
      data-state={r.state}
      aria-label={REVIEWS.title}
    >
      {r.summary ? (
        <div className="px-3 pt-3">
          <Markdown text={r.summary} testID="review-card-summary" />
        </div>
      ) : null}
      <button
        type="button"
        onClick={open}
        className="flex min-h-11 items-center gap-3 px-3 text-left text-sm hover:bg-accent/60"
        data-testid="review-card-open"
      >
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {size(r)}
        </span>
        <span className="link-action shrink-0">{HOME.seeAll}</span>
      </button>
      {r.reviewers.length ? (
        <p
          className="border-t border-border px-3 py-2 text-xs text-muted-foreground"
          data-testid="review-card-people"
        >
          {peopleOf(r, [], me)
            .map((p) => `${p.login} ${REVIEWS.says[p.decision ?? "waiting"]}`)
            .join(" · ")}
        </p>
      ) : null}
      {person ? (
        <div className="border-t border-border p-3 empty:hidden">
          <TryIt review={r} />
        </div>
      ) : null}
      {person ? (
        <div className="flex flex-col gap-3 border-t border-border p-3">
          {asking ? (
            <form
              onSubmit={ask}
              className="flex flex-col gap-2"
              data-testid="review-card-ask"
            >
              <Textarea
                autoFocus
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={REVIEWS.commentPlaceholder}
                aria-label={REVIEWS.commentPlaceholder}
                data-testid="review-card-text"
              />
              <div className="flex gap-2">
                <Button
                  type="submit"
                  disabled={busy || !text.trim()}
                  data-testid="review-card-send"
                >
                  {CHAT.send}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => setAsking(false)}
                >
                  {CHAT.cancel}
                </Button>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap gap-2 max-sm:grid max-sm:grid-cols-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setAsking(true)}
                data-testid="review-card-changes"
              >
                {REVIEWS.decide.changes_requested}
              </Button>
              {decisionOf(r, me) === "approved" ? null : (
                <Button
                  disabled={busy}
                  onClick={() =>
                    run(() => api.setReviewState(workspace, r.id, "approved"))
                  }
                  data-testid="review-card-approve"
                >
                  {REVIEWS.decide.approved}
                </Button>
              )}
            </div>
          )}
          {error !== null ? (
            <p role="alert" className="text-xs text-destructive">
              {CHAT.actionFailed(error)}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function ReviewCards({
  reviews,
  channel,
  root,
}: {
  reviews: ReviewSummary[];
  channel: string;
  root: string;
}) {
  const { navigate } = useApp();
  const { board } = useChat();
  const narrow = useNarrow();
  const open = (r: ReviewSummary) =>
    navigate(reviewPath(r.id), {
      state: {
        from: board ? boardPath(board, { channel, thread: root }) : "/",
      },
    });
  const card = reviews.find((r) => r.state === "open");
  const rest = reviews.filter((r) => r !== card).reverse();
  return (
    <>
      {rest.map((r) => (
        <p key={r.id} className="px-4 pt-3 text-sm">
          <button
            type="button"
            onClick={() => open(r)}
            className={cn(
              "tap-row text-left text-muted-foreground hover:text-foreground",
              narrow && "w-full",
            )}
            data-testid={`review-line-${r.id}`}
            data-state={r.state}
          >{`${REVIEWS.state[r.state]} · ${size(r)}`}</button>
        </p>
      ))}
      {card ? (
        <Card
          key={card.id}
          r={card}
          channel={channel}
          root={root}
          open={() => open(card)}
        />
      ) : null}
    </>
  );
}
