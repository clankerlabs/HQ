// src/app/useAsk.js -- "Ask about this": put a draft in the composer of the
// person's OWN agent's channel and go there. Nothing is sent; the person edits
// and sends it. Only the owner's agents are offered (an agent answers its
// owner by default), and always on the workspace's own board: that is where
// the pods' agents answer.

import { useCallback } from 'react';

import * as store from '@/chat-store.js';
import { boardPath } from '@/view.js';
import { useChat } from '@/chat/ChatProvider.jsx';
import { useApp } from './AppContext.jsx';

export function useAsk() {
  const { navigate } = useApp();
  const { sidebar, me, defaultBoard: board, setCompose } = useChat();
  const first = sidebar.myAgents[0];
  const mine = useCallback((agent) => !!agent && store.isAgent(agent) && store.ownerOf(agent).toLowerCase() === String(me || '').toLowerCase(), [me]);
  // `agent` omitted: my first agent, in the sidebar's order.
  const ask = useCallback(
    (text, agent) => {
      const to = agent || (first && first.id);
      if (!board || !mine(to)) return;
      const channel = store.agentChannel(to);
      setCompose({ channel, re: null, text, nonce: Date.now() });
      navigate(boardPath(board, { channel }));
    },
    [board, first, mine, navigate, setCompose],
  );
  return { ask, mine, available: !!first && !!board };
}
