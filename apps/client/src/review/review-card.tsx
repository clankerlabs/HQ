// src/review/review-card.tsx -- the changes a conversation led to, read and decided on where they were asked for. A short
// change shows its lines; a longer one its files, with the whole review one press away (review-view.tsx, where a line takes a
// comment). "Ask for changes" is a reply in the conversation, in the person's words: the agent carries on from it.
// Only the newest review that is still open is a card. What was decided is one line.

import { useMemo, useState, type FormEvent } from "react";

import { Button, Textarea, cn } from "@clankerlabs/common/ui";
import { useApp } from "@/app/app-context.tsx";
import { useNarrow, useNow } from "@/app/hooks.ts";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { CHAT, HOME, REVIEWS } from "@/copy/index.ts";
import { opened, useChat } from "@/chat/chat-provider.tsx";
import {
  canDecide,
  decisionOf,
  isShort,
  peopleOf,
  reviewFiles,
  reviewPath,
} from "@/review/review.ts";
import { boardPath, plural } from "@/team/workspace.ts";
import { ReviewDiff, type DiffContext } from "./review-diff.tsx";
import type { ReviewSummary } from "./review-shape.ts";

const NONE: ReviewSummary[] = [];

/** The reviews asked for in a conversation, the newest first. Only an agent's has any. */
export function useReviewsHere(
  agent: string | null,
  root: string,
): ReviewSummary[] {
  const { api, workspace } = useApp();
  const { reviewTick, agentsHere } = useChat();
  const read = useRead(
    agent && agentsHere
      ? async () =>
          (
            (await api.reviews(workspace, { asked_in: root, limit: 20 }))
              .reviews ?? []
          ).sort((a, b) => b.created_at - a.created_at)
      : null,
    [api, workspace, agent, agentsHere, root],
    [reviewTick],
  );
  return read.data ?? NONE;
}

const size = (r: ReviewSummary) =>
  `${plural(r.files, "file")} +${r.added} −${r.removed}`;

/** What the lines of a card are drawn with: to be read, not written on. */
const readOnly = (now: number): DiffContext => ({
  layout: "unified",
  wrap: true,
  query: "",
  hit: null,
  threads: new Map(),
  drafts: [],
  editing: null,
  canWrite: false,
  now,
  onLine: () => {},
  onSaveDraft: () => {},
  onRemoveDraft: () => {},
  onEdit: () => {},
  onResolve: () => {},
});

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
  const { me, actions, reviewTick } = useChat();
  const now = useNow(60000);
  const read = useRead(
    () => api.review(workspace, r.id),
    [api, workspace, r.id],
    [reviewTick],
  );
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState("");
  const { busy, error, run } = useSubmit();
  const full = read.data;
  const files = useMemo(
    () =>
      full
        ? reviewFiles(
            full.revisions.find((x) => x.n === full.revision)?.files,
            full.patch,
          )
        : [],
    [full],
  );
  const lines = isShort(files);
  const person = canDecide(me);
  const ask = async (e: FormEvent) => {
    e.preventDefault();
    const words = text.trim();
    if (!words) return;
    const went = await run(async () => {
      if (decisionOf(r, me) !== "changes_requested")
        await api.setReviewState(workspace, r.id, "changes_requested");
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
      <button
        type="button"
        onClick={open}
        className="flex min-h-11 items-center gap-3 px-3 text-left text-sm hover:bg-accent/60"
        data-testid="review-card-open"
      >
        <span className="min-w-0 flex-1 truncate font-medium">{size(r)}</span>
        <span className="shrink-0 text-muted-foreground">{HOME.seeAll}</span>
      </button>
      {files.map((f) => (
        <div
          key={f.path}
          className="flex flex-col border-t border-border"
          data-testid={`review-card-file-${f.path}`}
        >
          <p className="flex items-center gap-3 px-3 py-1.5 font-mono text-xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate" title={f.path}>
              {f.path}
            </span>
            {f.withheld ? null : (
              <span className="shrink-0 tabular-nums">{`+${f.added} −${f.removed}`}</span>
            )}
          </p>
          {f.withheld ? (
            <p className="px-3 pb-2 text-xs text-warning">{REVIEWS.withheld}</p>
          ) : lines && f.diff ? (
            <ReviewDiff file={f} revision={r.revision} ctx={readOnly(now)} />
          ) : null}
        </div>
      ))}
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
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => setAsking(true)}
                data-testid="review-card-changes"
              >
                {HOME.askChanges}
              </Button>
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
