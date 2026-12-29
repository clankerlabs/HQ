// src/app/useAsk.ts -- "Ask about this": put a draft in the composer of the
// person's OWN agent's channel and go there. Nothing is sent; the person edits
// and sends it. `tell` sends a line of our own. Only the owner's agents are offered (an agent answers its
// owner by default), and always on the workspace's own board: that is where
// the pods' agents answer.

import { useCallback } from 'react';

import * as store from '@/chat-store.ts';
import { boardPath } from '@/view.ts';
import { useChat } from '@/chat/ChatProvider.tsx';
import { useApp } from './AppContext.tsx';

export interface Ask {
  /** Put `text` in the composer of `agent`'s channel (default: my first agent) and go there. */
  ask: (text: string, agent?: string) => void;
  /** Send `text` to `agent` as a new conversation (default: my first agent) and go there: only for words of ours, which the person pressed as they read. */
  tell: (text: string, agent?: string) => void;
  /** Is this agent mine (its owner is the person)? */
  mine: (agent: string | null | undefined) => boolean;
  available: boolean;
}

export function useAsk(): Ask {
  const { navigate } = useApp();
  const { sidebar, me, defaultBoard: board, setCompose, actions, agentsHere } = useChat();
  const first = sidebar.myAgents[0];
  const mine = useCallback((agent: string | null | undefined) => !!agent && store.isAgent(agent) && store.ownerOf(agent).toLowerCase() === String(me || '').toLowerCase(), [me]);
  // `agent` omitted: my first agent, in the sidebar's order.
  const ask = useCallback(
    (text: string, agent?: string) => {
      const to = agent || (first && first.id);
      if (!board || !mine(to)) return;
      const channel = store.agentChannel(to);
      setCompose({ channel, re: null, text, nonce: Date.now() });
      navigate(boardPath(board, { channel }));
    },
    [board, first, mine, navigate, setCompose],
  );
  const tell = useCallback(
    (text: string, agent?: string) => {
      const to = agent || (first && first.id);
      if (!board || !agentsHere || !actions || !mine(to)) return;
      const channel = store.agentChannel(to);
      actions.send({ channel, text });
      navigate(boardPath(board, { channel }));
    },
    [actions, agentsHere, board, first, mine, navigate],
  );
  return { ask, tell, mine, available: !!first && !!board };
}
