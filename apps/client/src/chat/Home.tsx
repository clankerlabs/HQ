// src/chat/Home.tsx -- what Home has for the person beside its lists: what they asked their agents lately and where each
// stands (src/recent.ts), and, on a phone, the message box to their agent at the foot, so that asking for something is
// the first thing there is to do and not two screens away.

import { ChevronRight } from 'lucide-react';

import { Badge } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.ts';
import { CHAT, HOME } from '@/copy.ts';
import { recentOf, type Standing } from '@/recent.ts';
import { ago, boardPath } from '@/view.ts';
import { useApp } from '@/app/AppContext.tsx';
import { useNow } from '@/app/hooks.ts';
import { useRead } from '@/app/useRead.ts';
import { useChat } from './ChatProvider.tsx';
import { Composer } from './Composer.tsx';
import { Suggestions } from './Suggestions.tsx';

const TONE: Record<Standing, 'default' | 'success' | 'warning' | 'destructive' | 'secondary'> = {
  needs: 'default',
  asked: 'secondary',
  running: 'warning',
  stopping: 'warning',
  stale: 'warning',
  done: 'success',
  truncated: 'success',
  failed: 'destructive',
  canceled: 'secondary',
  interrupted: 'secondary',
};

export function Recent({ open }: { open: string | null }) {
  const { state, sidebar, board, actions } = useChat();
  const { navigate } = useApp();
  const now = useNow(15000);
  const mine = sidebar.myAgents.map((g) => g.id);
  // Read as a channel is when it is opened; the feed keeps it current. When it cannot be read the channel says so.
  useRead(actions ? () => Promise.all(mine.map((id) => actions.openChannel(store.agentChannel(id)))) : null, [actions, mine.join(' ')]);
  const rows = recentOf(state, mine, now);
  if (!rows.length || !board) return null;
  return (
    <section className="flex flex-col" data-testid="recent">
      <h2 className="eyebrow px-4 py-2">{HOME.recent}</h2>
      <ul>
        {rows.map((r) => (
          <li key={r.root}>
            <button type="button" onClick={() => navigate(boardPath(board, { channel: r.channel, thread: r.root }))} aria-current={open === r.root ? 'page' : undefined} className="flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left hover:bg-accent/60 aria-[current=page]:bg-accent" data-testid={`recent-${r.root}`} data-standing={r.standing}>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-sm font-medium">{r.title}</span>
                <span className="truncate text-xs text-muted-foreground">{[mine.length > 1 ? store.nameOf(state, r.agent) : null, ago(now, r.at)].filter(Boolean).join(' · ')}</span>
              </span>
              <Badge variant={TONE[r.standing]}>{r.standing === 'needs' || r.standing === 'asked' ? HOME.standing[r.standing] : CHAT.runState[r.standing]}</Badge>
              <ChevronRight className="size-4 shrink-0 text-dim" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The message box to my first agent. What is sent opens in the agent's conversation. */
export function AskBox() {
  const { state, sidebar, defaultBoard } = useChat();
  const { navigate, settings } = useApp();
  const agent = sidebar.myAgents[0];
  if (!agent || !defaultBoard) return null;
  const channel = store.agentChannel(agent.id);
  return (
    <>
      {/* While the first steps are there, they hold the examples. */}
      {settings?.firstSteps ? <Suggestions agent={agent.id} row /> : null}
      <Composer channel={channel} placeholder={HOME.ask(store.nameOf(state, agent.id))} testID="home-composer" onSent={() => navigate(boardPath(defaultBoard, { channel }))} />
    </>
  );
}
