// src/review/Reviews.tsx -- the reviews of the workspace (gateway GET /w/:ws/reviews), read again when a
// review.* event arrives (the provider's `reviewTick`):
//
//   ReviewsList    the Agents screen's Reviews view: "Needs you", "Open", "Closed" (src/review.ts `groupReviews`)
//   InboxReviews   the block at the top of the Inbox: the reviews that need me (read by the Inbox), each one tap away
//
// A row says what the review is (title, repository), who asked (an agent or a person), its revision, its
// state, how many comments nobody resolved and when it last changed.

import { useEffect, useState, type ComponentProps } from 'react';
import { Bot, GitPullRequest, MessageSquare, User } from 'lucide-react';

import { Badge, StatePanel, cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { groupReviews, reviewPath } from '@/review.ts';
import { ago } from '@/view.ts';
import { CHAT, REVIEWS } from '@/copy.ts';
import { useApp } from '@/app/AppContext.tsx';
import { useNow } from '@/app/hooks.ts';
import { List } from '@/app/Screen.tsx';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { failureOf, type ReviewState, type ReviewSummary } from './shared.ts';

type BadgeVariant = NonNullable<ComponentProps<typeof Badge>['variant']>;

const STATE_TONE: Record<ReviewState, BadgeVariant> = { open: 'outline', changes_requested: 'warning', approved: 'success', closed: 'secondary' };

/** The workspace's reviews ({reviews} or null while the first read is out), read again on review news. */
export function useReviews(query: { state?: string; needs?: string; limit?: number } = {}) {
  const { api, workspace } = useApp();
  const { reviewTick } = useChat();
  const [data, setData] = useState<ReviewSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = JSON.stringify(query);
  useEffect(() => {
    if (!api || !workspace) return undefined;
    let stale = false;
    api.reviews(workspace, JSON.parse(key)).then(
      (r) => !stale && (setData((r && r.reviews) || []), setError(null)),
      (e: unknown) => !stale && setError(failureOf(e).message),
    );
    return () => {
      stale = true;
    };
  }, [api, workspace, key, reviewTick]);
  return { reviews: data, error };
}

export function StateBadge({ state, testID }: { state: ReviewState; testID?: string }) {
  return (
    <Badge variant={STATE_TONE[state] || 'secondary'} data-testid={testID} data-state={state}>
      {REVIEWS.state[state] || state}
    </Badge>
  );
}

function ReviewRow({ r, now }: { r: ReviewSummary; now: number }) {
  const { navigate } = useApp();
  const { state } = useChat();
  const by = r.author_agent || r.author;
  const agent = store.isAgent(by);
  return (
    <li className={cn('border-b border-l-2 border-border', r.needs_me && r.state !== 'closed' ? 'border-l-primary' : 'border-l-transparent')}>
      <button type="button" onClick={() => navigate(reviewPath(r.id))} className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-accent/60" data-testid={`review-row-${r.id}`} data-state={r.state}>
        <Who id={by} size="size-9" />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate font-semibold" data-testid="review-row-title">{r.title}</span>
            <time className="meta shrink-0 text-muted-foreground">{ago(now, r.updated_at)}</time>
          </span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span className="flex items-center gap-1 font-mono">
              <GitPullRequest className="size-3.5" />
              {r.repo}
            </span>
            <span className="flex items-center gap-1">
              {agent ? <Bot className="size-3.5" /> : <User className="size-3.5" />}
              {agent ? store.nameOf(state, by) : by}
              <span className="text-dim">{`(${agent ? REVIEWS.agent : REVIEWS.person})`}</span>
            </span>
            <span>{REVIEWS.revision(r.revision)}</span>
            <StateBadge state={r.state} />
            {r.unresolved ? (
              <span className="flex items-center gap-1 text-warning" data-testid="review-row-open-comments">
                <MessageSquare className="size-3.5" />
                {REVIEWS.openComments(r.unresolved)}
              </span>
            ) : null}
          </span>
        </span>
      </button>
    </li>
  );
}

function Group({ title, list, now, testID }: { title: string; list: ReviewSummary[]; now: number; testID: string }) {
  if (!list.length) return null;
  return (
    <section data-testid={testID}>
      <h2 className="label flex items-center gap-2 border-b border-border px-4 py-2 text-muted-foreground">
        {title} <span className="text-dim">{list.length}</span>
      </h2>
      <ul>
        {list.map((r) => (
          <ReviewRow key={r.id} r={r} now={now} />
        ))}
      </ul>
    </section>
  );
}

/** The Agents screen's Reviews view. */
export function ReviewsList() {
  const now = useNow(30000);
  const { reviews, error } = useReviews({ limit: 200 });
  if (reviews === null) return error ? <StatePanel tone="error" title={error} /> : <StatePanel busy title={CHAT.loading} />;
  if (!reviews.length) return <StatePanel testID="reviews-empty" icon={<GitPullRequest className="size-8 text-muted-foreground" />} title={REVIEWS.empty} body={REVIEWS.emptyBody} />;
  const g = groupReviews(reviews);
  return (
    <List testID="reviews">
      <Group title={REVIEWS.needs} list={g.needs} now={now} testID="reviews-needs" />
      <Group title={REVIEWS.open} list={g.open} now={now} testID="reviews-open" />
      <Group title={REVIEWS.closed} list={g.closed} now={now} testID="reviews-closed" />
    </List>
  );
}

/** At the top of the Inbox: the reviews that wait on me (`useReviews({needs: 'me'})`). Nothing when none does. */
export function InboxReviews({ list }: { list?: ReviewSummary[] | null }) {
  const now = useNow(30000);
  if (!list || !list.length) return null;
  return (
    <section data-testid="inbox-reviews" aria-label={REVIEWS.inboxTitle} className="shrink-0">
      <h2 className="label border-b border-border px-4 py-2 text-muted-foreground">{REVIEWS.inboxTitle}</h2>
      <ul>
        {list.map((r) => (
          <ReviewRow key={r.id} r={r} now={now} />
        ))}
      </ul>
    </section>
  );
}
