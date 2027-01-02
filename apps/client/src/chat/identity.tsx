// src/chat/identity.tsx -- who someone is, at a glance, in the NERV idiom:
// square frames, a status SQUARE (green online, amber working, dim offline)
// and no colour that is not a signal. A person is their GitHub picture
// (initials until it loads, or when it cannot); an agent is the pod glyph,
// framed in green when it is online.
//
// `id` is a login (`ada`) or an agent, by its workspace id (`ada.pod`) or its
// board handle (`ada/pod`): the store reads either (src/chat/chat-store.ts).

import { Bot } from "lucide-react";

import { Avatar, AvatarFallback, AvatarImage } from "@clankerlabs/common/ui";
import { cn } from "@clankerlabs/common/ui";
import * as store from "@/chat/chat-store.ts";
import { useChat } from "./chat-provider.tsx";
import type { AgentState, ChatState } from "@/chat/chat-store.ts";

const SAFE_LOGIN = /^[A-Za-z0-9-]{1,39}$/;

function presenceTone(s: string | null | undefined): string {
  if (s === "active") return "bg-success";
  if (s === "working" || s === "away") return "bg-warning";
  return "bg-dim";
}

/** An agent's state (online, working, offline); a person has none: nobody's presence is kept. */
export function stateOf(state: ChatState, id: string): AgentState | null {
  return store.isAgent(id) ? store.agentState(state, id) : null;
}

/** A status square. */
export function Dot({
  status,
  className,
}: {
  status: string | null | undefined;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-2 shrink-0 rounded-(--radius-pill)",
        presenceTone(status),
        status === "working" && "animate-pulse",
        className,
      )}
    />
  );
}

interface WhoProps {
  id: string;
  size?: string;
  status?: string | null;
  className?: string;
}

export function Who({ id: who, size = "size-9", status, className }: WhoProps) {
  const id = store.guestOf(who)?.login ?? who;
  const agent = store.isAgent(id);
  return (
    <span className={cn("relative inline-flex shrink-0", className)}>
      {agent ? (
        <span
          className={cn(
            "flex items-center justify-center rounded-(--radius-control) border bg-secondary",
            status && status !== "offline"
              ? "border-success/60 text-success"
              : "border-border text-subtle-foreground",
            size,
          )}
          aria-hidden
        >
          <Bot className="size-[55%]" />
        </span>
      ) : (
        <Avatar className={size}>
          {SAFE_LOGIN.test(id) ? (
            <AvatarImage
              src={`https://avatars.githubusercontent.com/${id}?s=96`}
              alt=""
            />
          ) : null}
          <AvatarFallback>{String(id).slice(0, 2)}</AvatarFallback>
        </Avatar>
      )}
      {status ? (
        <Dot
          status={status}
          className="absolute -right-0.5 -bottom-0.5 ring-2 ring-background"
        />
      ) : null}
    </span>
  );
}

/** "Claude Code · your computer" / "Claude Code · ada's computer" / "bob": the card's name, never the raw id. */
export function NameOf({
  id,
  me,
  className,
}: {
  id: string;
  me: string | null;
  className?: string;
}) {
  const { state } = useChat();
  if (!store.isAgent(id)) {
    const { login, company } = store.personOf(state, id);
    return (
      <span className={cn("font-semibold", className)}>
        {login}
        {company ? (
          <span className="font-normal text-muted-foreground">{` · ${company}`}</span>
        ) : null}
      </span>
    );
  }
  return (
    <span className={cn("font-semibold", className)} title={store.handleOf(id)}>
      {store.nameOf(state, id)}
      {store.hookNameOf(id) ? null : (
        <span className="font-normal text-muted-foreground">{` · ${store.whoseOf(id, me)}`}</span>
      )}
    </span>
  );
}
