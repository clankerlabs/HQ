// src/chat/delete-message.tsx -- deleting a message of mine: asked ONCE, and busy while it
// goes (src/chat/delete-lifecycle.ts). `useDelete` is the lifecycle and the delete itself; the
// dialog is drawn from its state, so a second tap on Delete does not ask again and a
// second tap on the confirm button is not a second request.

import { Button } from "@clankerlabs/common/ui";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@clankerlabs/common/ui";
import { useLifecycle } from "@/app/use-lifecycle.ts";
import { CHAT } from "@/copy/index.ts";
import { deletion } from "@/chat/delete-lifecycle.ts";
import { opened, useChat } from "./chat-provider.tsx";
import type { Message } from "@/api/answers.ts";

/** -> { state, ask, cancel, confirm }: `ask` opens the question (once), `confirm` deletes. */
export function useDelete(m: Message) {
  const { actions } = useChat();
  const [state, send] = useLifecycle(deletion);
  return {
    state,
    ask: () => send("ask"),
    cancel: () => send("cancel"),
    async confirm() {
      if (!send("confirm").ok) return;
      try {
        await opened(actions).remove(m);
        send("deleted");
      } catch {
        // Said once in a toast (the chat provider); the message is still there.
        send("failed");
      }
    },
  };
}

interface Props {
  del: ReturnType<typeof useDelete>;
}

export function DeleteMessage({ del }: Props) {
  const open = del.state === "asking" || del.state === "deleting";
  const busy = del.state === "deleting";
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? null : del.cancel())}>
      <DialogContent closeLabel={CHAT.close} data-testid="delete-dialog">
        <DialogHeader>
          <DialogTitle>{CHAT.deleteTitle}</DialogTitle>
          <DialogDescription>{CHAT.deleteBody}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={del.cancel}
            disabled={busy}
            data-testid="delete-cancel"
          >
            {CHAT.cancel}
          </Button>
          <Button
            variant="destructive"
            onClick={del.confirm}
            disabled={busy}
            data-testid="delete-confirm"
          >
            {busy ? CHAT.deleting : CHAT.delete}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
