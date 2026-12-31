// src/app/gate.tsx -- what a board shows before (and instead of) itself: the
// session refused, no workspace, or the first read pending or failing.  One
// place, so the screens only render data.

import type { ReactNode } from "react";

import { useApp } from "./app-context.tsx";
import { useChat } from "@/chat/chat-provider.tsx";
import { StatePanel } from "@clankerlabs/common/ui";
import { YOU } from "@/app/places.ts";
import { SERVER } from "@/copy/index.ts";

function Loading({ title = SERVER.loading }: { title?: string }) {
  return <StatePanel testID="loading" busy title={title} />;
}

interface FatalProps {
  error?: string | null;
  denied?: boolean;
}

function Fatal({ error, denied }: FatalProps) {
  const { retry, navigate } = useApp();
  return (
    <StatePanel
      testID="fatal"
      tone="error"
      title={denied ? SERVER.accessDeniedTitle : SERVER.fatalTitle}
      detail={error}
      body={denied ? null : SERVER.fatalBody}
      actions={[
        {
          label: SERVER.retry,
          onPress: retry,
          variant: "default",
          testID: "retry",
        },
        { label: SERVER.openSettings, onPress: () => navigate(YOU) },
      ]}
    />
  );
}

/**
 * Renders `children` once the boards and this board's channels have been read;
 * until then, the state that explains why not.  After that a failing connection
 * is a banner in the channel, never a blank screen.
 */
export function ChatGate({ children }: { children?: ReactNode }) {
  const { session, config } = useApp();
  const { phase, live, loadError } = useChat();
  const why =
    session && session.state === "error"
      ? session.error
      : live.error || loadError || (config && config.error);
  if (phase === "refused" || phase === "unreachable")
    return <Fatal error={why} denied={phase === "refused"} />;
  if (phase === "unset") return <Fatal error={SERVER.noWorkspace} />;
  if (phase === "loading") return <Loading />;
  return children;
}
