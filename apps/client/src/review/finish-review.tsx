// src/review/finish-review.tsx -- what a person says of a change, at the bottom of the review: Approve, or Ask for changes in
// their own words, no code needed. Comments they wrote on lines go with it in the same press, and what asks for something goes to
// the agent that wrote the change, in the order of src/review/review-finish-lifecycle.ts; when a step fails, Try again goes on
// from there and repeats nothing.

import { useState } from "react";
import { toast } from "sonner";
import { messageOf } from "@/api/failure.ts";

import { Button, Textarea } from "@clankerlabs/common/ui";
import { ResponsiveSheet, SheetSubmit } from "@/app/responsive-sheet.tsx";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { decisionOf, unsent, type DraftComment } from "@/review/review.ts";
import {
  createFinish,
  type FinishCalls,
  type FinishSnapshot,
} from "@/review/review-finish-lifecycle.ts";
import type { Decision, ReviewDetail } from "./review-shape.ts";

interface Props {
  review: ReviewDetail;
  me: string;
  drafts: DraftComment[];
  calls: FinishCalls;
  /** What my own agent would ask for: what the words start with. */
  suggested: string;
  /** The agent that wrote the change, as it is called, when it is mine: it goes on at once. */
  agent: string | null;
  onDone: () => void;
}

export function FinishReview({
  review,
  me,
  drafts,
  calls,
  suggested,
  agent,
  onDone,
}: Props) {
  const [asking, setAsking] = useState(false);
  const [pressed, setPressed] = useState<Decision | null>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const text = typed ?? suggested;
  const [snap, setSnap] = useState<FinishSnapshot>({
    state: "choosing",
    error: null,
  });
  const fresh = () => createFinish({ me, calls, onChange: setSnap });
  const [flow, setFlow] = useState(fresh);
  const mine = decisionOf(review, me);
  const busy = snap.state !== "choosing" && snap.state !== "failed";

  const settle = async (run: Promise<boolean>, said: Decision | null) => {
    if (!(await run)) return;
    toast(said ? REVIEWS.decided[said] : REVIEWS.commentsSent);
    setAsking(false);
    setTyped(null);
    setSnap({ state: "choosing", error: null });
    setFlow(fresh());
    onDone();
  };
  const go = (decision: Decision | null) => {
    setPressed(decision);
    return settle(
      flow.start({
        drafts,
        decision,
        note: decision === "changes_requested" ? text.trim() || null : null,
        toAgent: decision !== "approved" && !!review.author_agent,
        send: unsent(review.comments).map((c) => c.id),
      }),
      decision,
    );
  };

  if (snap.state === "failed")
    return (
      <div
        className="flex flex-wrap items-center gap-3"
        data-testid="review-finish-failed"
      >
        <p role="alert" className="min-w-0 flex-1 text-sm text-destructive">
          {REVIEWS.finishFailed(messageOf(snap.error))}
        </p>
        <Button
          onClick={() => settle(flow.retry(), pressed)}
          data-testid="review-finish-again"
        >
          {CHAT.tryAgain}
        </Button>
      </div>
    );
  return (
    <>
      {drafts.length ? (
        <div className="flex items-center gap-3 text-sm">
          <span
            className="min-w-0 flex-1 text-muted-foreground"
            data-testid="review-drafts"
          >
            {REVIEWS.drafts(drafts.length)}
          </span>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => go(null)}
            data-testid="review-comment-only"
            className="pointer-coarse:h-11"
          >
            {REVIEWS.commentOnly}
          </Button>
        </div>
      ) : null}
      <div className="flex gap-2 max-sm:*:flex-1 sm:justify-end">
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => setAsking(true)}
          data-testid="review-decide-changes_requested"
          className="pointer-coarse:h-11"
        >
          {REVIEWS.decide.changes_requested}
        </Button>
        {mine === "approved" ? null : (
          <Button
            disabled={busy}
            onClick={() => go("approved")}
            data-testid="review-decide-approved"
            className="pointer-coarse:h-11"
          >
            {REVIEWS.decide.approved}
          </Button>
        )}
      </div>
      <ResponsiveSheet
        form
        open={asking}
        onOpenChange={setAsking}
        title={REVIEWS.decide.changes_requested}
        description={agent ? REVIEWS.goesOn(agent) : REVIEWS.everyoneReads}
      >
        <form
          id="ask-changes"
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void go("changes_requested");
          }}
        >
          <Textarea
            autoFocus
            rows={4}
            value={text}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={REVIEWS.commentPlaceholder}
            aria-label={REVIEWS.commentPlaceholder}
            data-testid="review-note"
          />
          {drafts.length ? (
            <p className="text-sm text-muted-foreground">
              {REVIEWS.withDrafts(drafts.length)}
            </p>
          ) : null}
          <SheetSubmit
            form="ask-changes"
            disabled={busy || !(text.trim() || drafts.length)}
            testID="review-ask-send"
          >
            {CHAT.send}
          </SheetSubmit>
        </form>
      </ResponsiveSheet>
    </>
  );
}
