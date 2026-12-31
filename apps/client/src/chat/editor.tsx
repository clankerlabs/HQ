// src/chat/editor.tsx -- editing a message of mine in place (src/chat/edit-lifecycle.ts is its
// lifecycle). The box stays open, with the person's text and a line saying so, when the save
// does not go; it is busy while it saves, so Enter twice is one edit.

import { useState } from "react";

import { Button } from "@clankerlabs/common/ui";
import { Textarea } from "@clankerlabs/common/ui";
import { useLifecycle } from "@/app/use-lifecycle.ts";
import { CHAT } from "@/copy/index.ts";
import { edit } from "@/chat/edit-lifecycle.ts";
import { opened, useChat } from "./chat-provider.tsx";
import type { Message } from "@/api/answers.ts";

interface Props {
  m: Message;
  onDone: () => void;
}

export function Editor({ m, onDone }: Props) {
  const { actions } = useChat();
  const [text, setText] = useState(m.text);
  const [state, send] = useLifecycle(edit);
  const busy = state === "saving";

  const save = async () => {
    // Nothing new to say is nothing to save: close.
    if (!text.trim() || text === m.text) {
      if (send("cancel").ok) onDone();
      return;
    }
    if (!send("save").ok) return;
    try {
      await opened(actions).edit(m, text);
      send("saved");
      onDone();
    } catch {
      // The failure was said once in a toast; here the box stays, with what was written.
      send("save_failed");
    }
  };
  const cancel = () => {
    if (send("cancel").ok) onDone();
  };

  return (
    <div className="flex w-full flex-col gap-1.5">
      <Textarea
        data-testid="edit-input"
        value={text}
        autoFocus
        disabled={busy}
        onChange={(e) => {
          setText(e.target.value);
          send("typed");
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") cancel();
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            save();
          }
        }}
        className="min-h-12"
      />
      {state === "failed" ? (
        <p
          role="alert"
          className="border-l-2 border-destructive py-1 pl-3 text-xs text-destructive"
          data-testid="edit-failed"
        >
          {CHAT.editFailed}
        </p>
      ) : null}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">{CHAT.editHint}</span>
        <span className="flex gap-1">
          <Button
            size="sm"
            variant="ghost"
            onClick={cancel}
            disabled={busy}
            className="pointer-coarse:h-11"
          >
            {CHAT.cancel}
          </Button>
          <Button
            size="sm"
            onClick={save}
            disabled={busy}
            data-testid="edit-save"
            className="pointer-coarse:h-11"
          >
            {busy ? CHAT.saving : CHAT.save}
          </Button>
        </span>
      </div>
    </div>
  );
}
