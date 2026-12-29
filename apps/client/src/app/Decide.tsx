// src/app/Decide.tsx -- the decision a person takes on the spot: allow or deny
// what one of their agents asks, right in its row on Home: one tap, not four. "Allow for now"
// and a sign-in code are a tap on the question in its thread.

import { Button } from '@clankerlabs/common/ui';
import { CHAT } from '@/copy.ts';
import { opened, useChat } from '@/chat/ChatProvider.tsx';
import { useSubmit } from './useSubmit.ts';

interface Props {
  ask: string;
  id: string;
  /** A teammate's question: let the agent answer it, or not now. */
  guest?: boolean;
  className?: string;
}

/** `ask` is the question's message id; `id` names the buttons for the tests (`<id>-allow`, `<id>-deny`). */
export function Decide({ ask, id, guest = false, className = '' }: Props) {
  const { actions } = useChat();
  const answer = useSubmit(); // when it is refused the provider says why, and the buttons are there to try again
  const off = answer.busy || answer.state === 'done';
  const take = (decision: 'allow' | 'deny') => answer.run(() => opened(actions).answer(ask, decision));
  return (
    <span className={`flex gap-2 max-sm:*:flex-1 ${className}`}>
      <Button size="sm" disabled={off} onClick={() => take('allow')} data-testid={`${id}-allow`}>{guest ? CHAT.letAnswer : CHAT.allow}</Button>
      <Button size="sm" variant="outline" disabled={off} onClick={() => take('deny')} data-testid={`${id}-deny`}>{guest ? CHAT.notNow : CHAT.deny}</Button>
    </span>
  );
}
