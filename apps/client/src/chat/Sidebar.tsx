// src/chat/Sidebar.tsx -- a board at a glance: your agents (each opens its own
// channel) and the board's channels, each with what arrived since you last
// looked. On a wide screen it sits beside the channel, with the four places of
// the app (Home, Inbox, Work, Agents) closing it; on a phone it IS Home, and
// those four are the bar along the bottom (src/app/Tabs.tsx).
// Your name at the top opens Settings.
//
// The name at the top is the board's menu (BoardMenu.tsx): the boards, New
// board, and what a board is.

import { useState, type ReactNode } from 'react';
import { useLocation, useSearch } from 'wouter';
import { ChevronRight, Hash, Plus, Search, Settings } from 'lucide-react';

import { Button } from '@clankerlabs/common/ui';
import { Input } from '@clankerlabs/common/ui';
import { cn } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { boardPath, parseBoardPath, plural } from '@/view.ts';
import { APP_NAME, CHAT, SETTINGS } from '@/copy.ts';
import { useApp } from '@/app/AppContext.tsx';
import { TabBar } from '@/app/Tabs.tsx';
import { BoardMenu } from './BoardMenu.tsx';
import { FirstRun } from './FirstRun.tsx';
import { FirstSteps } from './FirstSteps.tsx';
import { AskBox, Recent } from './Home.tsx';
import { useChat } from './ChatProvider.tsx';
import { Dot, Who } from './Identity.tsx';

interface SectionProps {
  label: string;
  onAdd?: () => void;
  addLabel?: string;
  testID: string;
  children?: ReactNode;
}

function Section({ label, onAdd, addLabel, testID, children }: SectionProps) {
  return (
    <section className="flex flex-col" data-testid={testID}>
      <div className="flex min-h-11 items-center px-4">
        <h3 className="eyebrow">{label}</h3>
        {onAdd ? (
          <Button variant="ghost" size="sm" onClick={onAdd} data-testid={`${testID}-add`} aria-label={addLabel} title={addLabel} className="ml-auto -mr-2 min-h-11 gap-1 px-3">
            <Plus />
            {CHAT.addShort}
          </Button>
        ) : null}
      </div>
      <div className="flex flex-col">{children}</div>
    </section>
  );
}

/** A count, between the pack's marks (`[ 3 ]`), in the accent when it is for me. */
function Count({ n, hot, testID }: { n: number; hot?: boolean; testID: string }) {
  if (!n) return null;
  return (
    <span data-testid={testID} className={cn('count ml-auto shrink-0 font-meta text-[11px] font-semibold tabular-nums', hot ? 'text-primary' : 'text-subtle-foreground')}>
      {n}
    </span>
  );
}

interface RowProps {
  testID: string;
  avatar: ReactNode;
  title: string;
  sub?: string;
  unread?: number;
  hot?: number;
  active?: boolean | null;
  muted?: boolean;
  onPress: () => void;
  extra?: ReactNode;
}

function Row({ testID, avatar, title, sub, unread = 0, hot = 0, active, muted, onPress, extra }: RowProps) {
  const bold = unread > 0 || hot > 0;
  return (
    <button
      type="button"
      data-testid={testID}
      onClick={onPress}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex w-full min-w-0 items-center gap-3 border-l-2 px-4 py-2.5 text-left transition-colors hover:bg-accent/60 active:bg-accent',
        active ? 'border-l-primary bg-primary/10' : 'border-l-transparent',
      )}
    >
      {avatar}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn('truncate text-[15px]', bold ? 'font-semibold text-foreground' : muted ? 'text-muted-foreground' : 'text-foreground', active && 'text-primary')}>{title}</span>
        {sub || hot > 0 || unread > 0 || extra ? (
          <span className="flex items-center gap-2">
            {sub ? <span className={cn('truncate text-[13px]', bold ? 'text-body' : 'text-muted-foreground')}>{sub}</span> : null}
            {extra}
            {hot > 0 ? <Count n={hot} hot testID={`${testID}-hot`} /> : unread > 0 ? <Count n={unread} testID={`${testID}-unread`} /> : null}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function Glyph({ children }: { children?: ReactNode }) {
  return <span className="flex size-10 shrink-0 items-center justify-center rounded-(--radius-control) border border-border bg-secondary text-subtle-foreground">{children}</span>;
}

export function Sidebar({ full }: { full?: boolean }) {
  const { navigate, settings } = useApp();
  const { state, sidebar: sb, board, agentsHere, live, setCreating } = useChat();
  const [browsing, setBrowsing] = useState(false);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const match = (s: string | null | undefined) => !q || String(s || '').toLowerCase().includes(q);
  const go = (channel: string) => {
    if (board) navigate(boardPath(board, { channel }));
  };
  const search = () => {
    if (board) navigate(boardPath(board, { page: 'search', q: query.trim() }));
  };
  const [path] = useLocation(); // re-renders on navigation, so the selected row follows
  const thread = new URLSearchParams(useSearch()).get('thread');
  const at = parseBoardPath(path);
  const open = at && at.board === board ? at.channel : null;
  // A board with nothing on it: on a phone Home says what to do first (a wide screen says it where the channel would be).
  const firstRun = full && !q && !sb.channels.length && !sb.agentChannels.length;

  // The first steps (FirstSteps.tsx) say how to get an agent: an empty list under them would only say it again.
  const starting = !q && !!settings && !settings.firstSteps && !sb.myAgents.length && !sb.agentChannels.length;

  return (
    <div className={cn('flex h-full min-h-0 flex-col bg-sidebar', full ? 'w-full' : 'w-[320px] shrink-0 border-r')} data-testid="sidebar">
      <header className="flex flex-col gap-3 px-4 pt-[max(0.75rem,env(safe-area-inset-top))] pb-3">
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => navigate(board ? boardPath(board) : '/')} className="flex min-h-11 min-w-11 shrink-0 items-center" data-testid="wordmark-link" aria-label={`${APP_NAME} home`}>
            <span className="font-brand text-xl tracking-wider" data-testid="wordmark">{APP_NAME}</span>
          </button>
          <span className="ml-auto flex min-w-0 items-center">
            <BoardMenu />
            <button type="button" onClick={() => navigate('/settings')} aria-label={CHAT.settings} title={CHAT.settings} aria-current={path === '/settings' ? 'page' : undefined} data-testid="open-settings" className={cn('-mr-3 flex size-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground', path === '/settings' && 'text-primary')}>
              <Settings className="size-5" />
            </button>
          </span>
        </div>
        {/* Said only when it is not so: a page that works needs no word for it. */}
        {live.live ? null : (
          <p className="label flex items-center gap-2 text-muted-foreground" role="status" data-testid="sidebar-offline">
            <Dot status="away" />
            {SETTINGS.statusOff}
          </p>
        )}
        <form
          className="relative"
          onSubmit={(e) => {
            e.preventDefault();
            if (q) search();
          }}
        >
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-dim" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={CHAT.searchPlaceholder} aria-label={CHAT.searchPlaceholder} data-testid="sidebar-search" enterKeyHint="search" className="h-10 pl-9" />
        </form>
      </header>
      <div className="rule" />

      <nav className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain py-3">
        {q ? (
          <button type="button" data-testid="search-all" onClick={search} className="mx-4 flex items-center gap-2 rounded-(--radius-control) border border-border px-3 py-2.5 text-left text-sm hover:bg-accent">
            <Search className="size-4 text-primary" />
            <span className="truncate">{CHAT.searchAll(query.trim())}</span>
          </button>
        ) : null}
        {agentsHere && !q ? <FirstSteps /> : null}
        {agentsHere && !q ? <Recent open={thread} /> : null}

        {/* The agents answer on the team's own board: only there are Your agents. */}
        {agentsHere && !starting ? (
        <Section label={CHAT.myPod} testID="sec-pod">
          {sb.myAgents.length ? (
            sb.myAgents.filter((g) => match(g.id) || match(store.nameOf(state, g.id))).map((g) => {
              const channel = store.agentChannel(g.id);
              const needsSignIn = g.auth === 'needed';
              const title = store.nameOf(state, g.id);
              // A pod can answer with several coding agents: the title says which one this is; the line under it
              // says it only while the title does not (an agent that published a card of its own name).
              const kind = store.harnessName(g.harness);
              return (
                <Row
                  key={g.id}
                  testID={`agent-${g.id}`}
                  avatar={<Who id={g.id} size="size-10" status={g.state} />}
                  title={title}
                  sub={[needsSignIn ? null : CHAT.agentStatus[g.state] || g.state, kind && kind !== title ? kind : null].filter(Boolean).join(' · ')}
                  extra={needsSignIn ? <span className="label shrink-0 rounded-(--radius-control) border border-warning/60 px-1 text-warning">{CHAT.signInNeeded}</span> : null}
                  active={open === channel}
                  unread={store.unreadOf(state, channel)}
                  onPress={() => go(channel)}
                />
              );
            })
          ) : (
            <p className="px-4 py-1 text-[13px] text-muted-foreground">{CHAT.noAgents}</p>
          )}
          {sb.agentChannels.length ? (
            <button type="button" data-testid="browse" onClick={() => setBrowsing(!browsing)} aria-expanded={browsing} className="label flex h-10 items-center gap-2 px-4 text-muted-foreground hover:bg-accent/60">
              <ChevronRight className={cn('size-4 transition-transform', browsing && 'rotate-90')} />
              {CHAT.otherAgents}
              <span className="count">{sb.agentChannels.length}</span>
            </button>
          ) : null}
          {browsing || q
            ? sb.agentChannels.filter((c) => match(c.path) || match(store.titleOf(state, c.path))).map((c) => {
                const agent = store.channelAgent(c.path);
                if (!agent) return null;
                return (
                  <Row
                    key={c.path}
                    testID={`channel-${c.path}`}
                    avatar={<Who id={agent} size="size-10" status={store.agentState(state, agent)} />}
                    title={store.titleOf(state, c.path)}
                    sub={`@${agent}`}
                    muted
                    active={open === c.path}
                    onPress={() => go(c.path)}
                  />
                );
              })
            : null}
        </Section>
        ) : null}

        <Section label={CHAT.channels} onAdd={() => setCreating('channel')} addLabel={CHAT.newChannel} testID="sec-channels">
          {sb.channels.filter((c) => match(c.path)).map((c) => (
            <Row
              key={c.path}
              testID={`channel-${c.path}`}
              avatar={<Glyph><Hash className="size-4" /></Glyph>}
              title={c.path}
              sub={typeof c.threads === 'number' ? plural(c.threads, 'thread') : ''}
              active={open === c.path}
              unread={store.unreadOf(state, c.path)}
              onPress={() => go(c.path)}
            />
          ))}
          {!sb.channels.length && !q && !firstRun ? <p className="px-4 py-1 text-[13px] text-muted-foreground">{CHAT.noChannels}</p> : null}
        </Section>
        {firstRun ? <FirstRun beside className="h-auto flex-none py-6" /> : null}
      </nav>
      {full && agentsHere && !q ? <AskBox /> : null}
      {full ? null : <TabBar />}
    </div>
  );
}
