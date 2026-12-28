// src/app/Inbox.tsx -- what waits on me, whoever asked and wherever it is (src/inbox.ts), each thing once:
// my agents' questions and sign-ins, the reviews that need me, the threads that mention me, my agents'
// failed runs; on this board and on my other boards and teams (src/roster.ts), those named by where they are.
//
// Two groups: "Needs you", then what is only news. A row opens where the thing is; a permission question is
// answered right in its row, so the commonest thing a phone is picked up for is one tap, not four. It also
// offers, once, to turn notifications on (a prompt is a thing that waits on you).

import { useEffect, useState, type ReactNode } from 'react';
import { AtSign, Bell, GitPullRequest, KeyRound, ShieldQuestionMark, TriangleExclamationPoint, type LucideIcon } from 'lucide-react';

import { Button, StatePanel, cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { firstLine } from '@/chat-view.ts';
import { itemPath, type InboxItem } from '@/inbox.ts';
import { ago } from '@/view.ts';
import { CHAT, GATEWAYS, SETTINGS } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { useStartAction } from '@/chat/FirstRun.tsx';
import { Decide } from './Decide.tsx';
import { rowPath, useMerged } from './Gateways.tsx';
import { useApp } from './AppContext.tsx';
import { enableNotifications, mustInstall, notificationPermission } from './hooks.ts';
import { List, Screen } from './Screen.tsx';
import { useWaiting } from './useWaiting.ts';

const ICON: Record<InboxItem['kind'], LucideIcon> = { ask: ShieldQuestionMark, login: KeyRound, review: GitPullRequest, mention: AtSign, failed: TriangleExclamationPoint };

// Notifications, asked for once: this visit shows the offer, later ones do not.
function NotifyOffer() {
  const { settings, remember } = useApp();
  const install = mustInstall();
  const [offer, setOffer] = useState(() => !!((install || notificationPermission() === 'default') && settings && settings.notifications !== 'off' && !settings.notifyAsked));
  useEffect(() => {
    if (offer) remember({ notifyAsked: 'yes' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!offer) return null;
  return (
    <div className="m-4 flex items-center gap-3 rounded-(--radius-panel) border border-border p-3 text-sm" data-testid="notify-offer">
      <Bell className="size-4 shrink-0 text-primary" />
      <span className="flex-1 text-muted-foreground">{install ? SETTINGS.notificationsInstall : CHAT.notifyAsk}</span>
      <Button
        size="sm"
        variant="outline"
        data-testid="notify-enable"
        onClick={() => {
          setOffer(false);
          if (!install) enableNotifications(remember);
        }}
      >
        {install ? CHAT.gotIt : CHAT.notifyEnable}
      </Button>
    </div>
  );
}

/** One row, from this board or from elsewhere. */
interface RowView {
  id: string;
  kind: InboxItem['kind'];
  hot: boolean;
  at: number;
  avatar: ReactNode;
  title: string;
  detail: string;
  /** What an agent wants to do: a command is read before it is allowed. */
  wants?: string;
  /** The board and team it is on, when that is not the open board. */
  place?: string;
  open: () => void;
  foot?: ReactNode;
}

function Glyph({ kind }: { kind: InboxItem['kind'] }) {
  const Icon = ICON[kind];
  return <span className="flex size-9 shrink-0 items-center justify-center rounded-(--radius-control) border border-border bg-secondary"><Icon className="size-4 text-subtle-foreground" /></span>;
}

function Row({ r, now }: { r: RowView; now: number }) {
  return (
    <li data-kind={r.kind} data-hot={r.hot ? 'yes' : 'no'} className={cn('flex flex-col border-b border-l-2 border-border', r.hot ? 'border-l-primary' : 'border-l-transparent')}>
      <button type="button" onClick={r.open} data-testid={`inbox-${r.id}`} className="flex w-full items-start gap-3 px-4 py-3 text-left hover:bg-accent/60">
        {r.avatar}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span className="truncate font-semibold">{r.title}</span>
            <span className={cn('shrink-0 text-xs font-medium', r.hot ? 'text-primary' : 'text-muted-foreground')}>{CHAT.inboxKinds[r.kind]}</span>
            <span className="meta ml-auto shrink-0 text-muted-foreground">{r.at ? ago(now, r.at) : ''}</span>
          </span>
          <span className="truncate text-[13px] text-muted-foreground">{r.detail}</span>
          {r.wants ? <code className="mt-1 line-clamp-6 border-l-2 border-warning bg-muted/40 px-2 py-1 text-[13px] break-words whitespace-pre-wrap" data-testid="inbox-wants">{r.wants}</code> : null}
          {r.place ? <span className="meta truncate text-muted-foreground" data-testid="inbox-place">{r.place}</span> : null}
        </span>
      </button>
      {r.foot}
    </li>
  );
}

function Group({ title, rows, now, testID, action }: { title: string; rows: RowView[]; now: number; testID: string; action?: ReactNode }) {
  if (!rows.length) return null;
  return (
    <li data-testid={testID}>
      <div className="flex min-h-10 items-center gap-3 border-b border-border px-4 text-muted-foreground">
        <h2 className="label">{title}</h2>
        {action}
      </div>
      <ul>{rows.map((r) => <Row key={r.id} r={r} now={now} />)}</ul>
    </li>
  );
}

export function Inbox() {
  const { navigate, go } = useApp();
  const { state, board, actions } = useChat();
  const start = useStartAction();
  const { labelled } = useMerged(board);
  const { here, away, now } = useWaiting();

  const own = here.map((i): RowView => {
    const who = i.kind === 'mention' || i.kind === 'review' ? i.by : i.agent;
    const where = i.kind === 'review' ? i.repo : store.titleOf(state, i.channel);
    return {
      id: i.id,
      kind: i.kind,
      hot: i.hot,
      at: i.at,
      avatar: who ? <Who id={who} size="size-9" /> : <Glyph kind={i.kind} />,
      title: who ? store.nameOf(state, who) : where,
      detail: i.kind === 'review' ? `${i.title} · ${where}` : i.kind === 'mention' && i.text ? `${firstLine(i.text)} · ${where}` : where,
      ...(i.kind === 'ask' ? { wants: i.wants } : {}),
      open: () => navigate(itemPath(board, i), { state: { from: 'inbox' } }),
      foot: i.kind === 'ask' ? <Decide ask={i.ask} id={`inbox-${i.id}`} className="pr-4 pb-3 pl-16" /> : null,
    };
  });
  const other = away.map((i): RowView => ({
    id: i.id,
    kind: i.kind,
    hot: i.hot,
    at: i.at,
    avatar: <Glyph kind={i.kind} />,
    title: i.title,
    detail: i.detail,
    place: [labelled ? i.gatewayLabel || GATEWAYS.home : null, i.board].filter(Boolean).join(' · '),
    open: () => go(rowPath(i.gateway, i.path)),
  }));
  const rows = [...own, ...other].sort((a, b) => b.at - a.at);
  const unread = here.filter((i) => i.kind === 'mention' && i.hot);
  const readAll = () => {
    for (const i of unread) if (i.kind === 'mention') actions?.threadSeen(i.root);
  };

  return (
    <Screen title={CHAT.inbox} testID="inbox" back={null}>
      <NotifyOffer />
      {rows.length ? (
        <List testID="inbox-list">
          <Group
            title={CHAT.inboxNeeds}
            rows={rows.filter((r) => r.hot)}
            now={now}
            testID="inbox-needs"
            action={unread.length ? <button type="button" className="link-action ml-auto text-xs" onClick={readAll} data-testid="inbox-read-all">{CHAT.inboxReadAll}</button> : null}
          />
          <Group title={CHAT.inboxRest} rows={rows.filter((r) => !r.hot)} now={now} testID="inbox-rest" />
        </List>
      ) : (
        <StatePanel testID="inbox-empty" title={CHAT.inboxEmpty} body={CHAT.inboxEmptyBody} actions={[start]} />
      )}
    </Screen>
  );
}
