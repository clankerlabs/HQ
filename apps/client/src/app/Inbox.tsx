// src/app/Inbox.tsx -- what is waiting on me on this board (src/inbox.ts): my
// agents' questions and sign-ins, the threads that mention me, my agents'
// failed runs. A row opens where the thing is; a permission question is
// answered right in its row, so the commonest thing a phone is picked up for
// is one tap, not four. It is a tab root: nothing behind it. It also offers,
// once, to turn notifications on (a prompt is a thing that waits on you).
// At the top, the reviews that need me (src/review/Reviews.tsx); the news of a
// review (a comment, a decision) reaches me as a mention in its board thread,
// and that row opens the review itself.

import { useEffect, useState } from 'react';
import { AtSign, Bell, KeyRound, Mail, ShieldQuestionMark, TriangleExclamationPoint, type LucideIcon } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { firstLine } from '@/chat-view.ts';
import { inboxItems, type InboxItem } from '@/inbox.ts';
import { ago, boardPath } from '@/view.ts';
import { CHAT, GATEWAYS } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { useStartAction } from '@/chat/FirstRun.tsx';
import { Decide } from './Decide.tsx';
import { rowPath, useMerged } from './Gateways.tsx';
import { reviewPath } from '@/review.ts';
import { InboxReviews, useReviews } from '@/review/Reviews.tsx';
import { useApp } from './AppContext.tsx';
import { boardAt, enableNotifications, notificationPermission, useNow } from './hooks.ts';
import { List, Screen } from './Screen.tsx';
import { StatePanel } from '@clankerlabs/common/ui';

/** What waits on me in another team, as the merged read lists it (src/roster.ts). */
type AwayItem = ReturnType<typeof useMerged>['items'][number];

const ICON: Record<string, LucideIcon> = { ask: ShieldQuestionMark, login: KeyRound, mention: AtSign, failed: TriangleExclamationPoint };

// Notifications, asked for once: this visit shows the offer, later ones do not.
function NotifyOffer() {
  const { settings, remember } = useApp();
  const [offer, setOffer] = useState(() => !!(notificationPermission() === 'default' && settings && settings.notifications !== 'off' && !settings.notifyAsked));
  useEffect(() => {
    if (offer) remember({ notifyAsked: 'yes' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!offer) return null;
  return (
    <div className="m-4 flex items-center gap-3 border border-border p-3 text-sm" data-testid="notify-offer">
      <Bell className="size-4 shrink-0 text-primary" />
      <span className="flex-1 text-muted-foreground">{CHAT.notifyAsk}</span>
      <Button
        size="sm"
        variant="outline"
        data-testid="notify-enable"
        onClick={() => {
          setOffer(false);
          enableNotifications(remember);
        }}
      >
        {CHAT.notifyEnable}
      </Button>
    </div>
  );
}

// What waits on me in my other teams (src/roster.ts), each row named by its team and board. A row opens
// where the thing is, inside that team; the question is answered there.
function Elsewhere({ items, now }: { items: AwayItem[]; now: number }) {
  const { go } = useApp();
  if (!items.length) return null;
  return (
    <section data-testid="inbox-elsewhere" aria-label={GATEWAYS.elsewhere}>
      <h2 className="label border-b border-border px-4 py-2 text-muted-foreground">{GATEWAYS.elsewhere}</h2>
      <List>
        {items.map((i) => {
          const Icon = ICON[i.kind] || Mail;
          return (
            <li key={i.id} data-kind={i.kind} data-hot={i.hot ? 'yes' : 'no'} data-gateway={i.gateway || 'home'} className={cn('flex flex-col border-b border-l-2 border-border', i.hot ? 'border-l-primary' : 'border-l-transparent')}>
              <button type="button" onClick={() => go(rowPath(i.gateway, boardPath(i.board, { channel: i.channel, thread: i.root })))} data-testid={`inbox-${i.id}`} className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-accent/60">
                <span className="flex size-9 shrink-0 items-center justify-center border border-border bg-secondary"><Icon className="size-4 text-subtle-foreground" /></span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex items-baseline gap-2">
                    <span className="truncate font-semibold">{i.title}</span>
                    <span className={cn('shrink-0 text-xs font-medium', i.hot ? 'text-primary' : 'text-muted-foreground')}>{CHAT.inboxKinds[i.kind]}</span>
                    <span className="meta ml-auto shrink-0 text-muted-foreground">{i.at ? ago(now, i.at) : ''}</span>
                  </span>
                  <span className="truncate text-[13px] text-muted-foreground">{i.detail}</span>
                  <span className="meta truncate text-muted-foreground" data-testid="inbox-team">{`${i.gatewayLabel || GATEWAYS.home} · ${i.board}`}</span>
                </span>
              </button>
            </li>
          );
        })}
      </List>
    </section>
  );
}

export function Inbox() {
  const { navigate } = useApp();
  const { state, board } = useChat();
  const start = useStartAction();
  const now = useNow(30000);
  const items = inboxItems(state, now);
  const merged = useMerged(board);
  const needs = (useReviews({ needs: 'me' }).reviews || []).filter((r) => r.state !== 'closed');
  // A review's board thread (its root carries the label `review`) opens the review.
  const reviewOf = (i: InboxItem): string | null => {
    const root = state.messages[i.root];
    return root && root.labels && root.labels.review ? root.labels.review : null;
  };
  const open = (i: InboxItem) => (reviewOf(i) ? navigate(reviewPath(reviewOf(i))) : navigate(boardAt(board, { channel: i.channel, thread: i.root })));
  return (
    <Screen title={CHAT.inbox} testID="inbox" back={null}>
      <NotifyOffer />
      {items.length || merged.items.length || needs.length ? (
        <>
        <InboxReviews list={needs} />
        {items.length ? <List>
          {items.map((i) => {
            const Icon = ICON[i.kind] || Mail;
            const who = i.kind === 'mention' ? i.by : i.agent;
            const where = store.titleOf(state, i.channel);
            return (
              <li key={i.id} data-kind={i.kind} data-hot={i.hot ? 'yes' : 'no'} className={cn('flex flex-col border-b border-l-2 border-border', i.hot ? 'border-l-primary' : 'border-l-transparent')}>
                <button type="button" onClick={() => open(i)} data-testid={`inbox-${i.id}`} className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-accent/60">
                  {who ? <Who id={who} size="size-9" /> : <span className="flex size-9 shrink-0 items-center justify-center border border-border bg-secondary"><Icon className="size-4 text-subtle-foreground" /></span>}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate font-semibold">{who ? store.nameOf(state, who) : where}</span>
                      <span className={cn('shrink-0 text-xs font-medium', i.hot ? 'text-primary' : 'text-muted-foreground')}>{CHAT.inboxKinds[i.kind]}</span>
                      <span className="meta ml-auto shrink-0 text-muted-foreground">{i.at ? ago(now, i.at) : ''}</span>
                    </span>
                    <span className="truncate text-[13px] text-muted-foreground">{i.kind === 'mention' && i.text ? `${firstLine(i.text)} · ${where}` : where}</span>
                  </span>
                </button>
                {i.kind === 'ask' ? <Decide ask={i.ask} id={`inbox-${i.id}`} className="pb-3 pl-16 pr-4" /> : null}
              </li>
            );
          })}
        </List> : null}
        <Elsewhere items={merged.items} now={now} />
        </>
      ) : (
        <StatePanel testID="inbox-empty" title={CHAT.inboxEmpty} body={CHAT.inboxEmptyBody} actions={[start]} />
      )}
    </Screen>
  );
}
