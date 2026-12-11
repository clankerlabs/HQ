// src/chat/FirstRun.jsx -- the empty places ARE the first run: each says what the
// place is for and offers ONE button. This is Home of a board with nothing on
// it: "Create a channel"; with an agent online the sentence says what the agent
// is, once, and it is in the list above; with none, one sentence and where to
// learn how to set it up. `useStartAction` is the same one button for the other
// empty places (Inbox, History): message your agent, else create a channel.

import { MessagesSquare } from 'lucide-react';

import { StatePanel } from '@clankerlabs/common/ui';
import * as store from '@/chat-store.js';
import { boardPath } from '@/view.js';
import { CHAT, DOCS_URL } from '@/copy.js';
import { useApp } from '@/app/AppContext.jsx';
import { useChat } from './ChatProvider.jsx';

/** The one button an empty place offers: message your agent when one is online, else create a channel. */
export function useStartAction() {
  const { navigate } = useApp();
  const { sidebar: sb, board, agentsHere, setCreating } = useChat();
  const agent = agentsHere && sb.myAgents.length ? sb.myAgents[0] : null;
  if (agent) return { label: CHAT.messageAgent, variant: 'default', testID: 'empty-message-agent', onPress: () => navigate(boardPath(board, { channel: store.agentChannel(agent.id) })) };
  return { label: CHAT.createChannel, variant: 'default', testID: 'empty-new-channel', onPress: () => setCreating('channel') };
}

/** Where to learn to set up the computer the agents run on: a new tab, or nothing when no address is known. */
export const setupUrl = () => (DOCS_URL ? `${DOCS_URL}quickstart` : '');

export function FirstRun({ className }) {
  const { sidebar: sb, agentsHere, setCreating } = useChat();
  const agent = agentsHere && sb.myAgents.length ? sb.myAgents[0] : null;
  const noAgent = agentsHere && !agent;
  const link = setupUrl();
  return (
    <StatePanel
      testID="board-empty"
      className={className}
      icon={<MessagesSquare className="size-10 text-primary" />}
      title={CHAT.emptyTitle}
      body={
        <>
          {agent ? CHAT.emptyBodyAgent : CHAT.emptyBody}
          {noAgent ? (
            <span className="mt-3 flex flex-col items-center gap-1" data-testid="empty-no-agent">
              <span>{CHAT.noAgents}</span>
              {link ? (
                <a href={link} target="_blank" rel="noopener noreferrer" className="link-action" data-testid="empty-start-pod">
                  {CHAT.startPod}
                </a>
              ) : null}
            </span>
          ) : null}
        </>
      }
      actions={[{ label: CHAT.createChannel, variant: 'default', testID: 'empty-new-channel', onPress: () => setCreating('channel') }]}
    />
  );
}
