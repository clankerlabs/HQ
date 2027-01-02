// src/home/use-waiting.ts -- what waits on me, everywhere, as one list and ONE count: the open board's own
// rows and the reviews that need me (live), the scheduled runs that wait for my yes, and what the merged read found on my other boards and teams.
// Home draws the list; its count in the bar and the tab's title are the same one, so the three cannot disagree.

import { useMemo } from "react";

import { useChat } from "@/chat/chat-provider.tsx";
import { needsOf } from "@/home/home-list.ts";
import type { WaitingRun } from "@/api/answers.ts";
import { inboxItems, type InboxItem } from "@/home/inbox.ts";
import { useMerged } from "../team/gateways.tsx";
import { useNow } from "../app/hooks.ts";

/** What waits on me on another board, as the merged read lists it (src/api/roster.ts). */
type AwayItem = ReturnType<typeof useMerged>["items"][number];

export function useWaiting(): {
  here: InboxItem[];
  runs: readonly WaitingRun[];
  away: AwayItem[];
  count: number;
  now: number;
} {
  const { state, board, needsReview, waitingRuns } = useChat();
  const now = useNow(30000);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const here = useMemo(
    () => needsOf(inboxItems(state, now, needsReview)),
    [
      state.me,
      state.messages,
      state.summaries,
      state.mentions,
      state.agents,
      state.since,
      state.threadsSeen,
      state.channels,
      state.seen,
      needsReview,
      now,
    ],
  );
  const items = useMerged(board).items;
  const away = useMemo(() => items.filter((i) => i.hot), [items]);
  return {
    here,
    runs: waitingRuns.list,
    away,
    count: here.length + waitingRuns.list.length + away.length,
    now,
  };
}
