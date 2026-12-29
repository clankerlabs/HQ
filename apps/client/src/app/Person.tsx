// src/app/Person.tsx -- one person of the team, at /team/<login>: their agents, each opening its conversations where they
// may be read, and what the two did, newest first.

import * as store from '@/chat-store.ts';
import { CHAT, TEAM } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Who } from '@/chat/Identity.tsx';
import { peopleOf } from '@/team.ts';
import { boardPath } from '@/view.ts';
import { useApp } from './AppContext.tsx';
import { History } from './History.tsx';
import { boardAt } from './hooks.ts';
import { Group, LinkRow, Page, Screen } from './Screen.tsx';

export function PersonPage({ login }: { login: string }) {
  const { navigate } = useApp();
  const { state, board, defaultBoard, sidebar } = useChat();
  const person = peopleOf(state).find((p) => p.login.toLowerCase() === login.toLowerCase());
  const readable = new Set(sidebar.agentChannels.map((c) => c.path));
  return (
    <Screen deep title={person?.login ?? login} back={boardAt(board, { page: 'team' })} testID="person">
      <Page flush>
        {person?.agents.length ? (
          <Group title={person.agents.length > 1 ? TEAM.agents : TEAM.agent} testID="person-agents">
            {person.agents.map((g) => {
              const channel = store.agentChannel(g.id);
              const sub = g.state === 'working' && g.task ? g.task : CHAT.agentStatus[g.state];
              const name = store.nameOf(state, g.id);
              return defaultBoard && readable.has(channel) ? (
                <LinkRow key={g.id} testID={`agent-${g.id}`} title={name} sub={sub} onOpen={() => navigate(boardPath(defaultBoard, { channel }))}>
                  <Who id={g.id} size="size-8" />
                </LinkRow>
              ) : (
                <div key={g.id} className="flex min-h-14 items-center gap-3 px-4 py-2" data-testid={`agent-${g.id}`}>
                  <Who id={g.id} size="size-8" />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-sm">{name}</span>
                    <span className="truncate text-xs text-muted-foreground">{sub}</span>
                  </span>
                </div>
              );
            })}
          </Group>
        ) : null}
        <Group title={TEAM.history} testID="person-history">
          <History by={login} />
        </Group>
      </Page>
    </Screen>
  );
}
