// src/app/Decide.tsx -- the decision a person takes on the spot: allow or deny
// what one of their agents asks. Where a question is shown (the Inbox row, an
// agent's card) it is answered right there: one tap, not four. "Allow for the
// session" and a sign-in code are a tap on the question in its thread.

import { useState } from 'react';

import { Button } from '@clankerlabs/common/ui';
import { CHAT } from '@/copy.ts';
import { useChat } from '@/chat/ChatProvider.tsx';

interface Props {
  ask: string;
  id: string;
  className?: string;
}

/** `ask` is the question's message id; `id` names the buttons for the tests (`<id>-allow`, `<id>-deny`). */
export function Decide({ ask, id, className = '' }: Props) {
  const { actions } = useChat();
  const [busy, setBusy] = useState(false);
  const take = async (decision: 'allow' | 'deny') => {
    setBusy(true);
    try {
      if (!actions) throw new Error('no board');
      await actions.answer(ask, decision);
    } catch (e) {
      setBusy(false); // the provider said why; the buttons stay to try again
    }
  };
  return (
    <span className={`flex gap-2 ${className}`}>
      <Button size="sm" disabled={busy} onClick={() => take('allow')} data-testid={`${id}-allow`}>{CHAT.allow}</Button>
      <Button size="sm" variant="destructive" disabled={busy} onClick={() => take('deny')} data-testid={`${id}-deny`}>{CHAT.deny}</Button>
    </span>
  );
}
