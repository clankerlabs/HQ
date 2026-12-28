// src/app/Tabs.tsx -- the four places of the app: Home, Inbox, Work, Agents (src/places.ts says what each
// holds and which one an address belongs to).
//
// On a phone it is a bar along the bottom (56 px and the safe area, an icon and
// a word each, a count on Inbox for what waits on you). On a wide screen the same
// four entries close the channel list. The bar is for the front of a place only: it
// is gone while a channel, a thread, a review or a search is open (they have their own
// way back) and while the keyboard is up (it would sit on top of the keys).

import { useEffect, useState } from 'react';
import { useLocation } from 'wouter';
import { Bot, GitPullRequest, House, Inbox, type LucideIcon } from 'lucide-react';

import { cn } from '@clankerlabs/common/ui';
import { whereIs, workPath, type Place } from '@/places.ts';
import { boardPath } from '@/view.ts';
import { TABS } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { useApp } from './AppContext.tsx';
import { useWaiting } from './useWaiting.ts';

const LIST: { key: Place; Icon: LucideIcon; label: string }[] = [
  { key: 'home', Icon: House, label: TABS.home },
  { key: 'inbox', Icon: Inbox, label: TABS.inbox },
  { key: 'work', Icon: GitPullRequest, label: TABS.work },
  { key: 'agents', Icon: Bot, label: TABS.agents },
];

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
  const { board } = useChat();
  const [path] = useLocation();
  const on = whereIs(path).place;
  const { count: waiting } = useWaiting();
  const to: Record<Place, string> = {
    home: board ? boardPath(board) : '/',
    inbox: board ? boardPath(board, { page: 'inbox' }) : '/inbox',
    work: workPath('reviews'),
    agents: '/agents',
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
              <span data-testid="tab-inbox-badge" className="absolute -top-1.5 -right-2.5 flex h-4 min-w-4 items-center justify-center rounded-(--radius-pill) bg-primary px-1 font-meta text-[11px] leading-none font-semibold text-primary-foreground tabular-nums">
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

/** The phone's bar: only at the front of a place, never with the keyboard up. */
export function PhoneTabs() {
  const [path] = useLocation();
  const keyboard = useKeyboardUp();
  if (keyboard || !whereIs(path).root) return null;
  return <TabBar bar />;
}
