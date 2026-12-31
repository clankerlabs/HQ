// src/review/finish-review.tsx -- "Finish review": one sheet for the whole of what a person has to say about a
// change. Their comments, their decision and what the agent is sent go with ONE press, in the order of
// src/review/review-finish-lifecycle.ts; when a step fails, Try again goes on from there and repeats nothing.

import { useState } from "react";
import { toast } from "sonner";
import { messageOf } from "@/api/failure.ts";

import { Button } from "@clankerlabs/common/ui";
import { decisions, sendable, type DraftComment } from "@/review/review.ts";
import {
  createFinish,
  planned,
  type FinishCalls,
  type FinishPlan,
} from "@/review/review-finish-lifecycle.ts";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { ResponsiveSheet } from "@/app/responsive-sheet.tsx";
import { type ReviewDetail, type ReviewState } from "./review-shape.ts";

interface Props {
  review: ReviewDetail;
  me: string;
  drafts: DraftComment[];
  calls: FinishCalls;
  onDone: () => void;
}

const VERDICTS: readonly ReviewState[] = ["approved", "changes_requested"];

function Finish({ review, me, drafts, calls, onDone }: Props) {
  const list = sendable(review.comments);
  const agent = !!review.author_agent;
  const [toAgent, setToAgent] = useState(agent);
  // What the agent was sent before is not picked again.
  const [picked, setPicked] = useState(
    () => new Set(list.filter((c) => !c.sent_at).map((c) => c.id)),
  );
  const [snap, setSnap] = useState<{ state: string; error: unknown }>({
    state: "choosing",
    error: null,
  });
  const [flow] = useState(() => createFinish({ me, calls, onChange: setSnap }));
  const flip = (id: number) =>
    setPicked((s) =>
      s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set(s).add(id),
    );
  const planOf = (decision: ReviewState | null): FinishPlan => ({
    drafts,
    decision,
    toAgent,
    send: [...picked],
  });
  const settle = async (run: Promise<boolean>) => {
    if (!(await run)) return;
    toast(REVIEWS.finished);
    onDone();
  };
  const go = (decision: ReviewState | null) =>
    settle(flow.start(planOf(decision)));

  if (snap.state === "failed") {
    return (
      <div className="flex flex-col gap-3" data-testid="review-finish-failed">
        <p
          role="alert"
          className="border-l-2 border-destructive py-1 pl-3 text-sm text-destructive"
        >
          {REVIEWS.finishFailed(messageOf(snap.error))}
        </p>
        <Button
          onClick={() => settle(flow.retry())}
          data-testid="review-finish-again"
        >
          {CHAT.tryAgain}
        </Button>
      </div>
    );
  }
  const busy = snap.state !== "choosing";
  const verdicts = VERDICTS.filter((s) => decisions(review.state).includes(s));
  // An agent asked to change something has to be told what.
  const wordless = agent && !drafts.length && !list.length;
  return (
    <div className="flex flex-col gap-4" data-testid="review-finish-sheet">
      {drafts.length ? (
        <p className="text-sm" data-testid="review-finish-drafts">
          {REVIEWS.drafts(drafts.length)}
        </p>
      ) : null}
      {agent && (drafts.length || list.length) ? (
        <fieldset className="flex flex-col gap-2" disabled={busy}>
          <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={toAgent}
              onChange={(e) => setToAgent(e.target.checked)}
              data-testid="review-to-agent"
            />
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">{REVIEWS.toAgent}</span>
              <span className="text-xs text-muted-foreground">
                {REVIEWS.toAgentBody}
              </span>
            </span>
          </label>
          {toAgent && list.length ? (
            <ul className="flex max-h-[35vh] flex-col gap-1 overflow-y-auto">
              {list.map((c) => (
                <li key={c.id}>
                  <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-(--radius-control) border border-border p-2 text-sm hover:bg-accent">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      checked={picked.has(c.id)}
                      onChange={() => flip(c.id)}
                      data-testid={`review-send-pick-${c.id}`}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {[
                          `${c.path}:${c.line}`,
                          REVIEWS.onRevision(c.revision),
                          c.author,
                          c.sent_at ? REVIEWS.sent : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                      <span className="line-clamp-3 break-words whitespace-pre-wrap">
                        {c.body}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          ) : null}
        </fieldset>
      ) : null}
      <div className="flex flex-col gap-2">
        {verdicts.map((s) => (
          <Button
            key={s}
            variant={s === "approved" ? "default" : "outline"}
            disabled={busy || (s === "changes_requested" && wordless)}
            onClick={() => go(s)}
            data-testid={`review-decide-${s}`}
            className="pointer-coarse:h-11"
          >
            {REVIEWS.decide[s]}
          </Button>
        ))}
        {planned(planOf(null)) ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => go(null)}
            data-testid="review-comment-only"
            className="pointer-coarse:h-11"
          >
            {REVIEWS.commentOnly}
          </Button>
        ) : null}
        {wordless && verdicts.includes("changes_requested") ? (
          <p
            className="text-xs text-muted-foreground"
            data-testid="review-say-what"
          >
            {REVIEWS.sayWhat}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function FinishReview({
  open,
  onOpenChange,
  ...rest
}: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <ResponsiveSheet
      open={open}
      onOpenChange={onOpenChange}
      title={REVIEWS.finish}
      description={REVIEWS.finishBody}
    >
      <Finish {...rest} />
    </ResponsiveSheet>
  );
}
