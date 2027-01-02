// src/review/review-view.tsx -- one review (gateway GET /w/:ws/reviews/:id), at /reviews/:id, for whoever decides on it, whether they
// read code or not. From the top, in the order it is needed:
//
//   what it is   who asks, and the change in plain words as its author wrote it
//   try it       the app runs with the change, on a copy of its database (trial-view.tsx)
//   the people   who was asked, what each decided and said, and who is here
//   my agent     one tap has it check the change for me (agent-check-view.tsx)
//   the code     behind "See the code", kept open for who opened it once (review-code.tsx)
//   the bar      Approve, or Ask for changes in the person's own words (finish-review.tsx). An agent signed in to the app is
//                offered none of it (the gateway refuses it anyway)
//
// It reads again on review news (the provider's `reviewTick`), so a teammate's decision shows up here.

import {
  useCallback,
  useEffect,
  useState,
  type ComponentProps,
  type SetStateAction,
} from "react";
import { useParams } from "wouter";
import { useHistoryState } from "wouter/use-browser-location";
import { ChevronRight, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { messageOf } from "@/api/failure.ts";

import { Badge, Button, StatePanel, cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import {
  canDecide,
  draftBatch,
  draftsKey,
  parseDrafts,
  peopleOf,
  type ReviewPerson,
  serializeDrafts,
} from "@/review/review.ts";
import { ago, plural } from "@/team/workspace.ts";
import { CHAT, REVIEWS } from "@/copy/index.ts";
import { useApp } from "@/app/app-context.tsx";
import { boardAt, useNow } from "@/app/hooks.ts";
import { Screen, Stale, Unread } from "@/app/screen.tsx";
import { useRead } from "@/app/use-read.ts";
import { useSubmit } from "@/app/use-submit.ts";
import type { FinishCalls } from "@/review/review-finish-lifecycle.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { Who } from "@/chat/identity.tsx";
import { Markdown } from "@/chat/markdown.tsx";
import { useAsk } from "@/chat/use-ask.ts";
import { AgentCheck, useAgentCheck } from "./agent-check-view.tsx";
import { FinishReview } from "./finish-review.tsx";
import { ReviewCode } from "./review-code.tsx";
import { TryIt } from "./trial-view.tsx";
import { useReading } from "./use-reading.ts";
import type { ReviewState } from "./review-shape.ts";

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>["variant"]>;

const STATE_TONE: Record<ReviewState, BadgeVariant> = {
  open: "outline",
  changes_requested: "warning",
  approved: "success",
  closed: "secondary",
};

function StateBadge({
  state,
  testID,
}: {
  state: ReviewState;
  testID?: string;
}) {
  return (
    <Badge
      variant={STATE_TONE[state] || "secondary"}
      data-testid={testID}
      data-state={state}
    >
      {REVIEWS.state[state] || state}
    </Badge>
  );
}

/** A value kept in this person's storage (settings.ts `scoped`), read once per key and written on change. */
function useKept<T>(
  key: string | null,
  parse: (raw: string | null | undefined) => T,
  serialize: (value: T) => string,
) {
  const { host } = useApp();
  const [value, setValue] = useState<T>(() => parse(null));
  const [loaded, setLoaded] = useState<string | null>(null);
  useEffect(() => {
    let stale = false;
    setLoaded(null);
    Promise.resolve(host && key ? host.storage.get(key) : null).then((raw) => {
      if (stale) return;
      setValue(parse(raw));
      setLoaded(key);
    });
    return () => {
      stale = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, key]);
  const update = useCallback(
    (fn: SetStateAction<T>) => {
      setValue((prev) => {
        const next =
          typeof fn === "function" ? (fn as (prev: T) => T)(prev) : fn;
        if (host && key) host.storage.set(key, serialize(next)).catch(() => {});
        return next;
      });
    },
    [host, key, serialize],
  );
  return [value, update, loaded === key] as const;
}

/** "See the code" stays as this person left it, on every review. */
const CODE_KEY = "clanker.reviewCode";
const isOpen = (raw?: string | null): boolean => raw === "open";
const openWord = (open: boolean): string => (open ? "open" : "");

const DECISION_TONE: Record<string, string> = {
  approved: "text-success",
  changes_requested: "text-warning",
};

/** Who was asked, what each decided and said, and who has the review open: a green dot is somebody who is here. */
function People({ people }: { people: readonly ReviewPerson[] }) {
  return (
    <ul
      className="flex flex-col gap-3 text-sm"
      aria-label={REVIEWS.people}
      data-testid="review-people"
    >
      {people.map((p) => (
        <li
          key={p.login}
          className="flex items-start gap-3"
          data-testid={`review-person-${p.login}`}
          data-decision={p.decision ?? "none"}
          data-here={p.here}
        >
          <Who id={p.login} size="size-6" status={p.here ? "active" : null} />
          <div className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
            <p>
              <span className="font-medium">{p.login}</span>{" "}
              <span
                className={
                  DECISION_TONE[p.decision ?? ""] ?? "text-muted-foreground"
                }
              >
                {p.decision
                  ? REVIEWS.says[p.decision]
                  : p.asked
                    ? REVIEWS.says.waiting
                    : REVIEWS.says.here}
              </span>
            </p>
            {p.note ? (
              <p className="break-words whitespace-pre-wrap text-body">
                {p.note}
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function ReviewPage() {
  const { id = "" } = useParams();
  const { api, workspace } = useApp();
  const from: unknown = useHistoryState();
  const { me, reviewTick, reviewReaders, state, board } = useChat();
  const { mine: isMyAgent } = useAsk();
  const now = useNow(30000);
  const { busy, run } = useSubmit();
  const [drafts, setDrafts] = useKept(
    id ? draftsKey(id) : null,
    parseDrafts,
    serializeDrafts,
  );
  const [code, setCode, codeKnown] = useKept(CODE_KEY, isOpen, openWord);
  const person = canDecide(me);
  const read = useRead(
    () => api.review(workspace, id),
    [api, workspace, id],
    [reviewTick],
  );
  const review = read.data;
  const { check, agent: checker } = useAgentCheck(review);
  const { column, onScroll, look } = useReading(review ? review.id : null);

  // Back to the conversation it was opened from, or Home.
  const back =
    from &&
    typeof from === "object" &&
    "from" in from &&
    typeof from.from === "string"
      ? from.from
      : boardAt(board);
  if (read.state === "missing")
    return (
      <Screen deep title={REVIEWS.title} back={back} testID="review">
        <StatePanel
          testID="review-missing"
          tone="warning"
          title={REVIEWS.missing}
          body={REVIEWS.missingBody}
        />
      </Screen>
    );
  if (!review)
    return (
      <Screen deep title={REVIEWS.title} back={back} testID="review">
        <Unread read={read} />
      </Screen>
    );

  // One call about the review as it stands (resolve a comment, close it): refused in words, read again after.
  const act = (call: () => Promise<unknown>, said?: string) =>
    run(async () => {
      try {
        await call();
      } catch (e) {
        toast(CHAT.actionFailed(messageOf(e)));
        throw e;
      }
      if (said) toast(said);
      read.again();
    });
  const calls: FinishCalls = {
    comments: async () => (await api.review(workspace, id)).comments,
    post: async (list) =>
      (await api.commentReview(workspace, id, list)).comments || [],
    posted: () => setDrafts([]),
    decide: (s, note) => api.setReviewState(workspace, id, s, note),
    send: (ids) => api.sendReviewToAgent(workspace, id, ids),
  };
  const closed = review.state === "closed";
  const shelve = closed ? "open" : "closed";
  const toggleClosed = () =>
    act(
      () => api.setReviewState(workspace, id, shelve),
      REVIEWS.decided[shelve],
    );
  const by = review.author_agent || review.author;
  const byName = store.isAgent(by) ? store.nameOf(state, by) : by;
  const people = peopleOf(review, reviewReaders, me);

  return (
    <Screen deep title={review.title} back={back} testID="review">
      <div
        className="flex min-h-0 flex-1 flex-col"
        data-testid={`review-${review.id}`}
      >
        <div
          ref={column}
          onScroll={onScroll}
          className="min-h-0 flex-1 overflow-y-auto"
        >
          <div className="flex flex-col gap-6 px-4 py-5">
            {read.state === "stale" ? <Stale again={read.again} /> : null}
            <div className="flex max-w-2xl flex-col gap-4">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-muted-foreground">
                <StateBadge state={review.state} testID="review-state" />
                <span className="flex items-center gap-2">
                  <Who id={by} size="size-5" />
                  {`${byName} · ${ago(now, review.updated_at)}`}
                </span>
                {review.pr_url ? (
                  <a
                    href={review.pr_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="tap-row flex items-center gap-1 text-primary hover:underline"
                    data-testid="review-link"
                  >
                    {REVIEWS.linked} <ExternalLink className="size-3.5" />
                  </a>
                ) : null}
              </div>
              {review.summary ? (
                <Markdown text={review.summary} testID="review-summary" />
              ) : null}
            </div>
            {person ? (
              <div className="max-w-2xl empty:hidden">
                <TryIt review={review} />
              </div>
            ) : null}
            {people.length ? <People people={people} /> : null}
            {person && checker && !closed ? (
              <div className="max-w-2xl">
                <AgentCheck review={review} check={check} agent={checker} />
              </div>
            ) : null}
            {person ? null : (
              <p
                className="text-sm text-muted-foreground"
                data-testid="review-people-only"
              >
                {REVIEWS.peopleOnly}
              </p>
            )}
            <div className="flex flex-col gap-4 border-t border-border pt-2">
              <button
                type="button"
                className="tap-row flex min-h-11 items-center gap-2 text-left text-sm"
                aria-expanded={code}
                onClick={() => setCode((o) => !o)}
                data-testid="review-see-code"
              >
                <ChevronRight
                  className={cn(
                    "size-4 shrink-0 transition-transform",
                    code && "rotate-90",
                  )}
                />
                <span className="font-medium">{REVIEWS.seeCode}</span>
                <span className="min-w-0 truncate text-muted-foreground">
                  {[
                    `${plural(review.files, "file")} +${review.added} −${review.removed}`,
                    review.unresolved
                      ? REVIEWS.openComments(review.unresolved)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </button>
              {code && codeKnown ? (
                <ReviewCode
                  review={review}
                  person={person}
                  drafts={drafts}
                  setDrafts={setDrafts}
                  onResolve={(c, resolved) =>
                    act(() => api.resolveComment(workspace, id, c.id, resolved))
                  }
                  look={look}
                />
              ) : null}
            </div>
            {person && !closed ? (
              <button
                type="button"
                className="tap-row self-start text-sm text-muted-foreground hover:text-foreground"
                disabled={busy}
                onClick={toggleClosed}
                data-testid={`review-decide-${shelve}`}
              >
                {REVIEWS.decide[shelve]}
              </button>
            ) : null}
          </div>
        </div>
        {person && me ? (
          <div
            className="flex shrink-0 flex-col gap-2 border-t border-border bg-background px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            data-testid="review-actions"
          >
            {closed ? (
              <Button
                className="max-sm:w-full sm:self-end pointer-coarse:h-11"
                disabled={busy}
                onClick={toggleClosed}
                data-testid={`review-decide-${shelve}`}
              >
                {REVIEWS.decide[shelve]}
              </Button>
            ) : (
              <FinishReview
                review={review}
                me={me}
                drafts={draftBatch(drafts)}
                calls={calls}
                suggested={check?.suggests?.words ?? ""}
                agent={isMyAgent(review.author_agent) ? byName : null}
                onDone={read.again}
              />
            )}
          </div>
        ) : null}
      </div>
    </Screen>
  );
}
