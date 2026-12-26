// src/app/useWaiting.ts -- what waits on me, everywhere, as one list and ONE count: the open board's own
// rows and the reviews that need me (live), and what the merged read found on my other boards and teams.
// The Inbox draws the list; its badge and the tab's title show the count, so the three cannot disagree.

import { useMemo } from 'react';

import { useChat } from '@/chat/ChatProvider.tsx';
import { inboxItems, type InboxItem } from '@/inbox.ts';
import { useMerged } from './Gateways.tsx';
import { useNow } from './hooks.ts';

/** What waits on me on another board, as the merged read lists it (src/roster.ts). */
type AwayItem = ReturnType<typeof useMerged>['items'][number];

export function useWaiting(): { here: InboxItem[]; away: AwayItem[]; count: number; now: number } {
  const { state, board, needsReview } = useChat();
  const now = useNow(30000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const here = useMemo(() => inboxItems(state, now, needsReview), [state.me, state.messages, state.summaries, state.mentions, state.agents, state.since, state.threadsSeen, needsReview, now]);
  const away = useMerged(board).items;
  const count = useMemo(() => [...here, ...away].filter((i) => i.hot).length, [here, away]);
  return { here, away, count, now };
}
