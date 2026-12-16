// src/app/Tabs.tsx -- the four places of the app: Home, Inbox, Agents, You.
//
// On a phone it is a bar along the bottom (56 px and the safe area, an icon and
// a word each, a count on Inbox for what waits on you). On a wide screen the same
// four entries close the channel list. The bar is for the four tab roots only: it
// is gone while a channel, a thread or a search is open (they have their own
// way back) and while the keyboard is up (it would sit on top of the keys).
//
// Where each tab goes, and which one is lit for an address, is `tabOf`.

import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import { Bot, House, Inbox, User, type LucideIcon } from 'lucide-react';

import { cn } from '@clankerlabs/common/ui';
import { attention } from '@/inbox.ts';
import { useMerged } from './Gateways.tsx';
import { boardPath, parseBoardPath } from '@/view.ts';
import { TABS } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { useApp } from './AppContext.tsx';

type TabKey = 'home' | 'inbox' | 'agents' | 'you';

const LIST: { key: TabKey; Icon: LucideIcon; label: string }[] = [
  { key: 'home', Icon: House, label: TABS.home },
  { key: 'inbox', Icon: Inbox, label: TABS.inbox },
  { key: 'agents', Icon: Bot, label: TABS.agents },
  { key: 'you', Icon: User, label: TABS.you },
];

/** The tab an address belongs to, or null (the sign-in page, a 404). */
function tabOf(path: string): TabKey | null {
  if (path === '/settings') return 'you';
  if (path === '/agents' || path.startsWith('/reviews/')) return 'agents';
  const at = parseBoardPath(path);
  if (!at) return path === '/' ? 'home' : path === '/inbox' ? 'inbox' : null;
  return at.page === 'inbox' ? 'inbox' : 'home';
}

/** Whether the bar shows on a phone at this address: the four roots, not a channel, a thread or a search. */
function showsTabs(path: string): boolean {
  if (path === '/settings' || path === '/agents' || path === '/' || path === '/inbox') return true;
  const at = parseBoardPath(path);
  return !!at && !at.channel && (at.page === null || at.page === 'inbox');
}

/**
 * Is the on-screen keyboard up? The visible height fell well below the tallest
 * it has been at this width: the keyboard covers the bottom of the page and the
 * page's visual viewport shrinks (iOS), or the page itself shrinks (Android).
 */
function useKeyboardUp(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const vv = globalThis.visualViewport;
    if (!vv) return undefined;
    let width = vv.width;
    let tallest = Math.max(vv.height, globalThis.innerHeight || 0);
    const read = () => {
      if (Math.abs(vv.width - width) > 1) {
        // turned, or resized: a new measure
        width = vv.width;
        tallest = vv.height;
      }
      tallest = Math.max(tallest, vv.height);
      setUp(tallest - vv.height > 120);
    };
    read();
    vv.addEventListener('resize', read);
    return () => vv.removeEventListener('resize', read);
  }, []);
  return up;
}

/** The four entries. `bar` is the phone's: a row along the bottom. */
export function TabBar({ bar = false }: { bar?: boolean }) {
  const { navigate } = useApp();
  const { state, board } = useChat();
  const [path] = useLocation();
  const on = tabOf(path);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const here = useMemo(() => attention(state), [state.me, state.messages, state.summaries, state.mentions, state.agents, state.since, state.threadsSeen]);
  // What waits on me in my other boards, and in my other teams (src/roster.ts), counts on the same badge.
  const merged = useMerged(board);
  const waiting = here + merged.items.filter((i) => i.hot).length;
  const to: Record<TabKey, string> = {
    home: board ? boardPath(board) : '/',
    inbox: board ? boardPath(board, { page: 'inbox' }) : '/inbox',
    agents: '/agents',
    you: '/settings',
  };
  return (
    <nav aria-label={TABS.label} data-testid="tabbar" className={cn('flex shrink-0 border-t border-border bg-sidebar', bar && 'pb-[env(safe-area-inset-bottom)]')}>
      {LIST.map(({ key, Icon, label }) => (
        <button
          key={key}
          type="button"
          data-testid={`tab-${key}`}
          aria-current={on === key ? 'page' : undefined}
          onClick={() => navigate(to[key])}
          className={cn(
            'relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-1 transition-colors active:bg-accent',
            on === key ? 'text-primary' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <span className="relative">
            <Icon className="size-5" />
            {key === 'inbox' && waiting > 0 ? (
              <span data-testid="tab-inbox-badge" className="absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center bg-primary px-1 font-mono text-[11px] leading-none font-semibold text-primary-foreground tabular-nums">
                {waiting > 9 ? '9+' : waiting}
              </span>
            ) : null}
          </span>
          <span className="label truncate text-[11px]">{label}</span>
        </button>
      ))}
    </nav>
  );
}

/** The phone's bar: only at a tab root, never with the keyboard up. */
export function PhoneTabs() {
  const [path] = useLocation();
  const keyboard = useKeyboardUp();
  if (keyboard || !showsTabs(path)) return null;
  return <TabBar bar />;
}
