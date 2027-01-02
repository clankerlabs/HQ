// src/team/team-view.tsx -- Team: the other people and what their agents do at the moment, the channels, the tasks. Your own agent
// is not here: what it does is Home. A person opens their page (person.tsx).

import { Search } from "lucide-react";

import * as store from "@/chat/chat-store.ts";
import { CHAT, TABS, TEAM } from "@/copy/index.ts";
import { personPath } from "@/app/places.ts";
import { peopleOf, TEAM_NOTES, type Person } from "@/team/team.ts";
import { useSubmit } from "@/app/use-submit.ts";
import { opened, useChat } from "@/chat/chat-provider.tsx";
import { Who } from "@/chat/identity.tsx";
import { useApp } from "../app/app-context.tsx";
import { boardAt, useNarrow, useNow } from "../app/hooks.ts";
import { Group, LinkRow, Page, Screen } from "../app/screen.tsx";
import { Tasks } from "./tasks-view.tsx";
import { useMyAgent } from "@/chat/use-ask.ts";
import { MyConversations } from "./my-conversations.tsx";
import { RemoteLine, WhoLine } from "./who-is-in.tsx";
import { ago } from "@/team/workspace.ts";

/** One line for what a person's agents do: what one works on, else whether one can answer. */
function useDoing(): (p: Person) => string | null {
  const { state } = useChat();
  const now = useNow(30000);
  return (p) => {
    const g = p.agents[0];
    if (!g) return null;
    const name = store.nameOf(state, g.id);
    if (g.state === "working")
      return g.task
        ? `${name}: ${g.task}`
        : `${name}: ${CHAT.agentStatus.working}`;
    if (g.state === "offline")
      return g.last_seen
        ? TEAM.seen(name, ago(now, g.last_seen))
        : TEAM.offline(name);
    return TEAM.online(name);
  };
}

export function Team() {
  const { navigate } = useApp();
  const {
    state,
    sidebar: sb,
    board,
    boards,
    homeBoard,
    setCreating,
    actions,
  } = useChat();
  const starting = useSubmit(); // a refusal is said by the provider
  const narrow = useNarrow();
  const { agent } = useMyAgent();
  // Another space than Home's is named, and searched from here on a phone: the list that holds the search is Home's.
  const other = board !== homeBoard;
  const doing = useDoing();
  const people = peopleOf(state);
  const space = other ? boards?.find((b) => b.name === board) : undefined;
  return (
    <Screen
      title={other ? `${TABS.team} · ${board}` : TABS.team}
      back={null}
      testID="team"
      actions={
        other && narrow ? (
          <button
            type="button"
            onClick={() => navigate(boardAt(board, { page: "search" }))}
            aria-label={CHAT.searchTitle}
            title={CHAT.searchTitle}
            data-testid="team-search"
            className="-mr-3 ml-auto flex size-11 shrink-0 items-center justify-center text-muted-foreground"
          >
            <Search className="size-5" />
          </button>
        ) : null
      }
    >
      <Page flush>
        {space ? <WhoLine key={space.name} board={space} /> : null}
        {people.length ? (
          <Group title={TEAM.people} testID="team-people">
            {people.map((p) => (
              <LinkRow
                key={p.login}
                testID={`person-${p.login}`}
                title={p.login}
                sub={doing(p)}
                onOpen={() => navigate(personPath(p.login))}
              >
                <Who id={p.login} size="size-8" />
              </LinkRow>
            ))}
          </Group>
        ) : null}
        <Group
          title={CHAT.channels}
          testID="team-channels"
          action={
            space?.from
              ? null
              : {
                  label: CHAT.addShort,
                  onPress: () => setCreating("channel"),
                  testID: "new-channel",
                }
          }
        >
          {/* Notes are for agents: offered where there are some, and made by the first tap. */}
          {state.channelsLoaded &&
          !state.channels[TEAM_NOTES] &&
          !store.remoteOf(state) ? (
            <LinkRow
              testID="start-notes"
              title={`#${TEAM_NOTES}`}
              sub={TEAM.notes}
              onOpen={() =>
                void starting.run(async () => {
                  await opened(actions).createChannel(TEAM_NOTES);
                  navigate(boardAt(board, { channel: TEAM_NOTES }));
                })
              }
            />
          ) : null}
          {sb.channels.map((c) => {
            const unread = store.unreadOf(state, c.path);
            return (
              <LinkRow
                key={c.path}
                testID={`channel-${c.path}`}
                title={`#${c.path}`}
                sub={c.path === TEAM_NOTES ? TEAM.notes : null}
                end={
                  unread ? (
                    <span
                      className="meta text-primary"
                      data-testid={`channel-${c.path}-unread`}
                    >
                      {unread > 99 ? "99+" : unread}
                    </span>
                  ) : null
                }
                onOpen={() => navigate(boardAt(board, { channel: c.path }))}
              />
            );
          })}
          {sb.channels.length ? null : (
            <p
              className="px-4 py-2 text-sm text-muted-foreground"
              data-testid="no-channels"
            >
              {CHAT.noChannels}
            </p>
          )}
        </Group>
        {other && agent && !space?.from ? (
          <MyConversations agent={agent.id} />
        ) : null}
        <Tasks />
        {space?.from ? (
          <RemoteLine key={`from-${space.name}`} board={space} />
        ) : null}
      </Page>
    </Screen>
  );
}
