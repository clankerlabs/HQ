// src/team/my-conversations.tsx -- my conversations with my agents in another space than Home's: they stay in the space they
// were begun in, so they are listed in its Team.

import { Who } from "@/chat/identity.tsx";
import { useChat } from "@/chat/chat-provider.tsx";
import * as store from "@/chat/chat-store.ts";
import { CHAT, HOME } from "@/copy/index.ts";
import { recentOf } from "@/home/recent.ts";
import { ago } from "@/team/workspace.ts";
import { useApp } from "../app/app-context.tsx";
import { boardAt, useNow } from "../app/hooks.ts";
import { Group, LinkRow } from "../app/screen.tsx";
import { useRead } from "../app/use-read.ts";

const SHOWN = 5;

export function MyConversations({ agent }: { agent: string }) {
  const { state, sidebar, board, actions } = useChat();
  const { navigate } = useApp();
  const now = useNow(30_000);
  const agents = sidebar.myAgents.map((g) => g.id);
  const channels = agents.map(store.agentChannel);
  useRead(
    actions
      ? () => Promise.all(channels.map((c) => actions.openChannel(c)))
      : null,
    [actions, channels.join(" ")],
  );
  const recent = recentOf(state, agents, now).filter(
    (r) => !store.isErrand(state.messages[r.root]),
  );
  return (
    <Group
      title={HOME.yours}
      testID="my-conversations"
      action={{
        label: CHAT.addShort,
        onPress: () =>
          navigate(boardAt(board, { channel: store.agentChannel(agent) })),
        testID: "new-conversation-here",
      }}
    >
      {recent.slice(0, SHOWN).map((r) => (
        <LinkRow
          key={`${r.channel}:${r.root}`}
          testID={`recent-here-${r.root}`}
          title={r.title}
          sub={`${store.nameOf(state, r.agent)} · ${ago(now, r.at)}`}
          onOpen={() =>
            navigate(boardAt(board, { channel: r.channel, thread: r.root }))
          }
        >
          <Who id={r.agent} size="size-8" />
        </LinkRow>
      ))}
    </Group>
  );
}
