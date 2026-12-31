// src/home/first-run.tsx -- the empty places ARE the first run: each says what the
// place is for and offers ONE button. This is Home of a board with nothing on
// it: "Create a channel"; with an agent online the sentence says what the agent
// is, once, and it is in the list above; with none, one sentence and where to
// learn how to set it up.

import { MessagesSquare } from "lucide-react";

import { StatePanel } from "@clankerlabs/common/ui";
import { CHAT, docsPage } from "@/copy/index.ts";
import { useChat } from "../chat/chat-provider.tsx";

/** Where to learn to set up the computer the agents run on: a new tab, or nothing when no address is known. */
export const setupUrl = () => docsPage("quickstart");

interface Props {
  className?: string;
  /** The list of agents stands above it and says that none is there. */
  beside?: boolean;
}

export function FirstRun({ className, beside }: Props) {
  const { sidebar: sb, agentsHere, setCreating } = useChat();
  const agent = agentsHere && sb.myAgents.length ? sb.myAgents[0] : null;
  const noAgent = !beside && agentsHere && !agent;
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
            <span
              className="mt-3 flex flex-col items-center gap-1"
              data-testid="empty-no-agent"
            >
              <span>{CHAT.noAgents}</span>
              {link ? (
                <a
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="link-action"
                  data-testid="empty-start-pod"
                >
                  {CHAT.startPod}
                </a>
              ) : null}
            </span>
          ) : null}
        </>
      }
      actions={[
        {
          label: CHAT.createChannel,
          variant: "default",
          testID: "empty-new-channel",
          onPress: () => setCreating("channel"),
        },
      ]}
    />
  );
}
