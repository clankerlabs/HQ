// src/app/Person.tsx -- one person of the team, at /team/<login>: their agents, each opening its conversations where they
// may be read, what the two did, newest first, and a box to ask their agent something (they say yes to each question).

import { useState } from 'react';

import * as store from '@/chat-store.ts';
import { CHAT, HOME, TEAM } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { Composer } from '@/chat/Composer.tsx';
import { Who } from '@/chat/Identity.tsx';
import { peopleOf } from '@/team.ts';
import { boardPath } from '@/view.ts';
import { useApp } from './AppContext.tsx';
import { History } from './History.tsx';
import { boardAt } from './hooks.ts';
import { useFollow } from './useAsk.ts';
import { Group, LinkRow, Page, Screen } from './Screen.tsx';

export function PersonPage({ login }: { login: string }) {
  const { navigate } = useApp();
  const { state, board, defaultBoard, agentsHere, sidebar } = useChat();
  const person = peopleOf(state).find((p) => p.login.toLowerCase() === login.toLowerCase());
  const [chosen, setChosen] = useState<string | null>(null);
  const follow = useFollow();
  // In an order that does not change while something is being written: whichever works now is first in the list above.
  const agents = (person?.agents ?? []).slice().sort(store.byHarness);
  const agent = agents.find((g) => g.id === chosen) ?? agents[0];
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
      {person && agent && agentsHere ? (
        <div className="border-t border-border bg-background">
          <Composer channel={store.agentChannel(agent.id)} placeholder={HOME.ask(CHAT.agentOf(TEAM.agent.toLowerCase(), person.login))} testID="person-composer" pick={{ agents, choose: setChosen }} onSent={(sent) => follow(store.agentChannel(agent.id), sent)} />
        </div>
      ) : null}
    </Screen>
  );
}
