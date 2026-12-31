// src/connectors/ask-manager.tsx -- asking somebody who can set a connector up for the team. It is a message that names them, in
// the team's first channel, so they find it in their Inbox. Where there is nobody, or no channel, it is said in words.

import { useState } from "react";

import { Button } from "@clankerlabs/common/ui";
import { CONNECTORS } from "@/copy/index.ts";
import { newPostKey } from "@/chat/outbox.ts";
import { useChat } from "@/chat/chat-provider.tsx";
import { useApp } from "../app/app-context.tsx";
import { Problem } from "../app/confirmed.tsx";
import { useSubmit } from "../app/use-submit.ts";

/** `managers` empty: the integration names none, or nobody was named. */
export function AskManager({
  managers,
  app,
  small = false,
}: {
  managers: readonly string[];
  app: string;
  small?: boolean;
}) {
  const { api } = useApp();
  const { sidebar, defaultBoard } = useChat();
  const asking = useSubmit();
  const [key] = useState(newPostKey); // asked again after no answer, it is still one message
  const [first] = managers;
  const channel = sidebar.channels[0]?.path;
  if (!first) return null;
  if (!defaultBoard || !channel)
    return (
      <span
        className="text-xs text-subtle-foreground"
        data-testid="ask-manager-words"
      >
        {CONNECTORS.ask(first)}
      </span>
    );
  if (asking.state === "done")
    return (
      <span
        className="text-xs text-subtle-foreground"
        role="status"
        data-testid="asked-manager"
      >
        {CONNECTORS.asked(first)}
      </span>
    );
  return (
    <span className="flex flex-col items-start gap-2">
      <Button
        variant="outline"
        size={small ? "sm" : "default"}
        disabled={asking.busy}
        onClick={() =>
          asking.run(() =>
            api.post(defaultBoard, {
              channel,
              text: CONNECTORS.askMessage(first, app),
              id: key,
            }),
          )
        }
        data-testid="ask-manager"
      >
        {CONNECTORS.ask(first)}
      </Button>
      <Problem text={asking.error} testID="ask-manager-problem" />
    </span>
  );
}
