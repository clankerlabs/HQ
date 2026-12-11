// src/chat/DeleteMessage.jsx -- deleting a message of mine: asked ONCE, and busy while it
// goes (src/delete.machine.js). `useDelete` is the machine and the delete itself; the
// dialog is drawn from its state, so a second tap on Delete does not ask again and a
// second tap on the confirm button is not a second request.

import { Button } from '@clankerlabs/common/ui';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@clankerlabs/common/ui';
import { useMachine } from '@/app/useMachine.js';
import { CHAT } from '@/copy.js';
import { deletion } from '@/delete.machine.js';
import { useChat } from './ChatProvider.jsx';

/** -> { state, ask, cancel, confirm }: `ask` opens the question (once), `confirm` deletes. */
export function useDelete(m) {
  const { actions } = useChat();
  const [state, send] = useMachine(deletion);
  return {
    state,
    ask: () => send('ask'),
    cancel: () => send('cancel'),
    async confirm() {
      if (!send('confirm').ok) return;
      try {
        await actions.remove(m);
        send('deleted');
      } catch {
        // Said once in a toast (the chat provider); the message is still there.
        send('failed');
      }
    },
  };
}

export function DeleteMessage({ del }) {
  const open = del.state === 'asking' || del.state === 'deleting';
  const busy = del.state === 'deleting';
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? null : del.cancel())}>
      <DialogContent closeLabel={CHAT.close} data-testid="delete-dialog">
        <DialogHeader>
          <DialogTitle>{CHAT.deleteTitle}</DialogTitle>
          <DialogDescription>{CHAT.deleteBody}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={del.cancel} disabled={busy} data-testid="delete-cancel">
            {CHAT.cancel}
          </Button>
          <Button variant="destructive" onClick={del.confirm} disabled={busy} data-testid="delete-confirm">
            {busy ? CHAT.deleting : CHAT.delete}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
